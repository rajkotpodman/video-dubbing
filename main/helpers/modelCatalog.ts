import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { store } from './storeManager';
import { getPath } from './whisper';
import { resolveModelRoot } from './storagePaths';
import {
  cacheDirNameToModelId,
  hfRepoToCacheDirName,
  getCt2HfRepo,
} from './fasterWhisperModelCatalog';
import {
  inspectCt2SnapshotRoot,
  type Ct2SnapshotInspection,
} from './modelImport';

/** ggml path: same semantics, reusing getPath('modelsPath') */
export function getGgmlModelsPath(): string {
  return getPath('modelsPath') as string;
}

export function getFasterWhisperModelsPath(): string {
  // Resolution chain: individual override > unified storage directory > userData default (storagePaths.ts)
  const resolved = resolveModelRoot(
    'ct2',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

/**
 * Standard HuggingFace Hub cache subdirectory: {modelsPath}/hub/models--*.
 *
 * Returns the path only without creating or moving directories: the model path may point
 * to a cache shared with other HuggingFace software (models--* directly underneath, #519).
 * This function is called when refreshing the model list, transcribing, and downloading, so
 * modifying the user directory here would rewrite the shared cache on every refresh.
 * The read side supports both {modelsPath}/ and {modelsPath}/hub/
 * (inspectCt2ModelSnapshot / getFasterWhisperModelsInstalled), and the directory is
 * created on demand by the downloader on first download.
 */
export function getFasterWhisperHubDir(): string {
  return path.join(getFasterWhisperModelsPath(), 'hub');
}

export function toCt2CacheDirName(modelId: string): string {
  return hfRepoToCacheDirName(getCt2HfRepo(modelId));
}

export function getCt2ModelCacheDir(modelId: string): string {
  return path.join(getFasterWhisperHubDir(), toCt2CacheDirName(modelId));
}

/** Inspect snapshots under the UI model directory and preserve diagnostics for incomplete models. */
export function inspectCt2ModelSnapshot(
  modelId: string,
): Ct2SnapshotInspection {
  const dirName = toCt2CacheDirName(modelId);
  const snapshotRoots = [
    path.join(getFasterWhisperHubDir(), dirName, 'snapshots'),
    path.join(getFasterWhisperModelsPath(), dirName, 'snapshots'),
  ];

  let firstIncomplete: Ct2SnapshotInspection | null = null;
  for (const snapshotRoot of snapshotRoots) {
    const inspection = inspectCt2SnapshotRoot(snapshotRoot);
    if (inspection.snapshotDir) return inspection;
    if (!firstIncomplete && inspection.incompleteSnapshotDir) {
      firstIncomplete = inspection;
    }
  }
  return (
    firstIncomplete || {
      ok: false,
      snapshotDir: null,
      incompleteSnapshotDir: null,
      issues: [],
    }
  );
}

/** Return only the absolute path of a complete, loadable CT2 snapshot. */
export function resolveCt2ModelSnapshotDir(modelId: string): string | null {
  return inspectCt2ModelSnapshot(modelId).snapshotDir;
}

function snapshotDirHasCompleteModel(snapshotRoot: string): boolean {
  return inspectCt2SnapshotRoot(snapshotRoot).snapshotDir !== null;
}

function collectInstalledFromHubLikeDir(
  hubDir: string,
  found: Set<string>,
): void {
  if (!fs.existsSync(hubDir)) return;
  for (const entry of fs.readdirSync(hubDir)) {
    const mapped = cacheDirNameToModelId(entry);
    if (!mapped) continue;
    const snapshotRoot = path.join(hubDir, entry, 'snapshots');
    if (snapshotDirHasCompleteModel(snapshotRoot)) {
      found.add(mapped);
    }
  }
}

/** Scan the UI model directory and return a list of logical model IDs */
export function getFasterWhisperModelsInstalled(): string[] {
  const root = getFasterWhisperModelsPath();
  const found = new Set<string>();

  collectInstalledFromHubLikeDir(getFasterWhisperHubDir(), found);
  collectInstalledFromHubLikeDir(root, found);

  return Array.from(found).sort();
}

/** ggml model name -> faster-whisper id */
export function toFasterWhisperModelId(ggmlName: string): string {
  const base = ggmlName
    .toLowerCase()
    .replace(/-q\d+_\d+$/, '')
    .replace(/\.en$/, '.en');
  const map: Record<string, string> = {
    'large-v3-turbo': 'large-v3-turbo',
    'large-v3': 'large-v3',
    'large-v2': 'large-v2',
    'large-v1': 'large-v1',
  };
  return map[base] || base;
}
