import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import {
  resolveBundledVadPath,
  validateModelLayoutWithSizes,
  type LayoutCheckResult,
  type ModelFileSizeExpectation,
} from './modelImport';
import { resolveModelRoot } from './storagePaths';
import {
  getGithubBase,
  getGithubProxyPrefix,
  getModelScopeBase,
} from './config/downloadConfig';

/** Qwen models root directory: explicit override > unified storage directory > userData/models/qwen */
export function getQwenModelsRoot(): string {
  const { store } = require('./store') as typeof import('./store');
  const root = resolveModelRoot(
    'qwen',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

/** Qwen sub-model identifier (maps 1-to-1 with local subdirectory). */
export type QwenModelId = 'qwen3-asr-0.6b' | 'qwen3-asr-1.7b';

/** Default Qwen model: keep the smaller, more CPU-friendly 0.6B for compatibility with historical choices. */
export const QWEN_DEFAULT_MODEL_ID: QwenModelId = 'qwen3-asr-0.6b';

/**
 * Qwen model download sources:
 * - modelscope: per-file direct download from ModelScope China repo (fastest on domestic CDN, no extraction needed);
 * - ghproxy: GitHub release full archive proxied via gh-proxy.com (domestic acceleration);
 * - github: direct GitHub release full archive (overseas).
 */
export type QwenModelSource = 'modelscope' | 'ghproxy' | 'github';

/** Default download source: prefer ModelScope domestically. */
export const QWEN_DEFAULT_SOURCE: QwenModelSource = 'modelscope';

/** Canonical source fallback order (domestic first): modelscope -> ghproxy -> github. */
const QWEN_SOURCE_ORDER: QwenModelSource[] = [
  'modelscope',
  'ghproxy',
  'github',
];

/**
 * Place the selected source first and append the rest in canonical order for automatic fallback on download failure.
 * `supported` can restrict to sources actually available for the model (1.7B currently only has ModelScope per-file assets).
 */
export function getQwenSourceOrder(
  selected: QwenModelSource,
  supported: readonly QwenModelSource[] = QWEN_SOURCE_ORDER,
): QwenModelSource[] {
  const supportedSet = new Set(supported);
  const ordered = [
    selected,
    ...QWEN_SOURCE_ORDER.filter((s) => s !== selected),
  ];
  return ordered.filter(
    (source, index) =>
      supportedSet.has(source) && ordered.indexOf(source) === index,
  );
}

/** ModelScope per-file mapping: remote = path inside repo, local = destination path relative to model directory. */
export interface QwenModelScopeFile {
  remote: string;
  local: string;
  /** Official file size at the pinned revision, used for download integrity and model slot identity checks. */
  size: number;
}

/**
 * Qwen model manifest supporting two retrieval methods:
 * - ModelScope per-file (modelScopeRepo + modelScopeFiles): preferred domestically, no extraction needed;
 * - GitHub release tar.bz2 archive (releasePath + archiveName): fallback via gh-proxy / direct download, requires extraction.
 * sherpa-onnx Qwen3-ASR 4-piece set: conv_frontend / encoder / decoder + tokenizer directory.
 */
export interface QwenModelSpec {
  id: QwenModelId;
  dirName: string;
  /** Approximate installed size in bytes for disk/hardware hints. */
  approxInstallBytes: number;
  /** ModelScope repo ID (per-file domestic source). */
  modelScopeRepo: string;
  /** Pinned ModelScope revision so catalog sizes do not drift with master. */
  modelScopeRevision: string;
  /** ModelScope per-file manifest (remote -> local + exact size). */
  modelScopeFiles: QwenModelScopeFile[];
  /**
   * GitHub release path (owner/repo/releases/download/tag) used to build archive source URLs.
   * Omitting this indicates sherpa-onnx has not published a release archive for this variant, so only ModelScope is available.
   */
  releasePath?: string;
  /** Release archive filename (tar.bz2); present alongside releasePath. */
  archiveName?: string;
  /** Top-level directory name inside the archive (stripped via strip:1; recorded here for reference only). */
  archiveInnerDir?: string;
  /** Required files (relative to dirName) that must exist to consider the model installed. */
  requiredFiles: string[];
}

const QWEN_0_6B_ARCHIVE = 'sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2';
const QWEN_0_6B_INNER = 'sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25';
const QWEN_0_6B_RELEASE_PATH =
  'k2-fsa/sherpa-onnx/releases/download/asr-models';
/** sherpa-onnx's Qwen3-ASR ONNX files originate from this ModelScope repo (which k2-fsa packages into tar.bz2). */
const QWEN_MS_REPO = 'zengshuishui/Qwen3-ASR-onnx';
/** Immutable ModelScope revision matching the exact file sizes below. */
const QWEN_MS_REVISION = '9c182309f7bb075f241424441add9e16c5086dfb';

const QWEN_SHARED_TOKENIZER_FILES: QwenModelScopeFile[] = [
  {
    remote: 'tokenizer/vocab.json',
    local: 'tokenizer/vocab.json',
    size: 2_776_833,
  },
  {
    remote: 'tokenizer/merges.txt',
    local: 'tokenizer/merges.txt',
    size: 1_671_853,
  },
  {
    remote: 'tokenizer/tokenizer_config.json',
    local: 'tokenizer/tokenizer_config.json',
    size: 12_487,
  },
  {
    remote: 'tokenizer/config.json',
    local: 'tokenizer/config.json',
    size: 6_193,
  },
  {
    remote: 'tokenizer/chat_template.json',
    local: 'tokenizer/chat_template.json',
    size: 1_161,
  },
  {
    remote: 'tokenizer/preprocessor_config.json',
    local: 'tokenizer/preprocessor_config.json',
    size: 330,
  },
];

export const QWEN_MODELS: Record<QwenModelId, QwenModelSpec> = {
  'qwen3-asr-0.6b': {
    id: 'qwen3-asr-0.6b',
    dirName: 'qwen3-asr-0.6b',
    approxInstallBytes: 1_020_000_000,
    modelScopeRepo: QWEN_MS_REPO,
    modelScopeRevision: QWEN_MS_REVISION,
    modelScopeFiles: [
      {
        remote: 'model_0.6B/conv_frontend.onnx',
        local: 'conv_frontend.onnx',
        size: 44_148_281,
      },
      {
        remote: 'model_0.6B/encoder.int8.onnx',
        local: 'encoder.int8.onnx',
        size: 182_491_662,
      },
      {
        remote: 'model_0.6B/decoder.int8.onnx',
        local: 'decoder.int8.onnx',
        size: 755_914_231,
      },
      ...QWEN_SHARED_TOKENIZER_FILES,
    ],
    releasePath: QWEN_0_6B_RELEASE_PATH,
    archiveName: QWEN_0_6B_ARCHIVE,
    archiveInnerDir: QWEN_0_6B_INNER,
    // sherpa-onnx v1.13.2 explicitly checks tokenizer_config.json; all items are required.
    requiredFiles: [
      'conv_frontend.onnx',
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'tokenizer/vocab.json',
      'tokenizer/merges.txt',
      'tokenizer/tokenizer_config.json',
    ],
  },
  'qwen3-asr-1.7b': {
    id: 'qwen3-asr-1.7b',
    dirName: 'qwen3-asr-1.7b',
    // ModelScope int8 3-piece set + tokenizer total approx. 2.40 GB (decimal).
    approxInstallBytes: 2_405_000_000,
    modelScopeRepo: QWEN_MS_REPO,
    modelScopeRevision: QWEN_MS_REVISION,
    modelScopeFiles: [
      {
        remote: 'model_1.7B/conv_frontend.onnx',
        local: 'conv_frontend.onnx',
        size: 48_080_441,
      },
      {
        remote: 'model_1.7B/encoder.int8.onnx',
        local: 'encoder.int8.onnx',
        size: 314_222_162,
      },
      {
        remote: 'model_1.7B/decoder.int8.onnx',
        local: 'decoder.int8.onnx',
        size: 2_037_458_645,
      },
      ...QWEN_SHARED_TOKENIZER_FILES,
    ],
    // sherpa-onnx has not yet published a GitHub release archive for 1.7B, so archive fields are omitted.
    requiredFiles: [
      'conv_frontend.onnx',
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'tokenizer/vocab.json',
      'tokenizer/merges.txt',
      'tokenizer/tokenizer_config.json',
    ],
  },
};

/** Download sources actually supported by the model; returns only ModelScope when no release archive exists. */
export function getQwenSupportedSources(id: QwenModelId): QwenModelSource[] {
  const spec = QWEN_MODELS[id];
  return spec.releasePath && spec.archiveName
    ? [...QWEN_SOURCE_ORDER]
    : ['modelscope'];
}

/** tar.bz2 download URL for archive sources (ghproxy/github); returns null if no archive asset exists. */
export function getQwenArchiveUrl(
  spec: QwenModelSpec,
  source: 'ghproxy' | 'github',
): string | null {
  if (!spec.releasePath || !spec.archiveName) return null;
  const github = `${getGithubBase()}/${spec.releasePath}/${spec.archiveName}`;
  return source === 'ghproxy' ? `${getGithubProxyPrefix()}/${github}` : github;
}

/** Direct ModelScope single-file resolve URL (302 redirect to domestic CDN, supports Range requests). */
export function getQwenModelScopeFileUrl(
  spec: QwenModelSpec,
  remote: string,
): string {
  return `${getModelScopeBase()}/models/${spec.modelScopeRepo}/resolve/${spec.modelScopeRevision}/${remote}`;
}

/** ModelScope file tree API (retrieves per-file sizes to compute total progress). */
export function getQwenModelScopeTreeUrl(spec: QwenModelSpec): string {
  return `${getModelScopeBase()}/api/v1/models/${spec.modelScopeRepo}/repo/files?Revision=${spec.modelScopeRevision}&Recursive=true`;
}

export function getQwenModelDir(id: QwenModelId): string {
  const dir = path.join(getQwenModelsRoot(), QWEN_MODELS[id].dirName);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runtime-required files and their official sizes at the pinned revision. */
export function getQwenRequiredFileExpectations(
  id: QwenModelId,
): ModelFileSizeExpectation[] {
  const spec = QWEN_MODELS[id];
  const byLocal = new Map(
    spec.modelScopeFiles.map((file) => [file.local, file]),
  );
  return spec.requiredFiles.map((requiredPath) => {
    const file = byLocal.get(requiredPath);
    if (!file) {
      throw new Error(
        `qwen catalog missing size metadata for ${id}: ${requiredPath}`,
      );
    }
    return { path: requiredPath, size: file.size };
  });
}

/** Check whether the Qwen directory is complete and belongs to the specified model slot. */
export function validateQwenModelLayout(
  id: QwenModelId,
  dir: string,
): LayoutCheckResult {
  return validateModelLayoutWithSizes(dir, getQwenRequiredFileExpectations(id));
}

export function isQwenModelInstalled(id: QwenModelId): boolean {
  const dir = path.join(getQwenModelsRoot(), QWEN_MODELS[id].dirName);
  return validateQwenModelLayout(id, dir).ok;
}

/** Absolute paths of the 4-piece set (injected into worker model requests by the adapter; tokenizer is a directory). */
export function getQwenModelFiles(id: QwenModelId): {
  convFrontend: string;
  encoder: string;
  decoder: string;
  tokenizer: string;
} {
  const dir = getQwenModelDir(id);
  return {
    convFrontend: path.join(dir, 'conv_frontend.onnx'),
    encoder: path.join(dir, 'encoder.int8.onnx'),
    decoder: path.join(dir, 'decoder.int8.onnx'),
    tokenizer: path.join(dir, 'tokenizer'),
  };
}

/** Shared silero VAD: bundled with the app (extraResources/sherpa/vad/silero_vad.onnx) and shared with other local sherpa ASR engines. */
export function getQwenVadModelPath(): string {
  const { getExtraResourcesPath } =
    require('./utils') as typeof import('./utils');
  return resolveBundledVadPath(getExtraResourcesPath());
}

/** Whether shared VAD is ready: checks if the bundled file exists (always true in a normal installation). */
export function isQwenVadInstalled(): boolean {
  return fs.existsSync(getQwenVadModelPath());
}

/** All Qwen model IDs (static, pure function, no disk I/O). */
export function getQwenModelIds(): QwenModelId[] {
  return Object.keys(QWEN_MODELS) as QwenModelId[];
}

/** Installed Qwen model IDs (touches disk). */
export function getInstalledQwenModels(): QwenModelId[] {
  return getQwenModelIds().filter((id) => isQwenModelInstalled(id));
}

/**
 * Select the Qwen model to use (pure function):
 * - If requested is installed -> use it;
 * - Otherwise fall back to the first installed model;
 * - None installed -> null.
 */
export function resolveQwenSelection(
  requested: string | undefined,
  installed: QwenModelId[],
): { id: QwenModelId } | null {
  if (installed.length === 0) return null;
  const ids = getQwenModelIds();
  const normalized = (requested || '').toLowerCase();
  const chosen =
    ids.find((id) => id === normalized && installed.includes(id)) ??
    installed[0];
  return { id: chosen };
}

/** Qwen transcription ready = at least one Qwen model + shared silero VAD are both installed. */
export function isQwenReady(): boolean {
  return getInstalledQwenModels().length > 0 && isQwenVadInstalled();
}

export function deleteQwenModel(id: QwenModelId): void {
  const dir = path.join(getQwenModelsRoot(), QWEN_MODELS[id].dirName);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
