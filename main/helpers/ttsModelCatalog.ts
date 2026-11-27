import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { resolveModelRoot } from './storagePaths';
import { getGithubBase, getGithubProxyPrefix } from './config/downloadConfig';
import type { TtsModelRequest } from './sherpaOnnx/ttsRuntime';

/** TTS models root directory: dedicated override > unified storage directory > userData/models/tts */
export function getTtsModelsRoot(): string {
  const { store } = require('./store') as typeof import('./store');
  const root = resolveModelRoot(
    'tts',
    store.get('settings'),
    app.getPath('userData'),
  ).path;
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

/** TTS model ID (maps 1:1 to local subdirectory). v1 = kokoro multilingual + vits-zh Chinese supplement; v2 + zipvoice cloning. */
export type TtsModelId =
  | 'kokoro-multi-lang-v1_1'
  | 'vits-zh-aishell3'
  | 'zipvoice-distill-zh-en';

export const TTS_DEFAULT_MODEL_ID: TtsModelId = 'kokoro-multi-lang-v1_1';

/**
 * TTS model download sources: kokoro/vits have no ModelScope mirror and HF mirror returns 401 (verified on previous exploration branch),
 * so only ghproxy -> github two-tier fallback is configured (design decision 7).
 */
export type TtsModelSource = 'ghproxy' | 'github';

export const TTS_DEFAULT_SOURCE: TtsModelSource = 'ghproxy';

const TTS_SOURCE_ORDER: TtsModelSource[] = ['ghproxy', 'github'];

export function getTtsSourceOrder(selected: TtsModelSource): TtsModelSource[] {
  return [selected, ...TTS_SOURCE_ORDER.filter((s) => s !== selected)];
}

/** Voice entry: sid = sherpa internal speaker index; id = stable persistence identifier (cue.voiceId / config.voice). */
export interface TtsVoice {
  id: string;
  sid: number;
  /** Primary display name. */
  label: string;
  /** English display name. */
  labelEn: string;
  lang: 'zh' | 'en';
  gender?: 'f' | 'm';
}

/** Additional standalone artifact (single file outside the main archive, e.g. zipvoice's vocos vocoder at a separate release path). */
export interface TtsModelExtraFile {
  /** File name saved in the model directory (also the release asset name). */
  name: string;
  /** GitHub release path (owner/repo/releases/download/tag). */
  releasePath: string;
}

export interface TtsModelSpec {
  id: TtsModelId;
  dirName: string;
  /** Display name (model card). */
  displayName: string;
  /** Supported languages (for display). */
  languages: string[];
  /** Approximate installed size after extraction. */
  approxInstallBytes: number;
  /** GitHub release path (owner/repo/releases/download/tag). */
  releasePath: string;
  archiveName: string;
  /** Top-level directory name inside the archive (stripped via decompress strip:1, for reference). */
  archiveInnerDir: string;
  /** Standalone artifacts outside the main archive (downloaded alongside it and checked for installation). */
  extraFiles?: TtsModelExtraFile[];
  /** Key files required to consider the model installed (relative to dirName). */
  requiredFiles: string[];
  /** Output sample rate (for display/estimation). */
  sampleRate: number;
  defaultVoiceId: string;
  voices: TtsVoice[];
  /** Zero-shot cloning model: no built-in voices; voice pool = user cloned voices (My Voices). */
  cloneOnly?: boolean;
  /** Model directory -> worker model request (single source of layout truth, verified on previous exploration branch). */
  buildModelRequest: (dir: string, numThreads?: number) => TtsModelRequest;
}

/**
 * Voice layout of the kokoro v1.1 int8 multilingual model (103 voices, source: previous exploration branch +
 * sherpa-onnx release notes): sid 0–2 English Female (af_maple / af_sol US, bf_vale UK),
 * 3–57 Chinese Female, 58–102 Chinese Male.
 */
function kokoroVoices(): TtsVoice[] {
  const voices: TtsVoice[] = [
    {
      id: '0',
      sid: 0,
      label: 'English Female Maple (US)',
      labelEn: 'English Female Maple (US)',
      lang: 'en',
      gender: 'f',
    },
    {
      id: '1',
      sid: 1,
      label: 'English Female Sol (US)',
      labelEn: 'English Female Sol (US)',
      lang: 'en',
      gender: 'f',
    },
    {
      id: '2',
      sid: 2,
      label: 'English Female Vale (UK)',
      labelEn: 'English Female Vale (UK)',
      lang: 'en',
      gender: 'f',
    },
  ];
  for (let sid = 3; sid <= 57; sid++) {
    const n = String(sid - 2).padStart(2, '0');
    voices.push({
      id: String(sid),
      sid,
      label: `Chinese Female ${n}`,
      labelEn: `Chinese Female ${n}`,
      lang: 'zh',
      gender: 'f',
    });
  }
  for (let sid = 58; sid <= 102; sid++) {
    const n = String(sid - 57).padStart(2, '0');
    voices.push({
      id: String(sid),
      sid,
      label: `Chinese Male ${n}`,
      labelEn: `Chinese Male ${n}`,
      lang: 'zh',
      gender: 'm',
    });
  }
  return voices;
}

/** aishell3 174 speakers: no public gender/name table, displayed with unified numbering (sid matches speakers.txt line order). */
function aishell3Voices(): TtsVoice[] {
  const voices: TtsVoice[] = [];
  for (let sid = 0; sid < 174; sid++) {
    const n = String(sid + 1).padStart(3, '0');
    voices.push({
      id: String(sid),
      sid,
      label: `Chinese Speaker ${n}`,
      labelEn: `Chinese Speaker ${n}`,
      lang: 'zh',
    });
  }
  return voices;
}

const TTS_RELEASE_PATH = 'k2-fsa/sherpa-onnx/releases/download/tts-models';

export const TTS_MODELS: Record<TtsModelId, TtsModelSpec> = {
  'kokoro-multi-lang-v1_1': {
    id: 'kokoro-multi-lang-v1_1',
    dirName: 'kokoro-multi-lang-v1_1',
    displayName: 'Kokoro Multilingual v1.1',
    languages: ['zh', 'en'],
    approxInstallBytes: 217_000_000,
    releasePath: TTS_RELEASE_PATH,
    archiveName: 'kokoro-int8-multi-lang-v1_1.tar.bz2',
    archiveInnerDir: 'kokoro-int8-multi-lang-v1_1',
    requiredFiles: [
      'model.int8.onnx',
      'voices.bin',
      'tokens.txt',
      'lexicon-us-en.txt',
      'lexicon-zh.txt',
      'espeak-ng-data/phontab',
    ],
    sampleRate: 24000,
    defaultVoiceId: '10',
    voices: kokoroVoices(),
    buildModelRequest: (dir, numThreads = 2) => ({
      modelType: 'kokoro',
      model: path.join(dir, 'model.int8.onnx'),
      voices: path.join(dir, 'voices.bin'),
      tokens: path.join(dir, 'tokens.txt'),
      dataDir: path.join(dir, 'espeak-ng-data'),
      // Use lexicon-zh for Chinese and lexicon-us-en for English, falling back to espeak-ng on miss (verified configuration).
      lexicon: ['lexicon-us-en.txt', 'lexicon-zh.txt']
        .map((f) => path.join(dir, f))
        .join(','),
      ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
        .map((f) => path.join(dir, f))
        .join(','),
      numThreads,
    }),
  },
  'vits-zh-aishell3': {
    id: 'vits-zh-aishell3',
    dirName: 'vits-zh-aishell3',
    displayName: 'VITS Chinese AIShell3',
    languages: ['zh'],
    approxInstallBytes: 227_000_000,
    releasePath: TTS_RELEASE_PATH,
    archiveName: 'vits-icefall-zh-aishell3.tar.bz2',
    archiveInnerDir: 'vits-icefall-zh-aishell3',
    requiredFiles: ['model.onnx', 'tokens.txt', 'lexicon.txt'],
    sampleRate: 8000,
    defaultVoiceId: '0',
    voices: aishell3Voices(),
    buildModelRequest: (dir, numThreads = 2) => ({
      modelType: 'vits',
      model: path.join(dir, 'model.onnx'),
      tokens: path.join(dir, 'tokens.txt'),
      lexicon: path.join(dir, 'lexicon.txt'),
      ruleFsts: ['phone.fst', 'date.fst', 'number.fst']
        .map((f) => path.join(dir, f))
        .join(','),
      numThreads,
    }),
  },
  'zipvoice-distill-zh-en': {
    id: 'zipvoice-distill-zh-en',
    dirName: 'zipvoice-distill-zh-en',
    displayName: 'ZipVoice Voice Cloning',
    languages: ['zh', 'en'],
    // Extracted archive ~163MB + vocoder 54MB.
    approxInstallBytes: 217_000_000,
    releasePath: TTS_RELEASE_PATH,
    archiveName: 'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2',
    archiveInnerDir: 'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia',
    // Vocoder resides in a separate release path (vocoder-models) and is fetched during the download flow.
    extraFiles: [
      {
        name: 'vocos_24khz.onnx',
        releasePath: 'k2-fsa/sherpa-onnx/releases/download/vocoder-models',
      },
    ],
    requiredFiles: [
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'tokens.txt',
      'lexicon.txt',
      'espeak-ng-data/phontab',
      'vocos_24khz.onnx',
    ],
    sampleRate: 24000,
    defaultVoiceId: '',
    voices: [],
    cloneOnly: true,
    buildModelRequest: (dir, numThreads = 2) => ({
      modelType: 'zipvoice',
      encoder: path.join(dir, 'encoder.int8.onnx'),
      decoder: path.join(dir, 'decoder.int8.onnx'),
      vocoder: path.join(dir, 'vocos_24khz.onnx'),
      tokens: path.join(dir, 'tokens.txt'),
      dataDir: path.join(dir, 'espeak-ng-data'),
      lexicon: path.join(dir, 'lexicon.txt'),
      numThreads,
    }),
  },
};

/** Extra artifact download URL (ghproxy prefix / direct github, matching archive source semantics). */
export function getTtsExtraFileUrl(
  extra: TtsModelExtraFile,
  source: TtsModelSource,
): string {
  const github = `${getGithubBase()}/${extra.releasePath}/${extra.name}`;
  return source === 'ghproxy' ? `${getGithubProxyPrefix()}/${github}` : github;
}

/** Archive download URL (ghproxy prefix / direct github). */
export function getTtsArchiveUrl(
  spec: TtsModelSpec,
  source: TtsModelSource,
): string {
  const github = `${getGithubBase()}/${spec.releasePath}/${spec.archiveName}`;
  return source === 'ghproxy' ? `${getGithubProxyPrefix()}/${github}` : github;
}

export function getTtsModelDir(id: TtsModelId): string {
  const dir = path.join(getTtsModelsRoot(), TTS_MODELS[id].dirName);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isTtsModelInstalled(id: TtsModelId): boolean {
  const dir = path.join(getTtsModelsRoot(), TTS_MODELS[id].dirName);
  return TTS_MODELS[id].requiredFiles.every((f) =>
    fs.existsSync(path.join(dir, f)),
  );
}

/** All TTS model IDs (static, no disk access). */
export function getTtsModelIds(): TtsModelId[] {
  return Object.keys(TTS_MODELS) as TtsModelId[];
}

/** Installed TTS model IDs (checks disk). */
export function getInstalledTtsModels(): TtsModelId[] {
  return getTtsModelIds().filter((id) => isTtsModelInstalled(id));
}

/** Build worker model request for a model (model directory + layout -> TtsModelRequest). */
export function getTtsModelRequest(
  id: TtsModelId,
  numThreads?: number,
): TtsModelRequest {
  return TTS_MODELS[id].buildModelRequest(getTtsModelDir(id), numThreads);
}

/** voiceId -> sherpa sid (unknown voice falls back to model default). Pure lookup. */
export function resolveTtsVoiceSid(
  spec: TtsModelSpec,
  voiceId: string | undefined,
): number {
  const hit = spec.voices.find((v) => v.id === voiceId);
  if (hit) return hit.sid;
  const fallback = spec.voices.find((v) => v.id === spec.defaultVoiceId);
  return fallback?.sid ?? 0;
}

export function deleteTtsModel(id: TtsModelId): void {
  const dir = path.join(getTtsModelsRoot(), TTS_MODELS[id].dirName);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
