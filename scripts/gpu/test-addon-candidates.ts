/**
 * addonLoader candidate order and what "CPU only" means when a custom acceleration package is present.
 *
 * - User-specified custom acceleration packages are loaded first on Windows / Linux across all acceleration modes
 *   (macOS is not affected by gpuMode). The "CPU only" candidate chain is custom package → built-in CPU, with
 *   built-in CPU kept as a fallback so it still works when the custom file fails to load.
 * - "CPU only" promises to "completely disable GPU acceleration", and the custom package may be a GPU build:
 *   therefore on Windows / Linux every native call forces use_gpu=false; other modes and macOS pass it through as-is.
 *
 * addonLoader depends on electron (via storeManager / utils / addonManager), following the test-cuda-wiring.ts pattern:
 * intercept require and replace those dependencies with stubs; candidate filtering (addonSuppression) and the circuit
 * breaker are pure logic and run normally. process.dlopen is also stubbed so no native module is actually loaded;
 * platform is mocked via stubs so this test can run on any OS.
 */
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { GpuMode } from '../../types/addon';
import { assert, finish, test } from './testkit';

type Loader = (
  this: unknown,
  request: string,
  parent: { filename?: string } | null,
  isMain: boolean,
) => unknown;
const moduleInternals = Module as unknown as { _load: Loader };
const originalLoad = moduleInternals._load;
const originalDlopen = process.dlopen;

type Platform = 'win32' | 'linux' | 'darwin';
interface NativeCall {
  file: string;
  params: Record<string, unknown>;
}

// -- Fake files on disk: tryLoadCandidate checks that the file exists first --
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-candidates-'));
const builtinCpu = path.join(root, 'addons', 'addon.node');
const builtinVulkan = path.join(root, 'addons', 'addon.vulkan.node');
const builtinCoreml = path.join(root, 'addons', 'addon.coreml.node');
const customAddon = path.join(root, 'custom', 'addon-linux-x64-avx.node');
for (const file of [builtinCpu, builtinVulkan, builtinCoreml, customAddon]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

// -- Stub state: reset before each test case --
let platform: Platform = 'win32';
let appleSilicon = false;
let customPath: string | null = null;
let failLoad = new Set<string>();
let nativeCalls: NativeCall[] = [];
const storeData = new Map<string, unknown>();

moduleInternals._load = function (request, parent, isMain) {
  // Replace only addonLoader's own dependencies so other modules requiring the same relative paths are unaffected
  if (parent?.filename && /[\\/]addonLoader\.[tj]s$/.test(parent.filename)) {
    if (request === './storeManager') {
      return {
        store: {
          get: (key: string) => storeData.get(key),
          set: (key: string, value: unknown) => {
            storeData.set(key, value);
          },
        },
        logMessage: () => {},
      };
    }
    if (request === './utils') {
      return {
        getExtraResourcesPath: () => root,
        isAppleSilicon: () => appleSilicon,
      };
    }
    if (request === './cudaUtils') {
      return {
        getEffectivePlatform: () => platform,
        getGpuEnvironment: async () => ({
          platform,
          gpus: [],
          nvidia: null,
          vulkanRuntime: false,
        }),
        getBuiltinVulkanAddonPath: () => builtinVulkan,
      };
    }
    if (request === './addonManager') {
      return {
        getSelectedAddonVersion: () => null,
        isAddonInstalled: () => false,
        getAddonVersionDir: (version: string) =>
          path.join(root, 'userData', version),
        hasDependentLibs: () => false,
        getCustomAddonPath: () => customPath,
      };
    }
    if (request === './crash/nativeGuard') {
      return {
        beginNativeCall: () => () => {},
        isBreakerDisabledByEnv: () => true,
        lookupSuppression: () => null,
        recordNativeSuccess: () => {},
      };
    }
    if (request === './crash/cudaCompat') {
      return {
        partitionByCudaCompat: (candidates: unknown[]) => ({
          kept: candidates,
          incompatible: [],
        }),
      };
    }
    if (request === './engines/whisperAudioInput') {
      return { withNativeSafeAudioInput: (fn: unknown) => fn };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const addonLoader =
  require('../../main/helpers/addonLoader') as typeof import('../../main/helpers/addonLoader');

// Swap dlopen after modules are loaded so it doesn't block native dependency loading
process.dlopen = ((
  module: { exports: Record<string, unknown> },
  filename: string,
) => {
  if (failLoad.has(filename)) throw new Error(`dlopen failed: ${filename}`);
  module.exports.whisper = (
    params: Record<string, unknown>,
    callback: (error: Error | null, result?: unknown) => void,
  ) => {
    nativeCalls.push({ file: filename, params });
    callback(null, { ok: true });
  };
}) as typeof process.dlopen;

function resetWorld() {
  platform = 'win32';
  appleSilicon = false;
  customPath = null;
  failLoad = new Set();
  nativeCalls = [];
  storeData.clear();
  addonLoader.setLoadResultNotifier(null);
  addonLoader.clearAddonLoadCache();
}

const ctx = (gpuMode: GpuMode, coremlEligible = false) => ({
  gpuMode,
  coremlEligible,
});
const describeChain = (
  candidates: Array<{ backend: string; source: string }>,
) => candidates.map((c) => `${c.backend}(${c.source})`);
const DESKTOP: Platform[] = ['win32', 'linux'];

async function main() {
  // -- Candidate order --

  await test('Windows / Linux: CPU-only without custom package -> built-in CPU package only', async () => {
    for (const p of DESKTOP) {
      resetWorld();
      platform = p;
      const chain = await addonLoader.resolveCandidates(ctx('cpu-only'));
      assert.deepEqual(describeChain(chain), ['cpu(builtin)'], p);
    }
  });

  await test('Windows / Linux: CPU-only with custom package -> custom package first, built-in CPU as fallback', async () => {
    for (const p of DESKTOP) {
      resetWorld();
      platform = p;
      customPath = customAddon;
      const chain = await addonLoader.resolveCandidates(ctx('cpu-only'));
      assert.deepEqual(
        describeChain(chain),
        ['custom(custom)', 'cpu(builtin)'],
        p,
      );
      assert.equal(chain[0].path, customAddon);
      assert.equal(chain[1].path, builtinCpu);
    }
  });

  await test('Windows / Linux: auto and GPU-only -> custom package still first, GPU-only omits built-in CPU', async () => {
    for (const p of DESKTOP) {
      resetWorld();
      platform = p;
      customPath = customAddon;
      assert.deepEqual(
        describeChain(await addonLoader.resolveCandidates(ctx('auto'))),
        ['custom(custom)', 'vulkan(builtin)', 'cpu(builtin)'],
        `auto / ${p}`,
      );
      assert.deepEqual(
        describeChain(await addonLoader.resolveCandidates(ctx('gpu-only'))),
        ['custom(custom)', 'vulkan(builtin)'],
        `gpu-only / ${p}`,
      );
    }
  });

  await test('macOS: custom package first, candidate chain identical across all three acceleration modes', async () => {
    const modes: GpuMode[] = ['auto', 'gpu-only', 'cpu-only'];
    for (const mode of modes) {
      resetWorld();
      platform = 'darwin';
      appleSilicon = true;
      customPath = customAddon;
      assert.deepEqual(
        describeChain(await addonLoader.resolveCandidates(ctx(mode, true))),
        ['custom(custom)', 'coreml(builtin)', 'metal(builtin)'],
        mode,
      );
    }
  });

  // -- Via loadBestAddon: which package is actually loaded and what is passed during transcription --

  await test('CPU-only + custom package: loads custom package, forces use_gpu=false per transcription without mutating caller params', async () => {
    resetWorld();
    customPath = customAddon;
    const result = await addonLoader.loadBestAddon(ctx('cpu-only'));

    assert.equal(result.backend, 'custom');
    assert.equal(result.path, customAddon);
    assert.equal(result.fallback, false);

    const params = { model: 'ggml-base.bin', language: 'en', use_gpu: true };
    await result.whisperAsync(params);

    assert.equal(nativeCalls.length, 1);
    assert.equal(nativeCalls[0].file, customAddon);
    assert.equal(
      nativeCalls[0].params.use_gpu,
      false,
      'Under "CPU only", GPU-enabled custom packages must also not use GPU',
    );
    assert.equal(nativeCalls[0].params.language, 'en', 'Remaining parameters are passed through as-is');
    assert.equal(nativeCalls[0].params.model, 'ggml-base.bin');
    assert.equal(params.use_gpu, true, "The caller's parameter object should not be mutated");
  });

  await test('CPU-only + custom package fails to load: falls back to built-in CPU and records failure reason', async () => {
    resetWorld();
    customPath = customAddon;
    failLoad.add(customAddon);
    const result = await addonLoader.loadBestAddon(ctx('cpu-only'));

    assert.equal(result.backend, 'cpu');
    assert.equal(result.path, builtinCpu);
    assert.equal(result.fallback, true);
    assert.equal(result.failedAttempts[0]?.backend, 'custom');
    assert.match(result.failedAttempts[0]?.error ?? '', /dlopen failed/);
  });

  await test('CPU-only without custom package: loads built-in CPU package as normal', async () => {
    resetWorld();
    const result = await addonLoader.loadBestAddon(ctx('cpu-only'));

    assert.equal(result.backend, 'cpu');
    assert.equal(result.path, builtinCpu);
    assert.equal(result.fallback, false);
  });

  await test('auto + custom package: use_gpu is passed through as-is; only "CPU only" forces it to false', async () => {
    resetWorld();
    customPath = customAddon;
    const result = await addonLoader.loadBestAddon(ctx('auto'));

    assert.equal(result.backend, 'custom');
    await result.whisperAsync({ use_gpu: true });
    assert.equal(nativeCalls[0].params.use_gpu, true);
  });

  await test('macOS: "CPU only" setting does not affect use_gpu (macOS is unaffected by gpuMode)', async () => {
    resetWorld();
    platform = 'darwin';
    appleSilicon = true;
    customPath = customAddon;
    const result = await addonLoader.loadBestAddon(ctx('cpu-only', true));

    assert.equal(result.backend, 'custom');
    await result.whisperAsync({ use_gpu: true });
    assert.equal(nativeCalls[0].params.use_gpu, true);
  });

  await test('Historical fallback on startup is kept for diagnostics only, not as current active backend', () => {
    resetWorld();
    const historical = {
      backend: 'vulkan',
      fallback: true,
      loadedAt: '2026-10-22T17:38:52.654Z',
    };
    storeData.set('lastAddonLoadResult', historical);
    assert.equal(addonLoader.getActiveBackend(), null);
    assert.equal(storeData.get('lastAddonLoadResult'), historical);
  });

  await test('Reinstalling/switching package clears current fallback status and notifies UI while preserving history', async () => {
    resetWorld();
    customPath = customAddon;
    failLoad.add(customAddon);
    await addonLoader.loadBestAddon(ctx('auto'));
    assert.equal(addonLoader.getActiveBackend()?.fallback, true);
    const historical = storeData.get('lastAddonLoadResult');
    const history = structuredClone(storeData.get('addonLoadHistory'));
    const events: unknown[] = [];
    addonLoader.setLoadResultNotifier((info) => events.push(info));

    addonLoader.clearAddonLoadCache();

    assert.equal(addonLoader.getActiveBackend(), null);
    assert.deepEqual(events, [null]);
    assert.equal(storeData.get('lastAddonLoadResult'), historical);
    assert.deepEqual(storeData.get('addonLoadHistory'), history);
  });

  await test('Clearing status and re-transcribing replaces pending status with real load result', async () => {
    resetWorld();
    customPath = customAddon;
    failLoad.add(customAddon);
    await addonLoader.loadBestAddon(ctx('auto'));
    addonLoader.clearAddonLoadCache();
    failLoad.clear();
    const events: unknown[] = [];
    addonLoader.setLoadResultNotifier((info) => events.push(info));
    await addonLoader.loadBestAddon(ctx('auto'));
    const active = addonLoader.getActiveBackend();
    assert.equal(active?.backend, 'custom');
    assert.equal(active?.fallback, false);
    assert.deepEqual(active?.failedAttempts, []);
    assert.deepEqual(events, [active]);
  });

  moduleInternals._load = originalLoad;
  process.dlopen = originalDlopen;
  fs.rmSync(root, { recursive: true, force: true });
  finish('addonLoader candidate order and "CPU only"');
}

void main();
