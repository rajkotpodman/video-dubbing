/**
 * GPU enumeration: Windows must no longer use systeminformation.graphics().
 *
 * Background: on Windows, graphics() spawns 7 PowerShell processes and writes commands to each child process's
 * stdin (write -> write('exit') -> end()), without attaching an 'error' listener on stdin, while calling
 * child.kill() whenever PowerShell produces any stderr output. Queued writes after the child exits/is killed
 * trigger EPIPE, which becomes an unhandled 'error' event in the main process: showing "A JavaScript error
 * occurred in the main process: Error: write EPIPE", which caller try/catch / Promise.race / .catch() cannot catch.
 *
 * New approach: single PowerShell invocation, command passed via argv, no stdin writes, and stderr does not kill
 * the process. Real child processes (Node simulating "PowerShell") are used here to verify that early exit,
 * heavy stderr output, and hangs are all handled safely.
 */
import {
  buildWindowsGpuProbeCommand,
  enumerateGenericGpus,
  parseWindowsGpuProbeOutput,
  probeWindowsGpus,
  WINDOWS_GPU_PROBE_TIMEOUT_MS,
  type RunCommand,
} from '../../main/helpers/gpuEnumeration';
import { runCommandOrThrow } from '../../main/helpers/runCommand';
import { assert, finish, test } from './testkit';

const NO_SI = async () => {
  throw new Error('systeminformation.graphics() should not be called');
};

/**
 * Run a Node script via real runCommandOrThrow to simulate "PowerShell", ignoring the probe command itself.
 * Use only single quotes in scripts so it does not depend on platform-specific double-quote escaping in argv.
 */
const runViaNode =
  (script: string): RunCommand =>
  (_file, _args, timeoutMs) =>
    runCommandOrThrow(process.execPath, ['-e', script], timeoutMs);

async function main() {
  // Throughout the suite, any uncaught exception is treated as a failure (this matches the production dialog)
  const uncaught: Error[] = [];
  const onUncaught = (error: Error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);

  await test('probe command: absolute path powershell, plain-text -Command (no -EncodedCommand / -ExecutionPolicy)', () => {
    const { file, args } = buildWindowsGpuProbeCommand('D:\\Win');
    assert.equal(
      file,
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    assert.deepEqual(args.slice(0, 3), [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ]);
    assert.equal(args.length, 4, 'Script should be passed as a single argument');
    for (const risky of ['-EncodedCommand', '-ExecutionPolicy', '-File']) {
      assert.ok(!args.includes(risky), `should not use ${risky} (often flagged by antivirus)`);
    }
    assert.match(args[3], /Get-CimInstance Win32_VideoController/);
    assert.match(
      args[3],
      /\$ProgressPreference = 'SilentlyContinue'/,
      'Disable progress output: redirected stdout otherwise writes CLIXML to stderr',
    );
    assert.ok(
      !args[3].includes('"'),
      'Script must not contain double quotes or Windows command-line escaping will break it',
    );
  });

  await test('probe command: defaults to C:\\Windows when SystemRoot is not provided', () => {
    assert.equal(
      buildWindowsGpuProbeCommand().file,
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });

  await test('parse: GPU=Name|Vendor per line; ignores BOM, CRLF, noise lines, and empty records', () => {
    const output =
      '\uFEFFGPU=NVIDIA GeForce RTX 3060|NVIDIA\r\n' +
      'some warning text\r\n' +
      'GPU=Intel(R) UHD Graphics 630|Intel Corporation\r\n' +
      'GPU=|\r\n' +
      '\r\n' +
      'GPU=Radeon RX 6600|Advanced Micro Devices, Inc.';
    assert.deepEqual(parseWindowsGpuProbeOutput(output), [
      { model: 'NVIDIA GeForce RTX 3060', vendor: 'NVIDIA' },
      { model: 'Intel(R) UHD Graphics 630', vendor: 'Intel Corporation' },
      { model: 'Radeon RX 6600', vendor: 'Advanced Micro Devices, Inc.' },
    ]);
  });

  await test('parse: keeps name-only or vendor-only records; splits on last | when name contains |', () => {
    assert.deepEqual(
      parseWindowsGpuProbeOutput(
        'GPU=Mystery Adapter|\nGPU=|Some Vendor\nGPU=A|B card|Vendor X',
      ),
      [
        { model: 'Mystery Adapter', vendor: '' },
        { model: '', vendor: 'Some Vendor' },
        { model: 'A|B card', vendor: 'Vendor X' },
      ],
    );
  });

  await test('parse: null and empty output both return empty arrays', () => {
    assert.deepEqual(parseWindowsGpuProbeOutput(null), []);
    assert.deepEqual(parseWindowsGpuProbeOutput(''), []);
    assert.deepEqual(parseWindowsGpuProbeOutput('nothing useful'), []);
  });

  await test('Windows driver versions survive enumeration, including AMD and virtual adapters', () => {
    assert.deepEqual(
      parseWindowsGpuProbeOutput(
        'GPU2=AMD Radeon(TM) 780M|Advanced Micro Devices, Inc.|32.0.21013.1000\r\n' +
          'GPU2=Oray|Virtual Display|Oray|1.0.0.2\n' +
          'GPU2=Unknown|Vendor|\n' +
          'GPU2=bad-record',
      ),
      [
        {
          model: 'AMD Radeon(TM) 780M',
          vendor: 'Advanced Micro Devices, Inc.',
          driverVersion: '32.0.21013.1000',
        },
        {
          model: 'Oray|Virtual Display',
          vendor: 'Oray',
          driverVersion: '1.0.0.2',
        },
        { model: 'Unknown', vendor: 'Vendor' },
      ],
    );
    assert.match(buildWindowsGpuProbeCommand().args[3], /DriverVersion/);
  });

  await test('probeWindowsGpus: passes probe command and timeout to run, and parses output', async () => {
    const seen: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const result = await probeWindowsGpus(
      async (file, args, timeoutMs) => {
        seen.push({ file, args, timeoutMs });
        return 'GPU=GeForce GTX 1650|NVIDIA\n';
      },
      'E:\\Windows',
      1234,
    );
    assert.deepEqual(result, [{ model: 'GeForce GTX 1650', vendor: 'NVIDIA' }]);
    assert.equal(seen.length, 1, 'Should launch PowerShell only once');
    assert.equal(seen[0].timeoutMs, 1234);
    assert.ok(seen[0].file.startsWith('E:\\Windows\\System32'));
  });

  await test('probeWindowsGpus: command fails -> throws error with reason, distinct from "no GPU" []', async () => {
    await assert.rejects(
      probeWindowsGpus(async () => null),
      /Windows GPU probe failed or timed out/,
    );
    await assert.rejects(
      probeWindowsGpus(async () => {
        throw new Error('timed out after 10000 ms');
      }),
      /Windows GPU probe failed: timed out after 10000 ms/,
    );
    assert.deepEqual(await probeWindowsGpus(async () => ''), []);
  });

  await test('real child process: normal output is parsed', async () => {
    const result = await probeWindowsGpus(
      runViaNode(
        `process.stdout.write('GPU=NVIDIA GeForce RTX 4090|NVIDIA\\r\\nGPU=AMD Radeon(TM) Graphics|Advanced Micro Devices, Inc.\\r\\n')`,
      ),
    );
    assert.deepEqual(result, [
      { model: 'NVIDIA GeForce RTX 4090', vendor: 'NVIDIA' },
      {
        model: 'AMD Radeon(TM) Graphics',
        vendor: 'Advanced Micro Devices, Inc.',
      },
    ]);
  });

  await test('real child process: noisy stderr (e.g., progress output) with exit code 0 -> still parses stdout instead of failing on stderr', async () => {
    // systeminformation kills the child process on any stderr output, which triggered its crash
    const result = await probeWindowsGpus(
      runViaNode(
        `process.stderr.write('#< CLIXML\\n<Objs Version=1.1.0.1></Objs>'); process.stdout.write('GPU=Intel(R) UHD Graphics|Intel Corporation\\r\\n')`,
      ),
    );
    assert.deepEqual(result, [
      { model: 'Intel(R) UHD Graphics', vendor: 'Intel Corporation' },
    ]);
  });

  await test('real child process: exits on startup -> no GPU []; writes stderr then non-zero exit / direct non-zero exit -> throws with reason; no uncaught exceptions', async () => {
    assert.deepEqual(await probeWindowsGpus(runViaNode('')), []);
    await assert.rejects(
      probeWindowsGpus(
        runViaNode(`process.stderr.write('boom'); process.exit(1)`),
      ),
      /Windows GPU probe failed: exit code 1: boom/,
    );
    await assert.rejects(
      probeWindowsGpus(runViaNode('process.exit(3)')),
      /Windows GPU probe failed: exit code 3/,
    );
    // Allow time for any late async 'error' events to surface
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(uncaught, [], "Child process exiting early must not become parent's uncaught exception");
  });

  await test('real child process: failure reason uses first non-empty stderr line with length cap', async () => {
    await assert.rejects(
      runCommandOrThrow(
        process.execPath,
        [
          '-e',
          `process.stderr.write('\\n  \\n  first line ' + 'x'.repeat(500) + '\\nsecond line'); process.exit(1)`,
        ],
        10_000,
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.startsWith('exit code 1: first line xxx'),
          error.message,
        );
        assert.ok(!error.message.includes('second line'), error.message);
        assert.ok(
          error.message.length <= 'exit code 1: '.length + 200,
          `reason should be capped within 200 chars: ${error.message.length}`,
        );
        return true;
      },
    );
  });

  await test('real child process: non-existent command -> throws error indicating failure to start', async () => {
    await assert.rejects(
      probeWindowsGpus((_file, _args, timeoutMs) =>
        runCommandOrThrow(
          '/definitely/not/a/real/powershell.exe',
          [],
          timeoutMs,
        ),
      ),
      /Windows GPU probe failed: could not start \(ENOENT\)/,
    );
  });

  await test('real child process: hangs without returning -> throws on timeout without waiting forever', async () => {
    const started = Date.now();
    await assert.rejects(
      probeWindowsGpus((_file, _args) =>
        runCommandOrThrow(
          process.execPath,
          ['-e', 'setTimeout(() => {}, 30000)'],
          300,
        ),
      ),
      /Windows GPU probe failed: timed out after 300 ms/,
    );
    assert.ok(Date.now() - started < 10_000, 'Should return promptly after timeout');
  });

  await test('Windows: uses PowerShell probe only, never calls systeminformation.graphics()', async () => {
    let runs = 0;
    const gpus = await enumerateGenericGpus({
      platform: 'win32',
      siGraphics: NO_SI,
      run: async () => {
        runs++;
        return 'GPU=Radeon RX 6600|Advanced Micro Devices, Inc.\n';
      },
      systemRoot: 'C:\\Windows',
    });
    assert.equal(runs, 1);
    assert.deepEqual(gpus, [
      { model: 'Radeon RX 6600', vendor: 'Advanced Micro Devices, Inc.' },
    ]);
  });

  await test('Windows: throws on probe failure (handled by detectGpus fallback logic) instead of returning silently', async () => {
    await assert.rejects(
      enumerateGenericGpus({
        platform: 'win32',
        siGraphics: NO_SI,
        run: async () => null,
      }),
      /GPU probe/,
    );
  });

  await test('Windows: run throws error with reason -> reason is preserved in error message (detectGpus logs it)', async () => {
    await assert.rejects(
      enumerateGenericGpus({
        platform: 'win32',
        siGraphics: NO_SI,
        run: async () => {
          throw new Error('exit code 1: Access is denied');
        },
      }),
      /Windows GPU probe failed: exit code 1: Access is denied/,
    );
  });

  await test('probe budget: longer than 10 seconds (on real windows-latest, first PowerShell cold start took 10.1s)', async () => {
    assert.ok(
      WINDOWS_GPU_PROBE_TIMEOUT_MS > 10_000,
      `budget ${WINDOWS_GPU_PROBE_TIMEOUT_MS} ms cannot cover PowerShell cold start`,
    );
    // Production entry point uses this budget by default so no caller quietly passes a shorter timeout
    const budgets: number[] = [];
    await enumerateGenericGpus({
      platform: 'win32',
      siGraphics: NO_SI,
      run: async (_file, _args, timeoutMs) => {
        budgets.push(timeoutMs);
        return '';
      },
    });
    assert.deepEqual(budgets, [WINDOWS_GPU_PROBE_TIMEOUT_MS]);
  });

  await test('Windows: probe succeeds with no GPUs -> empty list (not an error)', async () => {
    assert.deepEqual(
      await enumerateGenericGpus({
        platform: 'win32',
        siGraphics: NO_SI,
        run: async () => '',
      }),
      [],
    );
  });

  for (const platform of ['darwin', 'linux'] as const) {
    await test(`${platform}: uses systeminformation.graphics() and filters out entries with neither model nor vendor`, async () => {
      let runs = 0;
      const gpus = await enumerateGenericGpus({
        platform,
        siGraphics: async () => ({
          controllers: [
            { model: 'Apple M2 Pro', vendor: 'Apple' },
            { model: '', vendor: '' },
            { model: 'Radeon Pro', vendor: undefined },
          ],
        }),
        run: async () => {
          runs++;
          return null;
        },
      });
      assert.equal(runs, 0, `${platform} should not invoke PowerShell`);
      assert.deepEqual(gpus, [
        { model: 'Apple M2 Pro', vendor: 'Apple' },
        { model: 'Radeon Pro', vendor: '' },
      ]);
    });
  }

  await test('Non-Windows: graphics() without controllers field -> empty list', async () => {
    assert.deepEqual(
      await enumerateGenericGpus({
        platform: 'linux',
        siGraphics: async () => ({}),
        run: async () => null,
      }),
      [],
    );
  });

  await test('Non-Windows: graphics() times out -> throws without leaving timers that keep the process alive', async () => {
    const started = Date.now();
    await assert.rejects(
      enumerateGenericGpus({
        platform: 'linux',
        siGraphics: () => new Promise(() => {}),
        run: async () => null,
        timeoutMs: 100,
      }),
      /timeout/i,
    );
    assert.ok(Date.now() - started < 5000);
  });

  await test('Non-Windows: graphics() throws -> rethrows as-is', async () => {
    await assert.rejects(
      enumerateGenericGpus({
        platform: 'linux',
        siGraphics: async () => {
          throw new Error('lspci missing');
        },
        run: async () => null,
      }),
      /lspci missing/,
    );
  });

  process.off('uncaughtException', onUncaught);
  assert.deepEqual(uncaught, [], 'There should be no uncaught exceptions during the entire suite');
  finish('GPU enumeration');
}

void main();
