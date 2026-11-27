import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { getDownloadEndpoints } from './config/downloadConfig';
import { resolveBundledVadPath } from './modelImport';
import { resolveModelRoot } from './storagePaths';

/** FunASR models root: per-engine override > unified storage root > userData/models/funasr */
export function getFunasrModelsRoot(): string {
  const { store } = require('./store') as typeof import('./store');
  const root = resolveModelRoot(
    'funasr',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

/** FunASR sub-model ID (1-to-1 with local subdirectory). */
export type FunasrModelId = 'sensevoice-small' | 'paraformer-zh' | 'silero-vad';

/** Underlying ASR model type, determining whether the sidecar uses from_sense_voice or from_paraformer. */
export type FunasrModelType = 'sense_voice' | 'paraformer';

/**
 * Two download modes:
 * - repo: download a subset (keepFiles) from an HF (mirror) repo by file tree.
 * - files: download individual files by falling back through explicit candidate URLs (e.g. release assets like silero).
 */
export interface FunasrModelSpec {
  id: FunasrModelId;
  dirName: string;
  /** 'asr' appears in the model dropdown and handles transcription; 'vad' is a shared base component hidden from the dropdown. */
  kind: 'asr' | 'vad';
  /** Underlying loader type for the ASR model (required when kind === 'asr'). */
  modelType?: FunasrModelType;
  /** Required files that must exist to consider the model installed */
  requiredFiles: string[];
  /** HF (mirror) repo ID (repo mode) */
  repo?: string;
  /** Keep only these files to save bandwidth (repo mode; defaults to all non-dot files) */
  keepFiles?: string[];
  /**
   * File list to download in files mode (downloaded sequentially by name).
   * Candidate URLs are generated at runtime by getFunasrFileUrls() from configurable endpoints;
   * urls serves only as an optional static fallback (typically left empty).
   */
  files?: { name: string; urls?: string[] }[];
}

export const FUNASR_MODELS: Record<FunasrModelId, FunasrModelSpec> = {
  'sensevoice-small': {
    id: 'sensevoice-small',
    dirName: 'sensevoice-small',
    kind: 'asr',
    modelType: 'sense_voice',
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    keepFiles: ['model.int8.onnx', 'tokens.txt'],
    requiredFiles: ['model.int8.onnx', 'tokens.txt'],
  },
  'paraformer-zh': {
    id: 'paraformer-zh',
    dirName: 'paraformer-zh',
    kind: 'asr',
    modelType: 'paraformer',
    repo: 'csukuangfj/sherpa-onnx-paraformer-zh-2024-03-09',
    keepFiles: ['model.int8.onnx', 'tokens.txt'],
    requiredFiles: ['model.int8.onnx', 'tokens.txt'],
  },
  // [Deprecated / Bundled] VAD now ships with the app (extraResources/sherpa/vad/silero_vad.onnx);
  // runtime always uses getFunasrVadModelPath()/isFunasrVadInstalled() and no longer downloads it.
  // Retained only as legacy metadata for compatibility with older installations under the funasr root; not exposed in UI.
  'silero-vad': {
    id: 'silero-vad',
    dirName: 'silero-vad',
    kind: 'vad',
    requiredFiles: ['silero_vad.onnx'],
    // Candidate URLs are generated at runtime by getFunasrFileUrls() from configurable endpoints (mirrors/proxies can be overridden in Settings).
    files: [{ name: 'silero_vad.onnx' }],
  },
};

/**
 * Runtime candidate download URLs for a single file in files mode (tried in fallback order).
 * Mirror / proxy / GitHub base URLs come from configurable download endpoints and take effect immediately after Settings changes.
 */
export function getFunasrFileUrls(
  id: FunasrModelId,
  fileName: string,
): string[] {
  if (id === 'silero-vad' && fileName === 'silero_vad.onnx') {
    const ep = getDownloadEndpoints();
    const ghRelease = `${ep.githubBase}/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx`;
    return [
      `${ep.huggingFaceMirror}/csukuangfj/vad/resolve/main/silero_vad.onnx`,
      ghRelease,
      `${ep.githubProxyPrefix}/${ghRelease}`,
      `${ep.huggingFaceOfficial}/csukuangfj/vad/resolve/main/silero_vad.onnx`,
    ];
  }
  return [];
}

export function getFunasrModelDir(id: FunasrModelId): string {
  const dir = path.join(getFunasrModelsRoot(), FUNASR_MODELS[id].dirName);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isFunasrModelInstalled(id: FunasrModelId): boolean {
  const dir = path.join(getFunasrModelsRoot(), FUNASR_MODELS[id].dirName);
  return FUNASR_MODELS[id].requiredFiles.every((f) =>
    fs.existsSync(path.join(dir, f)),
  );
}

/**
 * Absolute path to the shared silero VAD: bundled with the app (extraResources/sherpa/vad/silero_vad.onnx),
 * no longer downloaded. Shared by all local sherpa ASR engines and decoupled from per-engine custom model roots.
 */
export function getFunasrVadModelPath(): string {
  const { getExtraResourcesPath } =
    require('./utils') as typeof import('./utils');
  return resolveBundledVadPath(getExtraResourcesPath());
}

/** Whether the shared VAD is ready: checks if the bundled file exists (always true for normal installations). */
export function isFunasrVadInstalled(): boolean {
  return fs.existsSync(getFunasrVadModelPath());
}

/** All ASR model IDs (static, pure function, no disk I/O). */
export function getFunasrAsrModelIds(): FunasrModelId[] {
  return (Object.keys(FUNASR_MODELS) as FunasrModelId[]).filter(
    (id) => FUNASR_MODELS[id].kind === 'asr',
  );
}

/** Installed ASR model IDs (reads disk). */
export function getInstalledFunasrAsrModels(): FunasrModelId[] {
  return getFunasrAsrModelIds().filter((id) => isFunasrModelInstalled(id));
}

/**
 * Select the ASR model to use (pure function):
 * - If requested matches an installed ASR model -> use it;
 * - Otherwise fall back to the first installed ASR model;
 * - If no ASR model is installed -> null.
 */
export function resolveFunasrAsrSelection(
  requested: string | undefined,
  installedAsr: FunasrModelId[],
): { id: FunasrModelId; modelType: FunasrModelType } | null {
  if (installedAsr.length === 0) return null;
  const asrIds = getFunasrAsrModelIds();
  const normalized = (requested || '').toLowerCase();
  const chosen =
    asrIds.find((id) => id === normalized && installedAsr.includes(id)) ??
    installedAsr[0];
  return {
    id: chosen,
    modelType: FUNASR_MODELS[chosen].modelType ?? 'sense_voice',
  };
}

/** FunASR transcription ready = bundled VAD + at least one ASR model installed. */
export function isFunasrReady(): boolean {
  return isFunasrVadInstalled() && getInstalledFunasrAsrModels().length > 0;
}

export function deleteFunasrModel(id: FunasrModelId): void {
  const dir = path.join(getFunasrModelsRoot(), FUNASR_MODELS[id].dirName);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
