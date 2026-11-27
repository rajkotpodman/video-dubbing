import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import type {
  PyEngineManifest,
  PyEngineId,
  PyEngineVariant,
} from '../../../types/engine';
import { resolveReleaseBaseUrl } from '../download/sources';
import { store } from '../store';
import { resolvePyEnginesRoot } from '../storagePaths';
import { getParkedSlotName } from './parking';

/** Standalone release repository: https://github.com/buxuku/smartsub-py-engine */
export const PY_ENGINE_REPO = 'buxuku/smartsub-py-engine';

/** Rolling latest release; SmartSub always pulls the newest build from this tag */
export const PY_ENGINE_TAG = 'latest';

export function getPyEngineArtifactSuffix(): string {
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  }
  if (process.platform === 'win32') return 'windows-x64';
  if (process.platform === 'linux') return 'linux-x64';
  throw new Error(`Unsupported platform: ${process.platform}`);
}

/**
 * Full GPU (CUDA 12) variants are only released on windows-x64 / linux-x64 (platforms with gpu:true in the engine repo's release.yml).
 * macOS has no NVIDIA CUDA support, so it always uses the cpu package.
 */
export function isPyEngineVariantSupported(variant: PyEngineVariant): boolean {
  if (variant === 'cpu') return true;
  return process.platform === 'win32' || process.platform === 'linux';
}

/** Normalize variant: collapse 'cuda' to 'cpu' on platforms without CUDA support, otherwise return as-is. */
export function normalizePyEngineVariant(
  variant: PyEngineVariant | undefined | null,
): PyEngineVariant {
  const v: PyEngineVariant = variant === 'cuda' ? 'cuda' : 'cpu';
  return isPyEngineVariantSupported(v) ? v : 'cpu';
}

/** GitCode mirror uses a different owner than GitHub (buxuku1) with the same repo name. */
const PY_ENGINE_REPO_SLUGS = {
  github: PY_ENGINE_REPO,
  gitcode: 'buxuku1/smartsub-py-engine',
};

export function getPyEngineReleaseBaseUrl(
  source: 'github' | 'ghproxy' | 'gitcode',
  tag: string = PY_ENGINE_TAG,
): string {
  return resolveReleaseBaseUrl(source, PY_ENGINE_REPO_SLUGS, tag);
}

export function getPyEngineChecksumsUrl(
  source: 'github' | 'ghproxy' | 'gitcode',
  tag: string = PY_ENGINE_TAG,
): string {
  return `${getPyEngineReleaseBaseUrl(source, tag)}/checksums.sha256`;
}

export function getPyEngineManifestUrl(
  source: 'github' | 'ghproxy' | 'gitcode',
  tag: string = PY_ENGINE_TAG,
): string {
  return `${getPyEngineReleaseBaseUrl(source, tag)}/manifest.json`;
}

// ============================================================================
// faster-whisper single self-contained runtime: embedded PBS interpreter + site-packages + main.py
// (The old two-layer "built-in base (Layer1) + relocatable engine package (Layer2)" has been collapsed into
//  a single downloadable runtime; there is no longer a separately downloadable/built-in Python base.)
// ============================================================================

const DEFAULT_ENGINE_ID: PyEngineId = 'faster-whisper';

/**
 * Embedded python interpreter path inside the runtime (PBS layout, per platform):
 * win=<runtime>\python.exe, unix=<runtime>/bin/python3.
 */
export function getRuntimePythonPath(runtimeDir: string): string {
  return process.platform === 'win32'
    ? path.join(runtimeDir, 'python.exe')
    : path.join(runtimeDir, 'bin', 'python3');
}

/** Root directory for all engine runtimes: storageRoot/py-engines > userData/py-engines */
export function getPyEnginesRoot(): string {
  return resolvePyEnginesRoot(store.get('settings'), app.getPath('userData'))
    .path;
}

/** Runtime directory for a single engine: <effective runtime root>/<engineId> */
export function getEngineDir(engineId: PyEngineId = DEFAULT_ENGINE_ID): string {
  return path.join(getPyEnginesRoot(), engineId);
}

/** Runtime site-packages (attached to PYTHONPATH when spawning the embedded python) */
export function getEngineSitePackages(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): string {
  return path.join(getEngineDir(engineId), 'site-packages');
}

/** Runtime entry point main.py */
export function getEngineMainPy(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): string {
  return path.join(getEngineDir(engineId), 'main.py');
}

/**
 * Integrity criteria for a runtime under any directory = embedded interpreter + main.py + site-packages all present.
 * Used for both the current directory and .parked/ parked copies.
 */
export function isRuntimeDirIntact(runtimeDir: string): boolean {
  return (
    fs.existsSync(getRuntimePythonPath(runtimeDir)) &&
    fs.existsSync(path.join(runtimeDir, 'main.py')) &&
    fs.existsSync(path.join(runtimeDir, 'site-packages'))
  );
}

/**
 * Runtime ready = embedded interpreter + main.py + site-packages all present.
 * The self-contained runtime has no external base dependency, so the presence of the embedded interpreter is the key criterion.
 */
export function isRuntimeInstalled(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): boolean {
  return isRuntimeDirIntact(getEngineDir(engineId));
}

// ---------------------------------------------------------------------------
// Parked runtime: when switching variants, the old runtime is not deleted,
// but renamed and parked here so switching back only needs a directory swap
// without re-downloading (pure decision logic is in parking.ts).
// ---------------------------------------------------------------------------

/** Root directory for parked copies: <effective runtime root>/.parked (same volume as engine dir to guarantee atomic rename) */
export function getPyEngineParkedRoot(): string {
  return path.join(getPyEnginesRoot(), '.parked');
}

/**
 * Parked slot directory for an engine and variant: .parked/<engineId>-<variant>.
 * Pure path mapping without variant normalization (otherwise the cuda slot on macOS would alias the cpu slot and affect cleanup).
 */
export function getParkedEngineDir(
  engineId: PyEngineId,
  variant: PyEngineVariant,
): string {
  return path.join(
    getPyEngineParkedRoot(),
    getParkedSlotName(engineId, variant),
  );
}

/**
 * Intact variant in the parked slot ready for immediate activation; null if none.
 * By invariant at most one matches (always the opposite of the installed variant), so a scalar is returned instead of an array.
 */
export function getParkedVariant(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): PyEngineVariant | null {
  for (const v of ['cpu', 'cuda'] as PyEngineVariant[]) {
    if (isRuntimeDirIntact(getParkedEngineDir(engineId, v))) return v;
  }
  return null;
}

export function getEngineManifestPath(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): string {
  return path.join(getEngineDir(engineId), 'manifest.json');
}

import { readEngineManifestFromDir } from './runtimeImporter';
export { readEngineManifestFromDir };

export function readEngineManifest(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): PyEngineManifest | null {
  return readEngineManifestFromDir(getEngineDir(engineId));
}

export function writeEngineManifest(
  manifest: PyEngineManifest,
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): void {
  const dir = getEngineDir(engineId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    getEngineManifestPath(engineId),
    JSON.stringify(manifest, null, 2),
  );
}

/** Installed variant: reads local manifest.variant, falling back to 'cpu' if missing (legacy/uninstalled). */
export function getInstalledVariant(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
): PyEngineVariant {
  return normalizePyEngineVariant(readEngineManifest(engineId)?.variant);
}

/**
 * Runtime artifact name: smartsub-faster-whisper-runtime-<suffix>[-cuda].tar.gz (matches engine repo's release.yml).
 * The cpu variant has no suffix (original artifact name for backward compatibility); the cuda variant appends -cuda.
 */
export function getEngineArtifactName(
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
  variant: PyEngineVariant = 'cpu',
): string {
  const variantSuffix =
    normalizePyEngineVariant(variant) === 'cuda' ? '-cuda' : '';
  return `smartsub-${engineId}-runtime-${getPyEngineArtifactSuffix()}${variantSuffix}.tar.gz`;
}

export function getEngineDownloadUrl(
  source: 'github' | 'ghproxy' | 'gitcode',
  engineId: PyEngineId = DEFAULT_ENGINE_ID,
  variant: PyEngineVariant = 'cpu',
  tag: string = PY_ENGINE_TAG,
): string {
  return `${getPyEngineReleaseBaseUrl(source, tag)}/${getEngineArtifactName(engineId, variant)}`;
}
