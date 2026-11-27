/**
 * cudaUtils wiring: on Windows, getGpuEnvironment() uses only a single PowerShell probe and never calls
 * systeminformation.graphics(); concurrent calls share the same probe; probe failures fall back and log the reason.
 *
 * gpuEnumeration / singleFlightCache logic is verified in their own unit tests. This test verifies that cudaUtils
 * actually uses them -- if someone switches the Windows path back to si.graphics() in the future, this test will fail.
 *
 * cudaUtils depends on electron (via storeManager / utils), so we follow the other tests in this repo:
 * intercept require and replace those dependencies with stubs, while letting real gpuEnumeration / singleFlightCache /
 * nvidia-smi detection run normally. process.platform is mocked as win32 / darwin so this test runs on any OS
 * without invoking real PowerShell (run is replaced with a controllable stub).
 */
import Module from 'node:module';
import os from 'node:os';
import { assert, finish, test } from './testkit';

type Loader = (
  this: unknown,
  request: string,
  parent: { filename?: string } | null,
  isMain: boolean,
) => unknown;
const moduleInternals = Module as unknown as { _load: Loader };
const originalLoad = moduleInternals._load;

interface RunCall {
  file: string;
  args: string[];
  timeoutMs: number;
}
type Graphics = {
  controllers: Array<{ model?: string; vendor?: string }>;
};

// -- Stub state: reset before each test case --
let graphicsCalls = 0;
let runCalls: RunCall[] = [];
let logs: Array<{ level: string; message: string }> = [];
let graphicsImpl: () => Promise<Graphics> = async () => ({ controllers: [] });
let runImpl: (call: RunCall) => Promise<string> = async () => '';

function resetStubs() {
  graphicsCalls = 0;
  runCalls = [];
  logs = [];
  graphicsImpl = async () => ({ controllers: [] });
  runImpl = async () => '';
}

moduleInternals._load = function (request, parent, isMain) {
  // Replace only cudaUtils' own dependencies so other modules requiring the same relative paths are unaffected
  if (parent?.filename && /[\\/]cudaUtils\.[tj]s$/.test(parent.filename)) {
    if (request === 'systeminformation') {
      return {
        graphics: () => {
          graphicsCalls++;
          return graphicsImpl();
        },
      };
    }
    if (request === './storeManager') {
      return {
        logMessage: (message: string, level = 'info') => {
          logs.push({ level, message });
        },
      };
    }
    if (request === './utils') {
      return {
        getExtraResourcesPath: () => os.tmpdir(),
        isAppleSilicon: () => false,
      };
    }
    if (request === './runCommand') {
      return {
        runCommandOrThrow: (
          file: string,
          args: string[],
          timeoutMs: number,
        ) => {
          const call = { file, args, timeoutMs };
          runCalls.push(call);
          return runImpl(call);
        },
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

// Touch stdout/stderr first so they are not initialized for the first time under a mocked platform
void process.stdout;
void process.stderr;

// Dev simulation env vars would cause cudaUtils to return simulated results directly, bypassing the tested path
for (const name of Object.keys(process.env)) {
  if (name.startsWith('DEV_SIMULATE_')) delete process.env[name];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const cudaUtils =
  require('../../main/helpers/cudaUtils') as typeof import('../../main/helpers/cudaUtils');

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(original, 'Could not get process.platform property descriptor');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

const INTEL_ROW = 'GPU=Intel(R) UHD Graphics 630|Intel Corporation\r\n';

async function main() {
  const uncaught: Error[] = [];
  const onUncaught = (error: Error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);

  await test('Windows: concurrent getGpuEnvironment() calls share the same probe, single PowerShell, never calls si.graphics()', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    // Delay the probe slightly so the three concurrent calls truly overlap (startup scenario: preheat + multiple renderer IPCs)
    runImpl = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return INTEL_ROW;
    };

    const environments = await withPlatform('win32', () =>
      Promise.all([
        cudaUtils.getGpuEnvironment(),
        cudaUtils.getGpuEnvironment(),
        cudaUtils.getGpuEnvironment(),
      ]),
    );

    assert.equal(runCalls.length, 1, 'Three concurrent calls should launch PowerShell only once');
    assert.equal(graphicsCalls, 0, 'Windows should not call si.graphics()');
    const [call] = runCalls;
    assert.match(
      call.file,
      /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i,
    );
    assert.deepEqual(call.args.slice(0, 3), [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ]);
    assert.match(call.args[3], /Get-CimInstance Win32_VideoController/);
    assert.ok(
      call.timeoutMs > 10_000,
      `probe timeout ${call.timeoutMs} ms cannot cover PowerShell cold start`,
    );
    assert.equal(environments[0], environments[1]);
    assert.equal(environments[1], environments[2]);
    assert.ok(
      environments[0].gpus.some(
        (gpu) =>
          gpu.name === 'Intel(R) UHD Graphics 630' && gpu.vendor === 'intel',
      ),
      `should parse Intel GPU: ${JSON.stringify(environments[0].gpus)}`,
    );
  });

  await test('Windows: cache hit after computation; forceRefresh and clearGpuEnvironmentCache re-probe', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () => INTEL_ROW;

    await withPlatform('win32', async () => {
      await cudaUtils.getGpuEnvironment();
      await cudaUtils.getGpuEnvironment();
      assert.equal(runCalls.length, 1, 'Second request hits the cache');

      await cudaUtils.getGpuEnvironment(true);
      assert.equal(runCalls.length, 2, 'forceRefresh must re-probe');

      // This is how get-gpu-environment IPC handler works: clear first, then call with forceRefresh
      cudaUtils.clearGpuEnvironmentCache();
      await cudaUtils.getGpuEnvironment(true);
      assert.equal(runCalls.length, 3);

      cudaUtils.clearGpuEnvironmentCache();
      await cudaUtils.getGpuEnvironment();
      assert.equal(runCalls.length, 4, 'Next call after clear should re-probe');
    });
    assert.equal(graphicsCalls, 0);
  });

  await test('AMD driver version reaches the GPU environment used by diagnostics', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () =>
      'GPU2=AMD Radeon(TM) 780M|Advanced Micro Devices, Inc.|32.0.21013.1000\n';
    const env = await withPlatform('win32', () =>
      cudaUtils.getGpuEnvironment(),
    );
    assert.deepEqual(env.gpus, [
      {
        name: 'AMD Radeon(TM) 780M',
        vendor: 'amd',
        driverVersion: '32.0.21013.1000',
      },
    ]);
  });

  await test('Windows: probe failure -> getGpuEnvironment() does not throw and logs failure reason as warning', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () => {
      throw new Error('exit code 1: Access is denied');
    };

    const environment = await withPlatform('win32', () =>
      cudaUtils.getGpuEnvironment(),
    );

    assert.equal(runCalls.length, 1);
    assert.equal(graphicsCalls, 0, 'Must not fall back to si.graphics() even when probe fails');
    assert.ok(Array.isArray(environment.gpus));
    const warning = logs.find(
      (entry) =>
        entry.level === 'warning' &&
        /GPU enumeration failed: .*Windows GPU probe failed: exit code 1: Access is denied/.test(
          entry.message,
        ),
    );
    assert.ok(
      warning,
      `should log a warning with the GPU enumeration failed reason: ${JSON.stringify(logs)}`,
    );
  });

  await test('Non-Windows: uses si.graphics() and does not invoke PowerShell', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    graphicsImpl = async () => ({
      controllers: [{ model: 'Intel Iris Plus', vendor: 'Intel' }],
    });

    const environment = await withPlatform('darwin', () =>
      cudaUtils.getGpuEnvironment(),
    );

    assert.equal(graphicsCalls, 1);
    assert.equal(runCalls.length, 0, 'Non-Windows should not invoke PowerShell');
    assert.deepEqual(environment.gpus, [
      { name: 'Intel Iris Plus', vendor: 'intel' },
    ]);
  });

  for (const scenario of [
    {
      toolkit: '12.6.20',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '13.0.88',
      driver: '13.3',
      addon: '13.0.2',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '13.0.0',
      driver: '13.0',
      addon: '13.0.2',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '13.0.88',
      driver: '12.9',
      addon: '12.4.0',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '12.3.99',
      driver: '12.9',
      addon: '12.4.0',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '12.6.20',
      driver: '12.9',
      addon: '12.4.0',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: 'unknown',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: null,
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitMissing',
    },
  ]) {
    await test(`CUDA recommendation: Toolkit=${scenario.toolkit ?? 'not installed'} / driver=${scenario.driver} → ${scenario.addon} ${scenario.type}`, async () => {
      const names = [
        'NODE_ENV',
        'DEV_SIMULATE_CUDA',
        'DEV_SIMULATE_HAS_TOOLKIT',
        'DEV_SIMULATE_CUDA_TOOLKIT',
        'DEV_SIMULATE_GPU_CUDA_VERSION',
      ];
      const saved = names.map((name) => process.env[name]);
      try {
        process.env.NODE_ENV = 'test';
        process.env.DEV_SIMULATE_CUDA = 'true';
        process.env.DEV_SIMULATE_HAS_TOOLKIT = String(
          scenario.toolkit !== null,
        );
        process.env.DEV_SIMULATE_CUDA_TOOLKIT = scenario.toolkit ?? '';
        process.env.DEV_SIMULATE_GPU_CUDA_VERSION = scenario.driver;
        const { recommendation } = await cudaUtils.getCudaEnvironment();
        assert.equal(recommendation.recommendedVersion, scenario.addon);
        assert.equal(recommendation.downloadType, scenario.type);
        assert.equal(recommendation.needsDlls, scenario.type === 'tar.gz');
        assert.equal(recommendation.reasonKey, scenario.reason);
      } finally {
        names.forEach((name, index) => {
          if (saved[index] === undefined) delete process.env[name];
          else process.env[name] = saved[index];
        });
      }
    });
  }

  process.off('uncaughtException', onUncaught);
  moduleInternals._load = originalLoad;
  assert.deepEqual(
    uncaught.map((error) => error.message),
    [],
    'There should be no uncaught exceptions during the entire suite',
  );
  finish('cudaUtils Wiring');
}

void main();
