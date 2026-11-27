import path from 'path';
import fs from 'fs';
import { promisify } from 'util';
import { store, logMessage } from './storeManager';
import { getExtraResourcesPath, isAppleSilicon } from './utils';
import {
  getEffectivePlatform,
  getGpuEnvironment,
  getBuiltinVulkanAddonPath,
} from './cudaUtils';
import {
  getSelectedAddonVersion,
  isAddonInstalled,
  getAddonVersionDir,
  hasDependentLibs,
  getCustomAddonPath,
} from './addonManager';
import {
  buildAllSuppressedError,
  candidateKeyOf,
  describeSuppressed,
  gpuFingerprint,
  partitionCandidates,
} from './crash/addonSuppression';
import { usesGpu } from './crash/breaker';
import { withNativeSafeAudioInput } from './engines/whisperAudioInput';
import { partitionByCudaCompat } from './crash/cudaCompat';
import {
  beginNativeCall,
  isBreakerDisabledByEnv,
  lookupSuppression,
  recordNativeSuccess,
} from './crash/nativeGuard';
import type {
  AddonVariant,
  GpuEnvironment,
  GpuMode,
  WhisperBackend,
  AddonSource,
  AddonLoadAttempt,
  AddonLoadResultInfo,
  AddonFallbackEvent,
  AddonLoadHistoryEntry,
} from '../../types/addon';

type WhisperFn = (
  params: Record<string, unknown>,
  callback: (error: Error | null, result?: unknown) => void,
) => void;

export type WhisperAsyncFn = (params: Record<string, unknown>) => Promise<any>;

export interface AddonLoadResult extends AddonLoadResultInfo {
  whisperAsync: WhisperAsyncFn;
}

export interface LoadContext {
  gpuMode: GpuMode;
  /** Apple Silicon and the current model has an encoder (CoreML available) */
  coremlEligible: boolean;
}

export interface AddonCandidate {
  backend: WhisperBackend;
  variant: AddonVariant | null;
  source: AddonSource;
  path: string;
}

let cachedResult: AddonLoadResult | null = null;
let cachedKey: string | null = null;
const notifiedFallbackReasons = new Set<string>();
let fallbackNotifier: ((event: AddonFallbackEvent) => void) | null = null;
let loadResultNotifier: ((info: AddonLoadResultInfo | null) => void) | null =
  null;

export function setFallbackNotifier(
  fn: (event: AddonFallbackEvent) => void,
): void {
  fallbackNotifier = fn;
}

export function setLoadResultNotifier(
  fn: ((info: AddonLoadResultInfo | null) => void) | null,
): void {
  loadResultNotifier = fn;
}

export function clearAddonLoadCache(): void {
  cachedResult = null;
  cachedKey = null;
  // Requires a fresh actual load after install/switch; the old result remains in store for diagnostics.
  loadResultNotifier?.(null);
}

function builtinAddonPath(file: string): string {
  return path.join(getExtraResourcesPath(), 'addons', file);
}

/**
 * Set dynamic library search path (must be called before dlopen)
 */
function setupLibraryPath(addonDir: string): void {
  const platform = getEffectivePlatform();
  const absoluteAddonDir = path.resolve(addonDir);

  if (platform === 'win32') {
    const currentPath = process.env.PATH || '';
    if (!currentPath.includes(absoluteAddonDir)) {
      process.env.PATH = `${absoluteAddonDir};${currentPath}`;
      logMessage(`Added ${absoluteAddonDir} to PATH for DLL loading`, 'info');
    }
  } else if (platform === 'linux') {
    const currentLdPath = process.env.LD_LIBRARY_PATH || '';
    if (!currentLdPath.includes(absoluteAddonDir)) {
      process.env.LD_LIBRARY_PATH = `${absoluteAddonDir}:${currentLdPath}`;
      logMessage(
        `Added ${absoluteAddonDir} to LD_LIBRARY_PATH for SO loading`,
        'info',
      );
    }
  }
}

/**
 * Generate load candidate list according to the recommendation matrix
 *
 * win/linux auto: custom -> selected (CUDA requires NVIDIA driver) -> userData vulkan -> built-in vulkan -> built-in CPU
 * win/linux gpu-only: same as auto, without built-in CPU
 * win/linux cpu-only: custom -> built-in CPU (GPU disabled; see use_gpu handling in loadBestAddon)
 * darwin: custom -> CoreML (when available) -> built-in (Metal on arm64, CPU on intel), unaffected by gpuMode
 *
 * Exported only for unit tests (scripts/gpu/test-addon-candidates.ts).
 */
export async function resolveCandidates(
  ctx: LoadContext,
): Promise<AddonCandidate[]> {
  const platform = getEffectivePlatform();
  const candidates: AddonCandidate[] = [];
  const builtinDefault: AddonCandidate = {
    backend: platform === 'darwin' && isAppleSilicon() ? 'metal' : 'cpu',
    variant: null,
    source: 'builtin',
    path: builtinAddonPath('addon.node'),
  };

  if (platform === 'darwin') {
    const customPath = getCustomAddonPath();
    if (customPath) {
      candidates.push({
        backend: 'custom',
        variant: null,
        source: 'custom',
        path: customPath,
      });
    }
    if (ctx.coremlEligible) {
      candidates.push({
        backend: 'coreml',
        variant: null,
        source: 'builtin',
        path: builtinAddonPath('addon.coreml.node'),
      });
    }
    candidates.push(builtinDefault);
    return candidates;
  }

  // custom unconditionally has the highest priority (fixes legacy issue where non-NVIDIA environments ignored custom paths).
  // "CPU-only" is no exception: an explicit user-specified addon takes precedence over mode selection, with built-in CPU as fallback;
  // "no GPU" is enforced by loadBestAddon overriding use_gpu=false on every native call.
  const customPath = getCustomAddonPath();
  if (customPath) {
    candidates.push({
      backend: 'custom',
      variant: null,
      source: 'custom',
      path: customPath,
    });
  }

  if (ctx.gpuMode === 'cpu-only') {
    candidates.push(builtinDefault);
    return candidates;
  }

  const gpuEnv = await getGpuEnvironment();
  const selected = getSelectedAddonVersion();

  if (selected && isAddonInstalled(selected)) {
    if (selected === 'vulkan') {
      candidates.push({
        backend: 'vulkan',
        variant: 'vulkan',
        source: 'userData',
        path: path.join(getAddonVersionDir('vulkan'), 'addon.node'),
      });
    } else if (gpuEnv.nvidia?.gpuSupport.supported) {
      candidates.push({
        backend: 'cuda',
        variant: selected,
        source: 'userData',
        path: path.join(getAddonVersionDir(selected), 'addon.node'),
      });
    } else {
      logMessage(
        `Selected CUDA addon ${selected} skipped: no NVIDIA GPU detected`,
        'warning',
      );
    }
  }

  // Vulkan downloaded to userData (newer than built-in); added as secondary candidate when not picked by selected
  if (selected !== 'vulkan' && isAddonInstalled('vulkan')) {
    candidates.push({
      backend: 'vulkan',
      variant: 'vulkan',
      source: 'userData',
      path: path.join(getAddonVersionDir('vulkan'), 'addon.node'),
    });
  }

  // Built-in Vulkan: do not pre-filter vulkanRuntime (detection is for UI diagnostics only); rely on dlopen try/catch fallback
  const builtinVulkan = getBuiltinVulkanAddonPath();
  if (fs.existsSync(builtinVulkan)) {
    candidates.push({
      backend: 'vulkan',
      variant: 'vulkan',
      source: 'builtin',
      path: builtinVulkan,
    });
  }

  if (ctx.gpuMode === 'auto') {
    candidates.push(builtinDefault);
  }

  return candidates;
}

/**
 * Attempt to load a single candidate (caller is responsible for try/catch)
 */
function tryLoadCandidate(candidate: AddonCandidate): WhisperFn {
  if (!fs.existsSync(candidate.path)) {
    throw new Error(`Addon not found: ${candidate.path}`);
  }
  const dir = path.dirname(candidate.path);
  if (hasDependentLibs(dir)) {
    setupLibraryPath(dir);
  }
  const module = { exports: { whisper: null } };
  process.dlopen(module, candidate.path);
  if (typeof module.exports.whisper !== 'function') {
    throw new Error(`Addon loaded but exports no whisper(): ${candidate.path}`);
  }
  return module.exports.whisper as WhisperFn;
}

/**
 * Register an in-flight marker for each native transcription call: if the process crashes during the call, the next launch knows which backend crashed.
 * All three call sites (built-in engine, chunked transcription, reference audio transcription) go through here without per-site changes.
 */
function guardNativeCall(
  native: WhisperAsyncFn,
  candidate: AddonCandidate,
): WhisperAsyncFn {
  const key = candidateKeyOf(candidate);
  return async (params) => {
    const model =
      typeof params?.model === 'string' ? path.basename(params.model) : '';
    const end = beginNativeCall({
      engine: 'whisper',
      backend: candidate.backend,
      candidateKey: key,
      candidatePath: candidate.path,
      phase: 'transcribe',
      ...(model ? { model } : {}),
    });
    try {
      const result = await native(params);
      // Completed cleanly once: previous accumulated abnormal-exit count for this backend is cleared
      recordNativeSuccess(key);
      return result;
    } finally {
      end();
    }
  };
}

/**
 * "CPU-only" promises to "completely disable GPU acceleration". A custom addon takes precedence over the acceleration mode and might be a GPU build,
 * which the candidate chain alone cannot guarantee, so on win/linux we force use_gpu to false on every native call (even if the caller omits it).
 * All transcription callers (built-in engine, chunked transcription, reference audio transcription) go through whisperAsync and need not check gpuMode themselves;
 * the built-in CPU addon already does not use GPU and is unaffected.
 */
function disableGpu(native: WhisperAsyncFn): WhisperAsyncFn {
  return (params) => native({ ...params, use_gpu: false });
}

function pushHistory(entry: AddonLoadHistoryEntry): void {
  const history: AddonLoadHistoryEntry[] = store.get('addonLoadHistory') || [];
  history.push(entry);
  while (history.length > 10) {
    history.shift();
  }
  store.set('addonLoadHistory', history);
}

function notifyFallback(
  expected: AddonCandidate,
  actual: AddonCandidate,
  attempts: AddonLoadAttempt[],
): void {
  const reasonKey = `${expected.backend}->${actual.backend}:${attempts[0]?.error || ''}`;
  if (notifiedFallbackReasons.has(reasonKey)) {
    return;
  }
  notifiedFallbackReasons.add(reasonKey);
  fallbackNotifier?.({
    expected: expected.backend,
    actual: actual.backend,
    reason: attempts[0]?.error || 'unknown',
  });
}

/**
 * Load the best available addon (core entry point)
 *
 * Candidates are tried one by one with try/catch dlopen; successful results are cached per session (cache key covers all decision inputs,
 * so changing settings alters the key and re-resolves automatically without manual invalidation).
 */
export async function loadBestAddon(
  ctx: LoadContext,
): Promise<AddonLoadResult> {
  const cacheKey = JSON.stringify({
    gpuMode: ctx.gpuMode,
    coremlEligible: ctx.coremlEligible,
    selected: getSelectedAddonVersion(),
    custom: getCustomAddonPath(),
  });
  if (cachedResult && cachedKey === cacheKey) {
    return cachedResult;
  }

  const candidates = await resolveCandidates(ctx);
  if (candidates.length === 0) {
    throw new Error('No addon candidates available');
  }
  logMessage(
    `Addon candidates: ${candidates.map((c) => `${c.backend}(${c.source})`).join(' -> ')}`,
    'info',
  );

  const failedAttempts: AddonLoadAttempt[] = [];

  let gpuEnv: GpuEnvironment | null = null;
  if (candidates.some((c) => usesGpu(candidateKeyOf(c)))) {
    try {
      gpuEnv = await getGpuEnvironment();
    } catch {
      // Failing to retrieve GPU info does not block the remaining checks
    }
  }
  const gpuFp = gpuEnv ? gpuFingerprint(gpuEnv) : undefined;

  // GPU compute capability is below the CUDA addon minimum requirement: loading may succeed, but running a kernel will abort the process,
  // so exclude it before loading and let the fallback chain handle it; keep it if compute capability is unknown. The fallback switch also disables this step.
  const { kept, incompatible } = isBreakerDisabledByEnv()
    ? { kept: candidates, incompatible: [] }
    : partitionByCudaCompat(
        candidates,
        gpuEnv?.gpus ?? [],
        store.get('settings')?.selectedCudaDevice,
      );
  for (const { candidate, incompatibility } of incompatible) {
    logMessage(
      `Skipping addon candidate (${candidate.backend} @ ${candidate.path}): ${incompatibility.reason}`,
      'warning',
    );
    failedAttempts.push({
      backend: candidate.backend,
      path: candidate.path,
      error: incompatibility.reason,
      timestamp: new Date().toISOString(),
    });
  }

  // Crash circuit breaker: candidates that previously crashed (or exited abnormally consecutively) are skipped and fall through the fallback chain
  const { usable, skipped } = partitionCandidates(kept, (key) =>
    lookupSuppression(key, gpuFp),
  );
  for (const { candidate, suppression } of skipped) {
    const reason = describeSuppressed(suppression);
    logMessage(
      `Skipping addon candidate (${candidate.backend} @ ${candidate.path}): ${reason}`,
      'warning',
    );
    failedAttempts.push({
      backend: candidate.backend,
      path: candidate.path,
      error: reason,
      timestamp: new Date().toISOString(),
    });
  }
  if (usable.length === 0 && skipped.length > 0) {
    throw buildAllSuppressedError(skipped, {
      language: store.get('settings')?.language === 'zh' ? 'zh' : 'en',
      gpuOnly: ctx.gpuMode === 'gpu-only',
    });
  }

  // "CPU-only" only applies on win/linux: macOS is unaffected by gpuMode (see resolveCandidates)
  const gpuDisabled =
    ctx.gpuMode === 'cpu-only' && getEffectivePlatform() !== 'darwin';

  for (const candidate of usable) {
    try {
      // Crashes can also occur during dlopen (if static initialization uses unsupported instructions)
      const endLoad = beginNativeCall({
        engine: 'whisper-load',
        backend: candidate.backend,
        candidateKey: candidateKeyOf(candidate),
        candidatePath: candidate.path,
        phase: 'dlopen',
      });
      let whisper: WhisperFn;
      try {
        whisper = tryLoadCandidate(candidate);
      } finally {
        endLoad();
      }
      const loadedAt = new Date().toISOString();
      // Input adaptation: native code cannot open non-ASCII audio paths on Windows, so pass a PCM buffer instead
      // (see engines/whisperAudioInput.ts). Covers all callers, including voice-cloning reference audio transcription.
      const whisperAsync = withNativeSafeAudioInput(
        guardNativeCall(promisify(whisper) as WhisperAsyncFn, candidate),
        { log: logMessage },
      );
      const result: AddonLoadResult = {
        whisperAsync: gpuDisabled ? disableGpu(whisperAsync) : whisperAsync,
        backend: candidate.backend,
        variant: candidate.variant,
        source: candidate.source,
        path: candidate.path,
        // Falling through to a later candidate because the primary one was suppressed also counts as a fallback
        fallback: candidate !== candidates[0],
        failedAttempts,
        loadedAt,
      };
      logMessage(
        `Whisper addon loaded: backend=${candidate.backend} source=${candidate.source} path=${candidate.path} fallback=${result.fallback}`,
        'info',
      );
      pushHistory({
        backend: candidate.backend,
        path: candidate.path,
        success: true,
        timestamp: loadedAt,
      });
      const { whisperAsync: _fn, ...info } = result;
      store.set('lastAddonLoadResult', info);
      loadResultNotifier?.(info);
      if (result.fallback) {
        notifyFallback(candidates[0], candidate, failedAttempts);
      }
      cachedResult = result;
      cachedKey = cacheKey;
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logMessage(
        `Failed to load addon candidate (${candidate.backend} @ ${candidate.path}): ${message}`,
        'warning',
      );
      const timestamp = new Date().toISOString();
      failedAttempts.push({
        backend: candidate.backend,
        path: candidate.path,
        error: message,
        timestamp,
      });
      pushHistory({
        backend: candidate.backend,
        path: candidate.path,
        success: false,
        error: message,
        timestamp,
      });
    }
  }

  const summary = failedAttempts
    .map((a) => `${a.backend}: ${a.error}`)
    .join('; ');
  if (ctx.gpuMode === 'gpu-only') {
    throw new Error(
      `GPU acceleration unavailable in GPU-only mode. ${summary}`,
    );
  }
  throw new Error(`Failed to load whisper addon. ${summary}`);
}

/**
 * Backend actually loaded in the current session. Persisted results are for diagnostics only and may not reflect the current environment.
 */
export function getActiveBackend(): AddonLoadResultInfo | null {
  if (cachedResult) {
    const { whisperAsync: _fn, ...info } = cachedResult;
    return info;
  }
  return null;
}
