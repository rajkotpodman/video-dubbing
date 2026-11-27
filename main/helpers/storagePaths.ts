import path from 'path';
import { containsCjk } from '../../types/pathValidation';

/**
 * Core resolution logic for unified storage root (depends only on path, no Electron, making it easy to unit-test under Node,
 * following modelImport.ts).
 *
 * Resolution priority (design D1):
 *   Per-engine override > settings.storageRoot/<existing default subdir> > <default base>/<existing default subdir>
 *
 * Side effects like mkdir are outside this module: each getter ensures directory existence after receiving the result (existing behavior).
 */

export type StorageSource = 'override' | 'storageRoot' | 'default';

export interface ResolvedStorageLocation {
  path: string;
  source: StorageSource;
}

/** Purpose identifiers participating in unified root resolution. */
export type StorageKind =
  | 'ggml'
  | 'ct2'
  | 'funasr'
  | 'qwen'
  | 'firered'
  | 'parakeet'
  | 'tts';

/** Shared subpath segments under both "unified root" and "userData default" for each purpose (design D2). */
export const STORAGE_SUBPATHS: Record<StorageKind, string[]> = {
  ggml: ['whisper-models'],
  ct2: ['faster-whisper-models'],
  funasr: ['models', 'funasr'],
  qwen: ['models', 'qwen'],
  firered: ['models', 'firered'],
  parakeet: ['models', 'parakeet'],
  tts: ['models', 'tts'],
};

/** Shared subpath under unified root and userData for the faster-whisper self-contained runtime. */
export const PY_ENGINES_SUBPATH = ['py-engines'];

/** Trim-empty semantics aligned with modelImport.resolveOverridePath: empty string / whitespace-only / undefined treated as unset. */
function normalized(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveStorageLocation(input: {
  /** Per-purpose override value (one of the existing model path keys in settings) */
  override?: string | null;
  /** settings.storageRoot */
  storageRoot?: string | null;
  /** Subpath segments under the root directory (unified root or default base) */
  subpath: string[];
  /** Default base (userData), passed by the caller to keep this function pure */
  defaultBase: string;
}): ResolvedStorageLocation {
  const override = normalized(input.override);
  if (override.length > 0) {
    return { path: override, source: 'override' };
  }
  const storageRoot = normalized(input.storageRoot);
  if (storageRoot.length > 0) {
    return {
      path: path.join(storageRoot, ...input.subpath),
      source: 'storageRoot',
    };
  }
  return {
    path: path.join(input.defaultBase, ...input.subpath),
    source: 'default',
  };
}

/** Subset of settings fields related to model root resolution (structural access to avoid depending on StoreType). */
export interface StoragePathSettings {
  storageRoot?: string;
  modelsPath?: string;
  fasterWhisperModelsPath?: string;
  funasrModelsPath?: string;
  qwenModelsPath?: string;
  fireRedModelsPath?: string;
  parakeetModelsPath?: string;
  ttsModelsPath?: string;
  useCustomTempDir?: boolean;
  customTempDir?: string;
}

export function resolveTaskRunsRoot(
  settings: Pick<StoragePathSettings, 'storageRoot'> | null | undefined,
  userData: string,
): ResolvedStorageLocation {
  return resolveStorageLocation({
    storageRoot: settings?.storageRoot,
    defaultBase: userData,
    subpath: ['task-runs'],
  });
}

const OVERRIDE_KEYS: Record<StorageKind, keyof StoragePathSettings> = {
  ggml: 'modelsPath',
  ct2: 'fasterWhisperModelsPath',
  funasr: 'funasrModelsPath',
  qwen: 'qwenModelsPath',
  firered: 'fireRedModelsPath',
  parakeet: 'parakeetModelsPath',
  tts: 'ttsModelsPath',
};

/** Resolve the model root directory (with source) for a given purpose from settings. */
export function resolveModelRoot(
  kind: StorageKind,
  settings: StoragePathSettings | undefined | null,
  userDataPath: string,
): ResolvedStorageLocation {
  return resolveStorageLocation({
    override: settings?.[OVERRIDE_KEYS[kind]] as string | undefined,
    storageRoot: settings?.storageRoot,
    subpath: STORAGE_SUBPATHS[kind],
    defaultBase: userDataPath,
  });
}

/**
 * faster-whisper self-contained runtime root directory:
 *   storageRoot/py-engines > userData/py-engines
 *
 * No separate override setting exists for the runtime; resolved separately from the model directory
 * to avoid mistaking a CT2 model override path for the runtime base.
 */
export function resolvePyEnginesRoot(
  settings: Pick<StoragePathSettings, 'storageRoot'> | undefined | null,
  userDataPath: string,
): ResolvedStorageLocation {
  return resolveStorageLocation({
    storageRoot: settings?.storageRoot,
    subpath: PY_ENGINES_SUBPATH,
    defaultBase: userDataPath,
  });
}

/**
 * Three-tier temp directory resolution (design D5):
 *   useCustomTempDir && customTempDir > storageRoot/temp > system temp/whisper-subtitles
 * Note that the default subdir name (whisper-subtitles) differs from the subdir under the unified root (temp),
 * so resolveStorageLocation is not reused here.
 */
export function resolveTempDir(input: {
  useCustomTempDir?: boolean;
  customTempDir?: string | null;
  storageRoot?: string | null;
  /** System temp directory (app.getPath('temp')), passed by the caller to keep this function pure */
  systemTempDir: string;
}): ResolvedStorageLocation {
  const custom = normalized(input.customTempDir);
  if (input.useCustomTempDir && custom.length > 0) {
    return { path: custom, source: 'override' };
  }
  const storageRoot = normalized(input.storageRoot);
  if (storageRoot.length > 0) {
    return { path: path.join(storageRoot, 'temp'), source: 'storageRoot' };
  }
  return {
    path: path.join(input.systemTempDir, 'whisper-subtitles'),
    source: 'default',
  };
}

/** All storage path keys in settings (scope of CJK fallback guard, design D6-2). */
export const STORAGE_PATH_SETTING_KEYS = [
  'storageRoot',
  'modelsPath',
  'fasterWhisperModelsPath',
  'funasrModelsPath',
  'qwenModelsPath',
  'fireRedModelsPath',
  'parakeetModelsPath',
  'ttsModelsPath',
  'customTempDir',
] as const;

/**
 * Main-process fallback: strip path keys containing CJK characters from settings patch.
 * Covers both write paths—setSettings IPC and config import (configExporter)—
 * renderer path-selection validation is the primary enforcement; this guards against bypass.
 */
export function sanitizeStoragePathPatch(
  patch: Record<string, unknown> | undefined | null,
): { sanitized: Record<string, unknown>; rejectedKeys: string[] } {
  const sanitized: Record<string, unknown> = { ...(patch ?? {}) };
  const rejectedKeys: string[] = [];
  for (const key of STORAGE_PATH_SETTING_KEYS) {
    const value = sanitized[key];
    if (typeof value === 'string' && containsCjk(value)) {
      delete sanitized[key];
      rejectedKeys.push(key);
    }
  }
  return { sanitized, rejectedKeys };
}

/**
 * Legacy modelsPath normalization check (design D4-2): a persisted value equal to the factory default
 * (userData/whisper-models) is treated as "not overridden" and deleted on startup so it follows the unified root.
 */
export function isFactoryDefaultGgmlPath(
  modelsPath: string | undefined | null,
  userDataPath: string,
): boolean {
  const value = normalized(modelsPath);
  if (value.length === 0) return false;
  return value === path.join(userDataPath, ...STORAGE_SUBPATHS.ggml);
}
