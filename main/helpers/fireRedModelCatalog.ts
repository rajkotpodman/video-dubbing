import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { resolveBundledVadPath } from './modelImport';
import { resolveModelRoot } from './storagePaths';
import {
  getGithubBase,
  getGithubProxyPrefix,
  getModelScopeBase,
} from './config/downloadConfig';

/** FireRed model root directory: individual override > unified storage directory > userData/models/firered */
export function getFireRedModelsRoot(): string {
  const { store } = require('./store') as typeof import('./store');
  const root = resolveModelRoot(
    'firered',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

/** FireRed sub-model ID (maps 1-to-1 with local subdirectory). Currently only AED-L int8. */
export type FireRedModelId = 'fire-red-asr-large-zh-en';

/** Default (currently sole) FireRed model. */
export const FIRERED_DEFAULT_MODEL_ID: FireRedModelId =
  'fire-red-asr-large-zh-en';

/**
 * FireRed model download sources:
 * - modelscope: direct per-file download from the official ModelScope mirror (fastest on domestic CDN, no unpacking needed);
 * - ghproxy: full GitHub release archive proxied via gh-proxy.com (accelerated in mainland China);
 * - github: direct full GitHub release archive (overseas).
 */
export type FireRedModelSource = 'modelscope' | 'ghproxy' | 'github';

/** Default download source: prefer ModelScope in mainland China (official mirror exists). */
export const FIRERED_DEFAULT_SOURCE: FireRedModelSource = 'modelscope';

/** Canonical source fallback order (domestic first): modelscope -> ghproxy -> github. */
const FIRERED_SOURCE_ORDER: FireRedModelSource[] = [
  'modelscope',
  'ghproxy',
  'github',
];

/** Put the selected source first and append the rest in canonical order for automatic fallback on download failure. */
export function getFireRedSourceOrder(
  selected: FireRedModelSource,
): FireRedModelSource[] {
  return [selected, ...FIRERED_SOURCE_ORDER.filter((s) => s !== selected)];
}

/** ModelScope per-file mapping: remote = path in repo, local = destination path relative to the model directory. */
export interface FireRedModelScopeFile {
  remote: string;
  local: string;
}

/**
 * FireRed model manifest: supports two acquisition methods —
 * - ModelScope per-file (modelScopeRepo + modelScopeFiles): preferred domestically, no unpacking needed;
 * - GitHub release tar.bz2 archive (releasePath + archiveName): fallback via gh-proxy / direct, requires unpacking.
 * sherpa-onnx FireRedASR-AED pair: encoder.int8 / decoder.int8 + tokens.txt.
 */
export interface FireRedModelSpec {
  id: FireRedModelId;
  dirName: string;
  /** For size/hardware hints (~1.74 GB unpacked; ~1.4 GB tar.bz2 download). */
  approxInstallBytes: number;
  /** ModelScope repository ID (per-file domestic source, official mirror). */
  modelScopeRepo: string;
  /** ModelScope per-file manifest (remote -> local). */
  modelScopeFiles: FireRedModelScopeFile[];
  /** GitHub release path (owner/repo/releases/download/tag), used to build archive URLs. */
  releasePath: string;
  /** Release archive filename (tar.bz2). */
  archiveName: string;
  /** Top-level directory name inside the archive (stripped via decompress strip:1; recorded here for reference only). */
  archiveInnerDir: string;
  /** Required files (relative to dirName) to consider the model installed. */
  requiredFiles: string[];
}

const FIRERED_ARCHIVE =
  'sherpa-onnx-fire-red-asr-large-zh_en-2025-02-16.tar.bz2';
const FIRERED_INNER = 'sherpa-onnx-fire-red-asr-large-zh_en-2025-02-16';
const FIRERED_RELEASE_PATH = 'k2-fsa/sherpa-onnx/releases/download/asr-models';
/** Official ModelScope mirror of sherpa-onnx FireRedASR onnx (same author and contents as HF csukuangfj). */
const FIRERED_MS_REPO =
  'csukuangfj/sherpa-onnx-fire-red-asr-large-zh_en-2025-02-16';

export const FIRERED_MODELS: Record<FireRedModelId, FireRedModelSpec> = {
  'fire-red-asr-large-zh-en': {
    id: 'fire-red-asr-large-zh-en',
    dirName: 'fire-red-asr-large-zh-en',
    // encoder 1.29GB + decoder 425MB + tokens 70KB ~= 1.74GB (sum of measured byte sizes).
    approxInstallBytes: 1_740_000_000,
    modelScopeRepo: FIRERED_MS_REPO,
    // Files are flat at the root of the ModelScope repo (verified via the file tree API).
    modelScopeFiles: [
      { remote: 'encoder.int8.onnx', local: 'encoder.int8.onnx' },
      { remote: 'decoder.int8.onnx', local: 'decoder.int8.onnx' },
      { remote: 'tokens.txt', local: 'tokens.txt' },
    ],
    releasePath: FIRERED_RELEASE_PATH,
    archiveName: FIRERED_ARCHIVE,
    archiveInnerDir: FIRERED_INNER,
    requiredFiles: ['encoder.int8.onnx', 'decoder.int8.onnx', 'tokens.txt'],
  },
};

/** Download URL for the tar.bz2 archive sources (ghproxy/github). */
export function getFireRedArchiveUrl(
  spec: FireRedModelSpec,
  source: 'ghproxy' | 'github',
): string {
  const github = `${getGithubBase()}/${spec.releasePath}/${spec.archiveName}`;
  return source === 'ghproxy' ? `${getGithubProxyPrefix()}/${github}` : github;
}

/** Direct ModelScope single-file resolve link (302 redirect to domestic CDN, supports Range). */
export function getFireRedModelScopeFileUrl(
  spec: FireRedModelSpec,
  remote: string,
): string {
  return `${getModelScopeBase()}/models/${spec.modelScopeRepo}/resolve/master/${remote}`;
}

/** ModelScope file tree API (fetches each file's size to compute total progress). */
export function getFireRedModelScopeTreeUrl(spec: FireRedModelSpec): string {
  return `${getModelScopeBase()}/api/v1/models/${spec.modelScopeRepo}/repo/files?Revision=master&Recursive=true`;
}

export function getFireRedModelDir(id: FireRedModelId): string {
  const dir = path.join(getFireRedModelsRoot(), FIRERED_MODELS[id].dirName);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isFireRedModelInstalled(id: FireRedModelId): boolean {
  const dir = path.join(getFireRedModelsRoot(), FIRERED_MODELS[id].dirName);
  return FIRERED_MODELS[id].requiredFiles.every((f) =>
    fs.existsSync(path.join(dir, f)),
  );
}

/** Absolute paths to encoder/decoder + tokens (for the adapter to pass into worker model requests). */
export function getFireRedModelFiles(id: FireRedModelId): {
  encoder: string;
  decoder: string;
  tokens: string;
} {
  const dir = getFireRedModelDir(id);
  return {
    encoder: path.join(dir, 'encoder.int8.onnx'),
    decoder: path.join(dir, 'decoder.int8.onnx'),
    tokens: path.join(dir, 'tokens.txt'),
  };
}

/** Shared silero VAD: bundled with the app (extraResources/sherpa/vad/silero_vad.onnx), shared with other local sherpa ASR engines. */
export function getFireRedVadModelPath(): string {
  const { getExtraResourcesPath } =
    require('./utils') as typeof import('./utils');
  return resolveBundledVadPath(getExtraResourcesPath());
}

/** Whether the shared VAD is ready: checks if the bundled file exists (always true under a normal installation). */
export function isFireRedVadInstalled(): boolean {
  return fs.existsSync(getFireRedVadModelPath());
}

/** All FireRed model IDs (static, pure function, no disk access). */
export function getFireRedModelIds(): FireRedModelId[] {
  return Object.keys(FIRERED_MODELS) as FireRedModelId[];
}

/** Installed FireRed model IDs (accesses disk). */
export function getInstalledFireRedModels(): FireRedModelId[] {
  return getFireRedModelIds().filter((id) => isFireRedModelInstalled(id));
}

/**
 * Select the FireRed model to use (pure function):
 * - Use `requested` if it matches an installed model;
 * - Otherwise fall back to the first installed model;
 * - Return null if none are installed.
 */
export function resolveFireRedSelection(
  requested: string | undefined,
  installed: FireRedModelId[],
): { id: FireRedModelId } | null {
  if (installed.length === 0) return null;
  const ids = getFireRedModelIds();
  const normalized = (requested || '').toLowerCase();
  const chosen =
    ids.find((id) => id === normalized && installed.includes(id)) ??
    installed[0];
  return { id: chosen };
}

/** FireRed transcription is ready = at least one FireRed model and the shared silero VAD are both installed. */
export function isFireRedReady(): boolean {
  return getInstalledFireRedModels().length > 0 && isFireRedVadInstalled();
}

export function deleteFireRedModel(id: FireRedModelId): void {
  const dir = path.join(getFireRedModelsRoot(), FIRERED_MODELS[id].dirName);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
