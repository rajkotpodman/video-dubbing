/// <reference path="./test-globals.d.ts" />
/**
 * Engine pure logic unit tests (no Electron / no model dependencies).
 *
 * Covers Phase 4 extracted/relocated shared logic (highest regression risk):
 *  - transcribeShared: time formatting / language normalization / numeric fallbacks / VAD settings / flash attention backend decision
 *  - modelMap: ggml -> CT2 explicit mapping (including large-v3-turbo and quantization suffixes)
 *  - protocolSupport: protocol range check (install/enable gate)
 *
 * Run: npm run test:engines
 * Note: actual "whisper.cpp / faster-whisper end-to-end transcription" requires model + runtime,
 *       and is verified via manual smoke tests (see docs/README / design doc §8), not covered by this script.
 */
import {
  getNumericSetting,
  getWhisperLanguage,
  secondsToSrtTime,
  getVadSettings,
  shouldUseFlashAttn,
} from '../main/helpers/engines/transcribeShared';
import type { WhisperBackend } from '../types/addon';
import {
  buildFasterWhisperAdvancedParams,
  FASTER_WHISPER_ADVANCED_PARAM_SPECS,
  isValidFasterWhisperAdvancedParamValue,
  supportsFasterWhisperAdvancedParams,
} from '../types/transcriptionParams';
import { toFasterWhisperModel } from '../main/helpers/engines/modelMap';
import {
  isProtocolSupported,
  isRemoteProtocolInstallable,
  SUPPORTED_PROTOCOL_MAX,
} from '../main/helpers/pythonRuntime/protocolSupport';
import {
  getParkedSlotName,
  planPreviousRuntimeDisposal,
  canFastSwitchVariant,
} from '../main/helpers/pythonRuntime/parking';
import {
  normalizeStagingLayout,
  verifyRuntimeCompatibility,
  buildImportedManifest,
  detectBinaryArch,
  extractEmbeddedPythonVersion,
  readEngineManifestFromDir,
} from '../main/helpers/pythonRuntime/runtimeImporter';
import * as tar from 'tar';
import {
  getSourceFallbackOrder,
  DEFAULT_SOURCE_ORDER,
} from '../main/helpers/downloadSourceOrder';
import { resolveProxyEnv } from '../main/helpers/network/proxyEnv';
import { resolveReleaseBaseUrl } from '../main/helpers/download/sources';
import { compareDateVersion } from '../main/helpers/download/versionCompare';
import { MirrorDownloader } from '../main/helpers/download/mirrorDownloader';
import {
  canHaveEmbeddedSubtitle,
  parseSubtitleStreams,
  shouldInvalidateEmbeddedSubtitleResult,
  shouldUseEmbeddedSubtitles,
  srtHasCues,
} from '../main/helpers/embeddedSubtitleParser';
import { decideCloseIntent } from '../main/helpers/windowCloseDecision';
import {
  stderrTail,
  toFriendlyFfmpegError,
} from '../main/helpers/ffmpegErrorUtils';
import fs from 'fs';
import http from 'http';
import os from 'os';
import nodePath from 'path';
import {
  getFunasrAsrModelIds,
  resolveFunasrAsrSelection,
  FUNASR_MODELS,
} from '../main/helpers/funasrModelCatalog';
import {
  QWEN_MODELS,
  getQwenArchiveUrl,
  getQwenModelIds,
  getQwenSourceOrder,
  getQwenSupportedSources,
  getQwenRequiredFileExpectations,
  getQwenModelScopeFileUrl,
  getQwenModelScopeTreeUrl,
  resolveQwenSelection,
} from '../main/helpers/qwenModelCatalog';
import { FIRERED_MODELS } from '../main/helpers/fireRedModelCatalog';
import {
  PARAKEET_MODELS,
  getParakeetArchiveUrl,
  getParakeetSourceOrder,
} from '../main/helpers/parakeetModelCatalog';
import {
  PARAKEET_MODEL_IDS,
  resolveParakeetSelection,
  isParakeetLanguageMismatch,
} from '../types/parakeet';
import { canStartParakeetTask } from '../renderer/lib/parakeetTask';
import {
  CT2_REQUIRED_FILES,
  CT2_REQUIRED_CONFIG_ARRAYS,
  inspectCt2SnapshotRoot,
  validateModelLayout,
  validateModelLayoutWithSizes,
  validateCt2ModelSnapshot,
  resolveOverridePath,
  resolveBundledVadPath,
  SHERPA_VAD_SUBPATH,
} from '../main/helpers/modelImport';
import {
  assertFileSize,
  prepareDownloadTarget,
  validateDownloadResponse,
} from '../main/helpers/download/resumeIntegrity';
import { commitStagedDirectory } from '../main/helpers/download/atomicDirectoryInstall';
import { DownloadSessionTracker } from '../main/helpers/download/downloadSession';
import {
  downloadFileSingle,
  SINGLE_DOWNLOAD_CANCELLED,
} from '../main/helpers/download/singleFileDownloader';
import { fetchJson } from '../main/helpers/download/fetchJson';
import {
  buildVadConfig,
  buildRecognizerConfig,
  buildQwenRecognizerConfig,
  buildFireRedRecognizerConfig,
  buildParakeetRecognizerConfig,
  buildParakeetCtcRecognizerConfig,
  segmentTiming,
  progressPercent,
} from '../main/helpers/sherpaOnnx/sherpaConfig';
import {
  buildQwenParams,
  clampQwenMaxSpeech,
  estimateQwenTokens,
  findQwenOverBudgetSegments,
  QWEN_DEFAULT_MAX_SPEECH_S,
  QWEN_HARD_MAX_SPEECH_S,
} from '../main/helpers/engines/qwenParams';
import { sanitizeQwenAsrText } from '../main/helpers/engines/qwenText';
import {
  buildFireRedParams,
  clampFireRedMaxSpeech,
  FIRERED_HARD_MAX_SPEECH_S,
  FIRERED_DEFAULT_MAX_SPEECH_S,
} from '../main/helpers/engines/fireRedParams';
import { buildParakeetParams } from '../main/helpers/engines/parakeetParams';
import {
  getSelectableModelsForEngine,
  getInstalledModelsForEngine,
  getEngineModelGroups,
  hasModelsForEngine,
  hasAnyModelAnyEngine,
  hasUnavailableParakeetModel,
  pickDefaultEngineModel,
} from '../renderer/lib/engineModels';
import {
  formatFunasrDownloadFailureToast,
  isFunasrDownloadCancelled,
} from '../renderer/lib/funasrDownloadError';
import {
  tokensToTriples,
  wordsToTriples,
  groupTokenCues,
  getSubtitleCueOptions,
  getMergeShortCueOptions,
  resplitSubtitleCues,
  composeWordCues,
  mergeShortCues,
  enforceMinDisplayDuration,
  clampTriplesToSpeechSegments,
  clampCuesToDominantSegments,
  dropCuesInDeepSilence,
  vadSegmentsToSpeech,
  type TokenTriple,
} from '../main/helpers/subtitleSegmentation';
import {
  resolveEffectiveSettings,
  inferSubtitleOutcome,
  inferDisplayOutcome,
  getSubtitleOutcome,
  isSherpaEngineId,
  outcomeSupportsContextKnobs,
} from '../main/helpers/engines/outcomePresets';
import {
  parseAsrModels,
  isAsrProviderConfigured,
  ASR_PROVIDER_TYPES,
  getAsrPresetsForType,
  buildInstanceFromPreset,
  getAsrProviderType,
  resolveAudioLimits,
  buildCloudViews,
  cloudViewId,
  cloudPresetViewId,
  cloudCustomViewId,
  cloudViewTypeId,
  resolveLegacyCloudView,
  nextInstanceName,
  matchAsrPreset,
  ASR_OPENAI_COMPATIBLE,
  ASR_ELEVENLABS,
  ASR_VOLCENGINE,
  ASR_TENCENT,
  ASR_ALIYUN,
  ASR_XFYUN,
  ASR_GLADIA,
} from '../types/asrProvider';
import {
  isEngineViewId,
  LOCAL_ENGINE_VIEWS,
} from '../renderer/lib/engineViews';
import { computeChunkBoundaries } from '../main/helpers/cloudAudioChunking';
import {
  planEvenChunkTargets,
  silenceThresholdDb,
  pickSilenceCut,
  boundariesFromCuts,
  offsetNativeTokens,
  offsetVadSegments,
  offsetSegmentCues,
  chunkedProgressPercent,
  BUILTIN_CHUNK_ACTIVATE_SECONDS,
} from '../main/helpers/builtinAudioChunking';
import { windowFrameDb } from '../main/helpers/wavWindowEnergy';
import {
  needsSpaceBefore,
  realignPunctuation,
  wordsToNativeTokens,
  wordCuesFromResult,
  segmentCuesFromSegments,
  singleCueFromText,
  offsetWords,
} from '../main/helpers/engines/cloudAsrShared';
import {
  normalizeBaseURL,
  normalizeLanguage,
  mapWords,
  isVerboseUnsupportedError,
} from '../main/service/asr/openaiCompatUtils';
import {
  normalizeElevenLabsBaseURL,
  buildSpeechToTextURL,
  mapElevenLabsWords,
  isRetriableStatus,
} from '../main/service/asr/elevenlabsUtils';
import {
  normalizeDeepgramBaseURL,
  buildListenURL,
  mapDeepgramWords,
  extractDeepgramResult,
} from '../main/service/asr/deepgramUtils';
import {
  normalizeVolcBaseURL,
  buildVolcHeaders,
  buildVolcRequestBody,
  buildSilentWavBase64,
  classifyVolcStatus,
  extractVolcResult,
} from '../main/service/asr/volcengineUtils';
import {
  TENCENT_ASR_HOST,
  TENCENT_FLASH_PATH,
  buildTencentParams,
  buildTencentQuery,
  resolveTencentEngineType,
  signTencentRequest,
  voiceFormatFromPath,
  extractTencentResult,
  classifyTencentCode,
} from '../main/service/asr/tencentUtils';
import {
  ALIYUN_NLS_GATEWAY_HOST,
  ALIYUN_FLASH_PATH,
  ALIYUN_META_HOST,
  percentEncodeRfc3986,
  buildCreateTokenQuery,
  signCreateToken,
  isTokenExpired,
  buildFlashQuery,
  extractAliyunResult,
  classifyAliyunStatus,
} from '../main/service/asr/aliyunUtils';
import {
  XFYUN_API_HOST,
  XFYUN_UPLOAD_PATH,
  XFYUN_GET_RESULT_PATH,
  normalizeXfyunTier,
  resolveXfyunLanguageSupport,
  buildXfyunDateTime,
  buildXfyunRandom,
  javaUrlEncode,
  buildXfyunQuery,
  signXfyunRequest,
  xfyunFileNameFromPath,
  classifyXfyunCode,
  isXfyunOrderGone,
  mapXfyunFailType,
  extractXfyunResult,
} from '../main/service/asr/xfyunUtils';
import {
  GLADIA_DEFAULT_BASE,
  GLADIA_UPLOAD_PATH,
  GLADIA_PRERECORDED_PATH,
  normalizeGladiaBaseURL,
  normalizeGladiaModel,
  resolveGladiaLanguage,
  buildGladiaInitBody,
  classifyGladiaStatus,
  isGladiaJobGone,
  extractGladiaResult,
} from '../main/service/asr/gladiaUtils';
import {
  parseNvidiaSmiGpuList,
  resolveSelectedCudaGpu,
  sanitizeSelectedCudaDevice,
  selectableNvidiaGpus,
} from '../types/gpuDevice';
import {
  applyCudaDeviceSelection,
  resolveStartupCudaDeviceSelection,
} from '../main/helpers/cudaDeviceSelection';
import { isPinnedTaskConfigSnapshot } from '../types/taskSnapshot';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

// --- CUDA multi-GPU selection ---
const parsedCudaGpus = parseNvidiaSmiGpuList(
  [
    '0, GPU-aaaa-1111, NVIDIA GeForce RTX 4090',
    '1, GPU-bbbb-2222, NVIDIA RTX 6000, Ada Generation',
    'invalid row',
  ].join('\n'),
);
eq(
  parsedCudaGpus,
  [
    {
      name: 'NVIDIA GeForce RTX 4090',
      vendor: 'nvidia',
      index: 0,
      uuid: 'GPU-aaaa-1111',
    },
    {
      name: 'NVIDIA RTX 6000, Ada Generation',
      vendor: 'nvidia',
      index: 1,
      uuid: 'GPU-bbbb-2222',
    },
  ],
  'cuda device: parse stable index/uuid/name list',
);
eq(
  sanitizeSelectedCudaDevice(' GPU-aaaa-1111 '),
  'GPU-aaaa-1111',
  'cuda device: sanitize valid UUID',
);
eq(
  sanitizeSelectedCudaDevice('0; remove-item'),
  '',
  'cuda device: reject non-UUID value',
);
eq(
  selectableNvidiaGpus([
    ...parsedCudaGpus,
    { name: 'Intel Arc', vendor: 'intel' },
    { name: 'NVIDIA without UUID', vendor: 'nvidia' },
  ]).length,
  2,
  'cuda device: expose only addressable NVIDIA GPUs',
);
eq(
  resolveSelectedCudaGpu(parsedCudaGpus, 'GPU-BBBB-2222')?.index,
  1,
  'cuda device: resolve UUID case-insensitively',
);
eq(
  resolveStartupCudaDeviceSelection('GPU-aaaa-1111', {
    status: 'success',
    gpus: [],
  }),
  { selectedDevice: '', clearPersistedSelection: true },
  'cuda device: successful zero-card enumeration clears stale selection',
);
eq(
  resolveStartupCudaDeviceSelection('GPU-aaaa-1111', {
    status: 'failed',
    gpus: [],
  }),
  {
    selectedDevice: 'GPU-aaaa-1111',
    clearPersistedSelection: false,
  },
  'cuda device: failed enumeration preserves selection',
);
{
  const inheritedEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CUDA_VISIBLE_DEVICES: '2',
  };
  eq(
    applyCudaDeviceSelection('GPU-aaaa-1111', inheritedEnv),
    'GPU-aaaa-1111',
    'cuda device: apply selected UUID',
  );
  eq(
    inheritedEnv.CUDA_VISIBLE_DEVICES,
    'GPU-aaaa-1111',
    'cuda device: selected UUID reaches child environment',
  );
  applyCudaDeviceSelection('', inheritedEnv);
  eq(
    inheritedEnv.CUDA_VISIBLE_DEVICES,
    '2',
    'cuda device: auto restores inherited visibility',
  );
}
{
  const cleanEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  applyCudaDeviceSelection('GPU-bbbb-2222', cleanEnv);
  applyCudaDeviceSelection('', cleanEnv);
  eq(
    cleanEnv.CUDA_VISIBLE_DEVICES,
    undefined,
    'cuda device: auto removes SmartSub-only visibility',
  );
}
{
  const inheritedEmptyEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CUDA_VISIBLE_DEVICES: '',
  };
  applyCudaDeviceSelection('GPU-aaaa-1111', inheritedEmptyEnv);
  const relaunchedEnv = { ...inheritedEmptyEnv };
  applyCudaDeviceSelection('', relaunchedEnv);
  eq(
    relaunchedEnv.CUDA_VISIBLE_DEVICES,
    '',
    'cuda device: auto restores inherited empty visibility across relaunch',
  );
}

// --- task config snapshot pinning ---
eq(
  isPinnedTaskConfigSnapshot({ speakerDiarization: true }),
  true,
  'task snapshot: enabled diarization pins an otherwise plain subtitle task',
);
eq(
  isPinnedTaskConfigSnapshot({
    speakerDiarization: true,
    speakerDiarizationCount: 4,
  }),
  true,
  'task snapshot: known speaker count remains part of a pinned snapshot',
);
eq(
  isPinnedTaskConfigSnapshot({ speakerDiarization: false }),
  false,
  'task snapshot: disabled diarization keeps a plain task editable',
);
eq(
  isPinnedTaskConfigSnapshot({ dub: { engine: 'local' } }),
  true,
  'task snapshot: existing dubbing pinning remains supported',
);
eq(
  isPinnedTaskConfigSnapshot({ useEmbeddedSubtitles: false }),
  true,
  'task snapshot: forcing ASR pins the task-level source choice',
);
eq(
  isPinnedTaskConfigSnapshot({ useEmbeddedSubtitles: true }),
  false,
  'task snapshot: default embedded-subtitle preference stays editable',
);

// --- secondsToSrtTime ---
eq(secondsToSrtTime(0), '00:00:00.000', 'srt: zero');
eq(secondsToSrtTime(1.5), '00:00:01.500', 'srt: 1.5s');
eq(secondsToSrtTime(3661.234), '01:01:01.234', 'srt: 1h1m1.234s');
eq(secondsToSrtTime(-5), '00:00:00.000', 'srt: negative clamps to 0');

// --- getWhisperLanguage ---
eq(getWhisperLanguage(undefined), 'auto', 'lang: undefined -> auto');
eq(getWhisperLanguage('auto'), 'auto', 'lang: auto');
eq(getWhisperLanguage('zh'), 'zh', 'lang: zh');
eq(getWhisperLanguage('zh-CN'), 'zh', 'lang: zh-CN -> zh');
eq(getWhisperLanguage('zh-TW'), 'zh', 'lang: zh-TW -> zh');
eq(getWhisperLanguage('EN'), 'en', 'lang: EN -> en');
eq(getWhisperLanguage('yue'), 'yue', 'lang: yue stays yue');

// --- getNumericSetting ---
eq(getNumericSetting(5, 1), 5, 'num: valid number');
eq(getNumericSetting(0, 1), 0, 'num: zero is valid');
eq(getNumericSetting(undefined, 1), 1, 'num: undefined -> default');
eq(getNumericSetting(NaN, 1), 1, 'num: NaN -> default');
eq(getNumericSetting('x', 1), 1, 'num: string -> default');

// --- getVadSettings ---
eq(
  getVadSettings({}),
  {
    useVAD: true,
    vadThreshold: 0.5,
    vadMinSpeechDuration: 250,
    vadMinSilenceDuration: 100,
    vadMaxSpeechDuration: 0,
    vadSpeechPad: 200,
    vadSamplesOverlap: 0.1,
  },
  'vad: defaults',
);
eq(getVadSettings({ useVAD: false }).useVAD, false, 'vad: useVAD false');
eq(
  getVadSettings({ vadThreshold: 0.8 }).vadThreshold,
  0.8,
  'vad: custom threshold passthrough',
);

// --- shouldUseFlashAttn ---
// Record<WhisperBackend, boolean>: adding a new backend causes a compile error, forcing an explicit on/off FA decision.
const expectedFlashAttn: Record<WhisperBackend, boolean> = {
  metal: true,
  coreml: true,
  cuda: true,
  cpu: false,
  vulkan: false,
  custom: false,
};
for (const [backend, expected] of Object.entries(expectedFlashAttn)) {
  eq(
    shouldUseFlashAttn(backend as WhisperBackend),
    expected,
    `flash attn: ${backend} -> ${expected}`,
  );
}

// --- faster-whisper advanced transcription params ---
eq(
  buildFasterWhisperAdvancedParams({}),
  {},
  'faster advanced: unset preserves engine defaults',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 6,
    fasterWhisperBestOf: 4,
    fasterWhisperTemperature: 0.4,
    fasterWhisperCompressionRatioThreshold: 2.8,
    fasterWhisperLogProbThreshold: -0.8,
    fasterWhisperNoSpeechThreshold: 0.7,
  }),
  {
    beam_size: 6,
    best_of: 4,
    temperature: 0.4,
    compression_ratio_threshold: 2.8,
    log_prob_threshold: -0.8,
    no_speech_threshold: 0.7,
  },
  'faster advanced: valid task values map to sidecar keys',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 1,
    fasterWhisperBestOf: 20,
    fasterWhisperTemperature: 0,
    fasterWhisperCompressionRatioThreshold: 10,
    fasterWhisperLogProbThreshold: -5,
    fasterWhisperNoSpeechThreshold: 1,
  }),
  {
    beam_size: 1,
    best_of: 20,
    temperature: 0,
    compression_ratio_threshold: 10,
    log_prob_threshold: -5,
    no_speech_threshold: 1,
  },
  'faster advanced: inclusive range boundaries are accepted',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 0,
    fasterWhisperBestOf: 21,
    fasterWhisperTemperature: 1.1,
    fasterWhisperCompressionRatioThreshold: -0.1,
    fasterWhisperLogProbThreshold: 0.1,
    fasterWhisperNoSpeechThreshold: NaN,
  }),
  {},
  'faster advanced: non-finite and out-of-range values are ignored',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperBeamSize: 1.5,
    fasterWhisperBestOf: 2.2,
    fasterWhisperTemperature: 0.5,
  }),
  { temperature: 0.5 },
  'faster advanced: fractional integer parameters are rejected',
);
eq(
  buildFasterWhisperAdvancedParams({
    fasterWhisperTemperature: '0.4',
    fasterWhisperCompressionRatioThreshold: null,
  }),
  {},
  'faster advanced: non-number values are ignored',
);
eq(
  FASTER_WHISPER_ADVANCED_PARAM_SPECS.map((spec) => spec.engineDefault),
  [5, 5, [0, 0.2, 0.4, 0.6, 0.8, 1], 2.4, -1, 0.6],
  'faster advanced: documented defaults match faster-whisper',
);
eq(
  isValidFasterWhisperAdvancedParamValue(
    5,
    FASTER_WHISPER_ADVANCED_PARAM_SPECS[0],
  ),
  true,
  'faster advanced: integer validator accepts whole numbers',
);
eq(
  isValidFasterWhisperAdvancedParamValue(
    5.5,
    FASTER_WHISPER_ADVANCED_PARAM_SPECS[0],
  ),
  false,
  'faster advanced: integer validator rejects fractions',
);
eq(
  supportsFasterWhisperAdvancedParams('fasterWhisper'),
  true,
  'faster advanced: faster-whisper capability enabled',
);
eq(
  [
    'builtin',
    'localCli',
    'funasr',
    'qwen',
    'fireRedAsr',
    'parakeet',
    'cloud',
    undefined,
  ].some(supportsFasterWhisperAdvancedParams),
  false,
  'faster advanced: unsupported engines do not expose controls',
);

// --- toFasterWhisperModel ---
eq(toFasterWhisperModel('large-v3-turbo'), 'large-v3-turbo', 'model: turbo');
eq(
  toFasterWhisperModel('large-v3-turbo-q5_0'),
  'large-v3-turbo',
  'model: turbo + quant suffix stripped',
);
eq(toFasterWhisperModel('base'), 'base', 'model: base');
eq(toFasterWhisperModel(undefined), 'base', 'model: undefined -> base');
eq(toFasterWhisperModel('LARGE-V3'), 'large-v3', 'model: uppercase normalized');
eq(toFasterWhisperModel('tiny.en'), 'tiny.en', 'model: tiny.en');
// Unmapped values fall back to the original value (with suffix stripped); fallback calls console.warn, muted temporarily here to keep output clean
{
  const orig = console.warn;
  console.warn = () => {};
  eq(
    toFasterWhisperModel('unknown-model'),
    'unknown-model',
    'model: unknown falls back to itself',
  );
  console.warn = orig;
}

// --- protocolSupport ---
eq(SUPPORTED_PROTOCOL_MAX, 1, 'proto: SUPPORTED_PROTOCOL_MAX is 1');
eq(isProtocolSupported(1), true, 'proto: 1 supported');
eq(isProtocolSupported(0), false, 'proto: 0 unsupported');
eq(isProtocolSupported(2), false, 'proto: 2 above max unsupported');
eq(isProtocolSupported(undefined), false, 'proto: undefined unsupported');
eq(
  isRemoteProtocolInstallable(null),
  true,
  'proto: null remote installable (old release)',
);
eq(
  isRemoteProtocolInstallable({
    engineVersion: '0.1.0',
    protocolVersion: 1,
    builtAt: '',
    engines: ['faster_whisper'],
    runtime: { artifacts: {} },
  }),
  true,
  'proto: remote v1 installable',
);
eq(
  isRemoteProtocolInstallable({
    engineVersion: '9.9.9',
    protocolVersion: 99,
    builtAt: '',
    engines: ['faster_whisper'],
    runtime: { artifacts: {} },
  }),
  false,
  'proto: remote v99 blocked',
);

// --- pythonRuntime/parking: variant preservation and download-free switching decisions ---
eq(
  getParkedSlotName('faster-whisper', 'cpu'),
  'faster-whisper-cpu',
  'parking: cpu slot name',
);
eq(
  getParkedSlotName('faster-whisper', 'cuda'),
  'faster-whisper-cuda',
  'parking: cuda slot name',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cpu',
    installedVariant: 'cuda',
    previousIntact: true,
  }),
  'park',
  'parking: variant switch parks previous runtime',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cuda',
    installedVariant: 'cuda',
    previousIntact: true,
  }),
  'discard',
  'parking: same-variant upgrade discards backup',
);
eq(
  planPreviousRuntimeDisposal({
    previousVariant: 'cpu',
    installedVariant: 'cuda',
    previousIntact: false,
  }),
  'discard',
  'parking: broken previous runtime discarded even on switch',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cpu',
    installedVariant: 'cuda',
    parkedTargetIntact: true,
  }),
  true,
  'parking: parked target + different installed variant fast-switches',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cuda',
    installedVariant: 'cuda',
    parkedTargetIntact: true,
  }),
  false,
  'parking: same-variant request is repair/upgrade, no fast-switch',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cpu',
    installedVariant: 'cuda',
    parkedTargetIntact: false,
  }),
  false,
  'parking: missing/broken parked copy falls back to download',
);
eq(
  canFastSwitchVariant({
    targetVariant: 'cuda',
    installedVariant: null,
    parkedTargetIntact: true,
  }),
  true,
  'parking: broken current + intact parked target still fast-switches',
);

eq(
  getSourceFallbackOrder('gitcode').join(','),
  'gitcode,ghproxy,github',
  'order: gitcode selected keeps canonical order',
);
eq(
  getSourceFallbackOrder('github').join(','),
  'github,gitcode,ghproxy',
  'order: github first then canonical remainder',
);
eq(
  getSourceFallbackOrder('ghproxy').join(','),
  'ghproxy,gitcode,github',
  'order: ghproxy first then canonical remainder',
);
eq(
  getSourceFallbackOrder('github').length,
  DEFAULT_SOURCE_ORDER.length,
  'order: no duplicates, full coverage',
);

// --- resolveProxyEnv ---
eq(
  resolveProxyEnv({ proxyMode: 'none' }),
  { httpProxy: '', noProxy: '' },
  'proxy: none -> empty',
);
eq(
  resolveProxyEnv({}),
  { httpProxy: '', noProxy: '' },
  'proxy: undefined mode -> empty',
);
eq(
  resolveProxyEnv({
    proxyMode: 'custom',
    proxyUrl: '  http://127.0.0.1:7890  ',
  }),
  { httpProxy: 'http://127.0.0.1:7890', noProxy: 'localhost,127.0.0.1' },
  'proxy: custom trims url + default no_proxy',
);
eq(
  resolveProxyEnv({ proxyMode: 'custom', proxyUrl: '' }),
  { httpProxy: '', noProxy: '' },
  'proxy: custom without url -> empty (no proxy)',
);
eq(
  resolveProxyEnv({
    proxyMode: 'custom',
    proxyUrl: 'http://h:1',
    proxyNoProxy: 'localhost,example.com',
  }),
  { httpProxy: 'http://h:1', noProxy: 'localhost,example.com' },
  'proxy: custom passes through no_proxy',
);

// --- resolveReleaseBaseUrl (addon slugs: gitcode repo differs!) ---
const ADDON = { github: 'buxuku/whisper.cpp', gitcode: 'buxuku1/whisper.node' };
eq(
  resolveReleaseBaseUrl('github', ADDON, 'latest'),
  'https://github.com/buxuku/whisper.cpp/releases/download/latest',
  'url: addon github',
);
eq(
  resolveReleaseBaseUrl('ghproxy', ADDON, 'latest'),
  'https://gh-proxy.com/https://github.com/buxuku/whisper.cpp/releases/download/latest',
  'url: addon ghproxy',
);
eq(
  resolveReleaseBaseUrl('gitcode', ADDON, 'latest'),
  'https://gitcode.com/buxuku1/whisper.node/releases/download/latest',
  'url: addon gitcode (different repo slug)',
);
// --- resolveReleaseBaseUrl (py slugs) ---
const PY = {
  github: 'buxuku/smartsub-py-engine',
  gitcode: 'buxuku1/smartsub-py-engine',
};
eq(
  resolveReleaseBaseUrl('github', PY, 'latest'),
  'https://github.com/buxuku/smartsub-py-engine/releases/download/latest',
  'url: py github',
);
eq(
  resolveReleaseBaseUrl('ghproxy', PY, 'latest'),
  'https://gh-proxy.com/https://github.com/buxuku/smartsub-py-engine/releases/download/latest',
  'url: py ghproxy',
);
eq(
  resolveReleaseBaseUrl('gitcode', PY, 'latest'),
  'https://gitcode.com/buxuku1/smartsub-py-engine/releases/download/latest',
  'url: py gitcode',
);

// --- compareDateVersion (normalizes '-' and '.') ---
eq(compareDateVersion('2026.06.10', '2026-06-10'), 0, 'ver: dot vs dash equal');
eq(compareDateVersion('2026.06.11', '2026.06.10'), 1, 'ver: newer day');
eq(compareDateVersion('2026.06.10', '2026.06.11'), -1, 'ver: older day');
eq(compareDateVersion('2027.01.01', '2026.12.31'), 1, 'ver: cross year');
eq(compareDateVersion('2026.06.10', '2026.06.10'), 0, 'ver: equal');

// --- MirrorDownloader.updateProgress percent math ---
{
  const md = new MirrorDownloader(() => {});
  md.resetForDownload();
  md.updateProgress({ total: 200, downloaded: 50 });
  eq(md.getProgress().progress, 25, 'mirror: 50/200 -> 25%');
  md.updateProgress({ downloaded: 200 });
  eq(md.getProgress().progress, 100, 'mirror: 200/200 -> 100%');
  eq(md.getProgress().status, 'idle', 'mirror: status unchanged by bytes');
}

// --- embedded subtitle: parseSubtitleStreams ---
const MKV_MIXED = [
  "Input #0, matroska,webm, from 'movie.mkv':",
  '  Duration: 01:23:45.00, start: 0.000000, bitrate: 4500 kb/s',
  '    Stream #0:0(eng): Video: h264 (High), yuv420p, 1920x1080, 23.98 fps',
  '    Stream #0:1(eng): Audio: aac, 48000 Hz, stereo, fltp',
  '    Stream #0:2(eng): Subtitle: hdmv_pgs_subtitle (default)',
  '    Stream #0:3(chi): Subtitle: subrip',
  '    Stream #0:4(jpn): Subtitle: ass (forced)',
].join('\n');
eq(
  parseSubtitleStreams(MKV_MIXED),
  [
    {
      subIndex: 0,
      codec: 'hdmv_pgs_subtitle',
      language: 'eng',
      isText: false,
      isDefault: true,
      isForced: false,
    },
    {
      subIndex: 1,
      codec: 'subrip',
      language: 'chi',
      isText: true,
      isDefault: false,
      isForced: false,
    },
    {
      subIndex: 2,
      codec: 'ass',
      language: 'jpn',
      isText: true,
      isDefault: false,
      isForced: true,
    },
  ],
  'embed: mkv mixed image+text tracks',
);

const MP4_MOVTEXT = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':",
  '    Stream #0:0(und): Video: h264, yuv420p, 1280x720',
  '    Stream #0:1(und): Audio: aac, 44100 Hz, stereo',
  '    Stream #0:2(und): Subtitle: mov_text (default)',
].join('\n');
eq(
  parseSubtitleStreams(MP4_MOVTEXT),
  [
    {
      subIndex: 0,
      codec: 'mov_text',
      isText: true,
      isDefault: true,
      isForced: false,
    },
  ],
  'embed: mp4 mov_text, und language omitted',
);

eq(
  parseSubtitleStreams(
    '    Stream #0:2[0x21](eng): Subtitle: subrip (default)',
  ),
  [
    {
      subIndex: 0,
      codec: 'subrip',
      language: 'eng',
      isText: true,
      isDefault: true,
      isForced: false,
    },
  ],
  'embed: stream with hex id',
);

const AUDIO_ONLY = [
  "Input #0, mp3, from 'a.mp3':",
  '    Stream #0:0: Audio: mp3, 16000 Hz, mono, fltp, 64 kb/s',
].join('\n');
eq(
  parseSubtitleStreams(AUDIO_ONLY),
  [],
  'embed: audio only -> no subtitle streams',
);

// --- embedded subtitle: canHaveEmbeddedSubtitle ---
eq(canHaveEmbeddedSubtitle('.mkv'), true, 'embed: .mkv allowed');
eq(canHaveEmbeddedSubtitle('mkv'), true, 'embed: mkv allowed (no dot)');
eq(canHaveEmbeddedSubtitle('.MP4'), true, 'embed: .MP4 case-insensitive');
eq(canHaveEmbeddedSubtitle('.mp3'), false, 'embed: .mp3 audio skipped');
eq(canHaveEmbeddedSubtitle('.avi'), false, 'embed: .avi skipped');
eq(canHaveEmbeddedSubtitle(''), false, 'embed: empty ext skipped');

// --- embedded subtitle: task-level preference (issue #419) ---
eq(
  shouldUseEmbeddedSubtitles(undefined),
  true,
  'embed: legacy task without preference keeps extraction enabled',
);
eq(
  shouldUseEmbeddedSubtitles({ useEmbeddedSubtitles: true }),
  true,
  'embed: explicit preference enables extraction',
);
eq(
  shouldUseEmbeddedSubtitles({ useEmbeddedSubtitles: false }),
  false,
  'embed: disabled preference forces ASR',
);
eq(
  shouldInvalidateEmbeddedSubtitleResult(true, {
    useEmbeddedSubtitles: false,
  }),
  true,
  'embed: force ASR invalidates a prior embedded-subtitle result on retry',
);
eq(
  shouldInvalidateEmbeddedSubtitleResult(false, {
    useEmbeddedSubtitles: false,
  }),
  false,
  'embed: force ASR still allows reuse of an existing ASR result',
);

// --- embedded subtitle: srtHasCues ---
eq(
  srtHasCues('1\n00:00:01,000 --> 00:00:03,000\nHello\n'),
  true,
  'embed: srt with cue',
);
eq(srtHasCues(''), false, 'embed: empty srt no cue');
eq(srtHasCues('   \n  \n'), false, 'embed: whitespace srt no cue');

// --- ffmpegErrorUtils: stderr tailing + common failure mappings (issue #370) ---
eq(stderrTail(undefined), '', 'ffmpegErr: undefined stderr -> empty');
eq(
  stderrTail('a\n\n  \nb\nc\n', 2),
  'b\nc',
  'ffmpegErr: tail skips blank lines and keeps last N',
);
{
  // ffmpeg 6+ missing audio stream: fatal line has [out#0/wav] prefix, fluent-ffmpeg message has empty tail
  const noStreamStderr = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'videoplayback.mp4':",
    '  Stream #0:0(und): Video: h264 (High)',
    "Output #0, wav, to 'out.wav':",
    '[out#0/wav @ 0x155e09970] Output file does not contain any stream',
  ].join('\n');
  const mapped = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    noStreamStderr,
  );
  eq(
    /does not contain an audio track/.test(mapped.message),
    true,
    'ffmpegErr: no-audio-stream -> friendly message',
  );

  const corruptStderr = [
    '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x7f8] moov atom not found',
    'videoplayback.mp4: Invalid data found when processing input',
  ].join('\n');
  const mappedCorrupt = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    corruptStderr,
  );
  eq(
    /corrupted or incompletely downloaded/.test(mappedCorrupt.message),
    true,
    'ffmpegErr: moov missing -> corrupt-file message',
  );

  // Unmatched pattern: append the last stderr line to an empty-tail message so the UI does not just show "code 1: "
  const otherErr = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: '),
    'something\nPermission denied',
  );
  eq(
    otherErr.message,
    'ffmpeg exited with code 1: Permission denied',
    'ffmpegErr: unmatched -> append last stderr line',
  );

  // Message already has a reason (legacy ffmpeg / extractError working normally): do not append redundantly
  const intactErr = toFriendlyFfmpegError(
    new Error('ffmpeg exited with code 1: some reason'),
    'other line',
  );
  eq(
    intactErr.message,
    'ffmpeg exited with code 1: some reason',
    'ffmpegErr: message with reason kept as-is',
  );
}

// --- decideCloseIntent (Close window behavior matrix) ---
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'smart', busy: true }),
  'background',
  'close: mac smart busy -> background',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'smart', busy: false }),
  'quit',
  'close: mac smart idle -> quit',
);
eq(
  decideCloseIntent({
    platform: 'darwin',
    closeAction: 'background',
    busy: false,
  }),
  'background',
  'close: mac background idle -> background',
);
eq(
  decideCloseIntent({
    platform: 'darwin',
    closeAction: 'background',
    busy: true,
  }),
  'background',
  'close: mac background busy -> background',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'quit', busy: false }),
  'quit',
  'close: mac quit idle -> quit',
);
eq(
  decideCloseIntent({ platform: 'darwin', closeAction: 'quit', busy: true }),
  'confirm-quit',
  'close: mac quit busy -> confirm-quit',
);
eq(
  decideCloseIntent({ platform: 'win32', closeAction: 'smart', busy: true }),
  'confirm-quit',
  'close: win busy -> confirm-quit',
);
eq(
  decideCloseIntent({ platform: 'win32', closeAction: 'smart', busy: false }),
  'quit',
  'close: win idle -> quit',
);
eq(
  decideCloseIntent({
    platform: 'linux',
    closeAction: 'background',
    busy: true,
  }),
  'confirm-quit',
  'close: linux ignores background, busy -> confirm-quit',
);
eq(
  decideCloseIntent({
    platform: 'linux',
    closeAction: 'background',
    busy: false,
  }),
  'quit',
  'close: linux ignores background, idle -> quit',
);

// --- funasr catalog: ASR model ids (VAD excluded) ---
eq(
  getFunasrAsrModelIds().sort().join(','),
  'paraformer-zh,sensevoice-small',
  'funasr: asr ids exclude vad',
);

// --- funasr catalog: resolveFunasrAsrSelection ---
eq(
  resolveFunasrAsrSelection('paraformer-zh', [
    'sensevoice-small',
    'paraformer-zh',
  ]),
  { id: 'paraformer-zh', modelType: 'paraformer' },
  'funasr: requested paraformer resolves',
);
eq(
  resolveFunasrAsrSelection('sensevoice-small', ['sensevoice-small']),
  { id: 'sensevoice-small', modelType: 'sense_voice' },
  'funasr: requested sensevoice resolves',
);
eq(
  resolveFunasrAsrSelection('paraformer-zh', ['sensevoice-small']),
  { id: 'sensevoice-small', modelType: 'sense_voice' },
  'funasr: not-installed request falls back to first installed asr',
);
eq(
  resolveFunasrAsrSelection(undefined, ['paraformer-zh']),
  { id: 'paraformer-zh', modelType: 'paraformer' },
  'funasr: no request uses first installed asr',
);
eq(
  resolveFunasrAsrSelection('sensevoice-small', []),
  null,
  'funasr: no installed asr -> null',
);

// --- engineModels: funasr awareness ---
const funasrReady = {
  transcriptionEngine: 'funasr' as const,
  funasrVadInstalled: true,
  funasrAsrModelsInstalled: ['sensevoice-small', 'paraformer-zh'],
};
eq(
  getSelectableModelsForEngine(funasrReady),
  ['sensevoice-small', 'paraformer-zh'],
  'engineModels: funasr selectable = installed asr',
);
eq(
  getInstalledModelsForEngine(funasrReady),
  ['sensevoice-small', 'paraformer-zh'],
  'engineModels: funasr installed = installed asr',
);
eq(
  hasModelsForEngine(funasrReady),
  true,
  'engineModels: funasr ready w/ vad+asr',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'funasr',
    funasrVadInstalled: false,
    funasrAsrModelsInstalled: ['sensevoice-small'],
  }),
  false,
  'engineModels: funasr not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'funasr',
    funasrVadInstalled: true,
    funasrAsrModelsInstalled: [],
  }),
  false,
  'engineModels: funasr not ready without asr',
);
eq(
  getSelectableModelsForEngine({ transcriptionEngine: 'funasr' }),
  [],
  'engineModels: funasr selectable empty when undefined',
);

// --- engineModels: qwen awareness ---
const qwenReady = {
  transcriptionEngine: 'qwen' as const,
  qwenEngineInstalled: true,
  qwenVadInstalled: true,
  qwenModelsInstalled: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
};
eq(
  getSelectableModelsForEngine(qwenReady),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'engineModels: qwen selectable includes both installed model sizes',
);
eq(
  getInstalledModelsForEngine(qwenReady),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'engineModels: qwen installed includes both installed model sizes',
);
eq(
  hasModelsForEngine(qwenReady),
  true,
  'engineModels: qwen ready w/ vad+model',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'qwen',
    qwenVadInstalled: false,
    qwenModelsInstalled: ['qwen3-asr-0.6b'],
  }),
  false,
  'engineModels: qwen not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'qwen',
    qwenVadInstalled: true,
    qwenModelsInstalled: [],
  }),
  false,
  'engineModels: qwen not ready without model',
);

// --- sherpaConfig: VAD/recognizer mapping + period of time/Progress ---
const SHERPA_P = {
  language: 'auto',
  use_itn: true,
  provider: 'cpu',
  num_threads: 2,
  vad_threshold: 0.5,
  vad_min_silence_duration_ms: 100,
  vad_min_speech_duration_ms: 250,
  vad_max_speech_duration_s: 0,
};
eq(
  buildVadConfig('/m/silero_vad.onnx', SHERPA_P).sileroVad,
  {
    model: '/m/silero_vad.onnx',
    threshold: 0.5,
    minSpeechDuration: 0.25,
    minSilenceDuration: 0.1,
    windowSize: 512,
    maxSpeechDuration: 100000,
  },
  'sherpa: vad config maps ms->s and 0->unlimited',
);
eq(
  buildRecognizerConfig(
    'sense_voice',
    '/m/model.int8.onnx',
    '/m/tokens.txt',
    SHERPA_P,
  ).modelConfig.senseVoice,
  { model: '/m/model.int8.onnx', language: '', useInverseTextNormalization: 1 },
  'sherpa: sensevoice config (auto->"", itn on)',
);
eq(
  buildRecognizerConfig(
    'paraformer',
    '/m/model.int8.onnx',
    '/m/tokens.txt',
    SHERPA_P,
  ).modelConfig.paraformer,
  { model: '/m/model.int8.onnx' },
  'sherpa: paraformer config',
);
eq(
  buildRecognizerConfig('paraformer', '/m/a.onnx', '/m/t.txt', SHERPA_P)
    .modelConfig.senseVoice,
  undefined,
  'sherpa: paraformer has no senseVoice block',
);
eq(
  segmentTiming(16000, 8000),
  { start: 1, end: 1.5 },
  'sherpa: segment timing sec',
);
eq(progressPercent(50, 200), 25, 'sherpa: progress 25%');
eq(progressPercent(5, 0), 100, 'sherpa: progress total 0 -> 100');

// --- sherpa: qwen3_asr recognizer config mapping ---
const QWEN_RP = {
  num_threads: 2,
  provider: 'cpu',
  max_total_len: 512,
  max_new_tokens: 128,
  temperature: 1e-6,
  top_p: 0.8,
  seed: 42,
  vad_threshold: 0.5,
  vad_min_silence_duration_ms: 100,
  vad_min_speech_duration_ms: 250,
  vad_max_speech_duration_s: 0,
};
eq(
  buildQwenRecognizerConfig(
    {
      convFrontend: '/m/conv.onnx',
      encoder: '/m/enc.onnx',
      decoder: '/m/dec.onnx',
      tokenizer: '/m/tokenizer',
    },
    QWEN_RP,
  ).modelConfig.qwen3Asr,
  {
    convFrontend: '/m/conv.onnx',
    encoder: '/m/enc.onnx',
    decoder: '/m/dec.onnx',
    tokenizer: '/m/tokenizer',
    maxTotalLen: 512,
    maxNewTokens: 128,
    temperature: 1e-6,
    topP: 0.8,
    seed: 42,
  },
  'sherpa: qwen3_asr maps four files + all decode params (memset-safe)',
);
eq(
  buildQwenRecognizerConfig(
    { convFrontend: '', encoder: '', decoder: '', tokenizer: '' },
    QWEN_RP,
  ).modelConfig.tokens,
  '',
  'sherpa: qwen3_asr uses empty tokens (tokenizer dir instead)',
);
// VAD config is shared between funasr and qwen (architecturally compatible)
eq(
  buildVadConfig('/m/silero_vad.onnx', QWEN_RP).sileroVad.windowSize,
  512,
  'sherpa: qwen reuses shared VAD config builder',
);

// --- qwenParams: Default alignment sherpa upstream ---
eq(
  buildQwenParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    max_total_len: 512,
    max_new_tokens: 128,
    temperature: 1e-6,
    top_p: 0.8,
    seed: 42,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    // No longer uses "0 = unlimited": Qwen's token budget cannot fit long segments (design D2/D3).
    vad_max_speech_duration_s: QWEN_DEFAULT_MAX_SPEECH_S,
  },
  'qwen: default params match sherpa upstream defaults (max speech capped)',
);
eq(
  buildQwenParams({ qwenProvider: 'cuda', qwenNumThreads: 4 }).provider,
  'cuda',
  'qwen: cuda provider passthrough',
);
eq(
  buildQwenParams({ qwenProvider: 'metal' as never }).provider,
  'cpu',
  'qwen: unknown provider falls back to cpu',
);
eq(
  buildQwenParams({ qwenMaxNewTokens: 256, qwenTemperature: 0.2 })
    .max_new_tokens,
  256,
  'qwen: custom max_new_tokens passthrough',
);

// --- qwenParams: segment-length safety gate (design D2/D3) ---
// Default 15s, hard cap 20s; 0 / unset / invalid -> default, never pass "unlimited" to VAD.
eq(QWEN_DEFAULT_MAX_SPEECH_S, 15, 'qwen: default max speech is 15s');
eq(QWEN_HARD_MAX_SPEECH_S, 20, 'qwen: hard max speech is 20s');
for (const [raw, label] of [
  [0, '0 (unlimited convention)'],
  [undefined, 'undefined'],
  [null, 'null'],
  [Number.NaN, 'NaN'],
  [Number.POSITIVE_INFINITY, 'Infinity'],
  [-5, 'negative'],
  ['abc', 'non-numeric string'],
] as Array<[unknown, string]>) {
  eq(
    clampQwenMaxSpeech(raw),
    QWEN_DEFAULT_MAX_SPEECH_S,
    `qwen: max speech ${label} -> 15s default (never unlimited)`,
  );
}
eq(clampQwenMaxSpeech(12), 12, 'qwen: in-range max speech passes through');
eq(
  clampQwenMaxSpeech(20),
  20,
  'qwen: max speech exactly at the 20s hard cap passes through',
);
eq(clampQwenMaxSpeech(0.5), 0.5, 'qwen: fractional max speech passes through');
eq(
  clampQwenMaxSpeech(25),
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: max speech above the cap clamps to 20s',
);
eq(
  clampQwenMaxSpeech(60),
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: slider maximum (60s) clamps to 20s',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 0 }).vad_max_speech_duration_s,
  QWEN_DEFAULT_MAX_SPEECH_S,
  'qwen: buildQwenParams overrides 0=unlimited convention (auto 15s)',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 12 }).vad_max_speech_duration_s,
  12,
  'qwen: buildQwenParams keeps a valid manual max speech',
);
eq(
  buildQwenParams({ vadMaxSpeechDuration: 60 }).vad_max_speech_duration_s,
  QWEN_HARD_MAX_SPEECH_S,
  'qwen: buildQwenParams clamps an oversized max speech to 20s',
);

// --- qwenParams: decoding budget estimate (sherpa-onnx v1.13.2: ~15 prompt tokens + 13/sec audio + generation reserve) ---
eq(
  estimateQwenTokens(28, 128),
  507,
  'qwen: a 28s segment needs 507 tokens (fits the default 512)',
);
eq(
  estimateQwenTokens(30, 128),
  533,
  'qwen: a 30s segment needs 533 tokens (over the default 512)',
);
eq(
  estimateQwenTokens(28.3, 128),
  511,
  'qwen: 28.3s still fits the default 512 budget',
);
eq(
  estimateQwenTokens(28.4, 128),
  513,
  'qwen: 28.4s no longer fits the default 512 budget',
);
eq(
  estimateQwenTokens(45, 256),
  856,
  'qwen: token estimate follows the configured max_new_tokens',
);

// --- qwenParams: over budget VAD segment search ---
const QWEN_DEFAULT_BUDGET = { max_total_len: 512, max_new_tokens: 128 };
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, undefined),
  null,
  'qwen budget: no VAD info -> nothing to report',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, []),
  null,
  'qwen budget: empty VAD list -> nothing to report',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 0, end: 12.5 },
    { start: 13, end: 41 },
  ]),
  null,
  'qwen budget: segments up to 28s fit (boundary included)',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [{ start: 0, end: 30 }]),
  {
    count: 1,
    total: 1,
    longest: { start: 0, end: 30, tokens: 533 },
    fitSeconds: 28.3,
  },
  'qwen budget: a single 30s segment is reported with its token need',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 0, end: 10 },
    { start: 10, end: 55 },
    { start: 60, end: 92 },
    { start: 100, end: 110 },
  ]),
  {
    count: 2,
    total: 4,
    longest: { start: 10, end: 55, tokens: 728 },
    fitSeconds: 28.3,
  },
  'qwen budget: mixed segments report count, total and the longest one',
);
eq(
  findQwenOverBudgetSegments({ max_total_len: 1024, max_new_tokens: 256 }, [
    { start: 0, end: 45 },
  ]),
  null,
  'qwen budget: a raised budget (1024/256) fits a 45s segment',
);
eq(
  findQwenOverBudgetSegments({ max_total_len: 1024, max_new_tokens: 256 }, [
    { start: 0, end: 60 },
  ])?.fitSeconds,
  57.9,
  'qwen budget: fitSeconds follows the configured budget',
);
eq(
  findQwenOverBudgetSegments(QWEN_DEFAULT_BUDGET, [
    { start: 5, end: 5 },
    { start: Number.NaN, end: 3 },
    { start: 9, end: 2 },
  ]),
  null,
  'qwen budget: empty, NaN and reversed segments are ignored',
);

// --- qwenText: protocol cleanup without guessing which words are speech ---
const qwenTextCases: Array<[string | null | undefined, string]> = [
  [null, ''],
  [undefined, ''],
  ['', ''],
  [' \n\u200B\uFEFF ', ''],
  ['language English<asr_text>Now', 'Now'],
  ['language Chinese<asr_text>So', 'So'],
  ['language None<asr_text>', ''],
  ['language None<asr_text>Now', 'Now'],
  ['language Cantonese<asr_text>It\'s not about you\u3002', 'It\'s not about you\u3002'],
  ['language Arabic<asr_text>مرحبا', 'مرحبا'],
  ['language Macedonian<asr_text>Здраво', 'Здраво'],
  ['LANGUAGE: english < ASR_TEXT > Now', 'Now'],
  ['language\nChinese\n<asr_text>hello', 'hello'],
  ['Language Chinese<asr_text>normal distribution', 'normal distribution'],
  ['Language\uff1a English<asr_text>Hello', 'Hello'],
  ['Language Cantonese<asr_text>hello', 'hello'],
  ['<asr_text>Pure label prefix', 'Pure label prefix'],
  ['<asr_text></asr_text>', ''],
  ['language Chinese<asr_text>\u4f60\u597d<asr_text>\u4e16\u754c', '\u4f60\u597d\u4e16\u754c'],
  ['<asr_text>It\'s not about you\u3002<asr_text>me', 'It\'s not about you\u3002me'],
  ['language Chinese<asr_text>hello</asr_text>', 'hello'],
  ['hello < ASR_TEXT > world< / ASR_TEXT >', 'hello  world'],
  ['language Chinese<asr_text>language English<asr_text>Hello', 'Hello'],
  ['<asr_text>language English<asr_text>Hello', 'Hello'],
  ['language English<asr_text>language Chinese', 'language Chinese'],
  ['language English<asr_text>language Chinese</asr_text>', 'language Chinese'],
  ['language Chinese<asr_text>Language Chinese</asr_text>', 'Language Chinese'],
  [
    'language English<asr_text>language Chinese< / ASR_TEXT >',
    'language Chinese',
  ],
  ['language Chinese</asr_text>', 'language Chinese'],
  ['language Chinese<asr_text>Language Chinese', 'Language Chinese'],
  ['language English<asr_text>language learning', 'language learning'],
  ['\u200Blanguage English<asr_text>Now\uFEFF', 'Now'],
  [' \uFEFF\u200B Now\u200B \n', 'Now'],
  ['hello\u200Bworld', 'hello\u200Bworld'],
  ['**language Chinese<asr_text>Just kidding **', 'Just kidding'],
  ['*language English<asr_text>Hello*', 'Hello'],
  ['**language English<asr_text>Hello', 'Hello'],
  ['language English<asr_text>Hello**', 'Hello**'],
  ['**language English<asr_text>Hello*', 'Hello*'],
  ['**language English<asr_text>Hello***', 'Hello***'],
  ['language English<asr_text>**important**', '**important**'],
  ['**important**', '**important**'],
  ['language Chinese', ''],
  ['language chinese.', ''],
  ['language Chinese\u3002', ''],
  ['language Chinese:', ''],
  ['language:English', ''],
  ['language French', ''],
  ['language None', ''],
  ['Language Chinese', ''],
  ['Language\uff1aCantonese\u3002', ''],
  ['**language Chinese**', ''],
  ['*language English.*', ''],
  ['"language Chinese"', ''],
  ["'language Chinese'", ''],
  ['“Language Chinese”', ''],
  ['‘language English’', ''],
  ['"language Chinese', '"language Chinese'],
  ['**language Chinese*', '**language Chinese*'],
  ['language Klingon', 'language Klingon'],
  ['language auto', 'language auto'],
  ['language Chinese-English', 'language Chinese-English'],
  ['language Chinese speakers', 'language Chinese speakers'],
  ['languages', 'languages'],
  ['languageChinese', 'languageChinese'],
  ['language model', 'language model'],
  ['language learning', 'language learning'],
  ['language is very important', 'language is very important'],
  ['Linguistics', 'Linguistics'],
  ['language expression ability', 'language expression ability'],
  ['Language Chinese is called Hanyu', 'Language Chinese is called Hanyu'],
  ['language Klingon<asr_text>Qapla', 'language KlingonQapla'],
  ['Text language Chinese<asr_text>hello', 'Text language Chinesehello'],
  ['<b>Text</b>', '<b>Text</b>'],
  ['Now', 'Now'],
  ['Stop', 'Stop'],
  ['Welcome', 'Welcome'],
  ['computer', 'computer'],
  ['English', 'English'],
  ['None', 'None'],
  ['hello world', 'hello world'],
];
for (const [input, expected] of qwenTextCases) {
  eq(
    sanitizeQwenAsrText(input),
    expected,
    `qwen text: ${JSON.stringify(input)}`,
  );
}

// --- engineModels: fireRedAsr awareness ---
const fireRedReady = {
  transcriptionEngine: 'fireRedAsr' as const,
  fireRedEngineInstalled: true,
  fireRedVadInstalled: true,
  fireRedModelsInstalled: ['fire-red-asr-large-zh-en'],
};
eq(
  getSelectableModelsForEngine(fireRedReady),
  ['fire-red-asr-large-zh-en'],
  'engineModels: fireRed selectable = installed fireRed models',
);
eq(
  getInstalledModelsForEngine(fireRedReady),
  ['fire-red-asr-large-zh-en'],
  'engineModels: fireRed installed = installed fireRed models',
);
eq(
  hasModelsForEngine(fireRedReady),
  true,
  'engineModels: fireRed ready w/ vad+model',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'fireRedAsr',
    fireRedVadInstalled: false,
    fireRedModelsInstalled: ['fire-red-asr-large-zh-en'],
  }),
  false,
  'engineModels: fireRed not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'fireRedAsr',
    fireRedVadInstalled: true,
    fireRedModelsInstalled: [],
  }),
  false,
  'engineModels: fireRed not ready without model',
);

// --- sherpa: fire_red_asr recognizer config mapping ---
const FIRERED_RP = { num_threads: 2, provider: 'cpu' };
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
    '/m/tokens.txt',
    FIRERED_RP,
  ).modelConfig.fireRedAsr,
  { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
  'sherpa: fire_red_asr maps encoder+decoder',
);
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/enc.int8.onnx', decoder: '/m/dec.int8.onnx' },
    '/m/tokens.txt',
    FIRERED_RP,
  ).modelConfig.tokens,
  '/m/tokens.txt',
  'sherpa: fire_red_asr uses top-level tokens (unlike qwen tokenizer dir)',
);
eq(
  buildFireRedRecognizerConfig(
    { encoder: '/m/e.onnx', decoder: '/m/d.onnx' },
    '/m/t.txt',
    FIRERED_RP,
  ).modelConfig.qwen3Asr,
  undefined,
  'sherpa: fire_red_asr has no qwen3Asr block',
);

// --- engineModels/catalog: NVIDIA Parakeet awareness ---
const parakeetReady = {
  transcriptionEngine: 'parakeet' as const,
  parakeetEngineInstalled: true,
  parakeetVadInstalled: true,
  parakeetModelsInstalled: ['parakeet-tdt-0.6b-v3'],
};
eq(
  getSelectableModelsForEngine(parakeetReady),
  ['parakeet-tdt-0.6b-v3'],
  'engineModels: parakeet selectable = installed models',
);
eq(
  getInstalledModelsForEngine(parakeetReady),
  ['parakeet-tdt-0.6b-v3'],
  'engineModels: parakeet installed = installed models',
);
eq(
  hasModelsForEngine(parakeetReady),
  true,
  'engineModels: parakeet ready w/ vad+model',
);
eq(
  getEngineModelGroups(parakeetReady),
  [
    {
      engine: 'parakeet',
      models: ['parakeet-tdt-0.6b-v3'],
    },
  ],
  'engineModels: parakeet appears in task model groups',
);
eq(
  hasAnyModelAnyEngine(parakeetReady),
  true,
  'engineModels: parakeet satisfies cross-engine readiness',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'parakeet',
    parakeetVadInstalled: false,
    parakeetModelsInstalled: ['parakeet-tdt-0.6b-v3'],
  }),
  false,
  'engineModels: parakeet not ready without vad',
);
eq(
  hasModelsForEngine({
    transcriptionEngine: 'parakeet',
    parakeetVadInstalled: true,
    parakeetModelsInstalled: [],
  }),
  false,
  'engineModels: parakeet not ready without model',
);
eq(
  PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].requiredFiles,
  ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'],
  'parakeet: catalog validates the complete int8 transducer layout',
);
eq(
  {
    upstreamModel: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].upstreamModel,
    license: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].license,
    languageCount: PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].languageCount,
    supportsPunctuation:
      PARAKEET_MODELS['parakeet-tdt-0.6b-v3'].supportsPunctuation,
  },
  {
    upstreamModel: 'nvidia/parakeet-tdt-0.6b-v3',
    license: 'CC-BY-4.0',
    languageCount: 25,
    supportsPunctuation: true,
  },
  'parakeet: catalog exposes upstream capability and license metadata',
);

const PARAKEET_RP = { num_threads: 4, provider: 'cpu' };
const PARAKEET_V2 = 'parakeet-tdt-0.6b-v2';
const PARAKEET_V3 = 'parakeet-tdt-0.6b-v3';
const PARAKEET_JA = 'parakeet-tdt_ctc-0.6b-ja';
eq(
  PARAKEET_MODELS[PARAKEET_JA].requiredFiles,
  ['model.int8.onnx', 'tokens.txt'],
  'parakeet: CTC import requires single model and tokens',
);
eq(
  PARAKEET_MODELS[PARAKEET_V2].requiredFiles,
  PARAKEET_MODELS[PARAKEET_V3].requiredFiles,
  'parakeet: v2 reuses TDT layout',
);
for (const id of PARAKEET_MODEL_IDS) {
  const spec = PARAKEET_MODELS[id];
  eq(
    spec.languageCount,
    spec.languages.length,
    `parakeet: ${id} language metadata`,
  );
  eq(
    getParakeetArchiveUrl(spec, 'github'),
    `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${spec.archiveInnerDir}.tar.bz2`,
    `parakeet: ${id} archive`,
  );
  eq(
    resolveParakeetSelection(id, [...PARAKEET_MODEL_IDS]),
    { id },
    `parakeet: explicit ${id} preserved`,
  );
}
eq(
  getParakeetSourceOrder('github'),
  ['github', 'ghproxy'],
  'parakeet: requested source takes precedence',
);
eq(
  resolveParakeetSelection(PARAKEET_JA, [PARAKEET_V2, PARAKEET_V3]),
  null,
  'parakeet: missing Japanese model cannot fall back to English',
);
eq(
  resolveParakeetSelection('unknown', [...PARAKEET_MODEL_IDS]),
  null,
  'parakeet: unknown model rejected',
);
eq(
  resolveParakeetSelection(undefined, [PARAKEET_V2, PARAKEET_JA]),
  null,
  'parakeet: no implicit language model choice',
);
eq(
  resolveParakeetSelection(undefined, [...PARAKEET_MODEL_IDS]),
  { id: PARAKEET_V3 },
  'parakeet: legacy default remains v3',
);
eq(
  resolveParakeetSelection(PARAKEET_V2.toUpperCase(), [PARAKEET_V2]),
  { id: PARAKEET_V2 },
  'parakeet: normalize model id',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V2, 'ja'),
  true,
  'parakeet: English model warns for Japanese',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'en'),
  true,
  'parakeet: Japanese model warns for English',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'ja-JP'),
  false,
  'parakeet: Japanese locale supported',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V2, 'en_US'),
  false,
  'parakeet: English locale supported',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V3, 'de-DE'),
  false,
  'parakeet: European languages retained',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_V3, 'zh'),
  true,
  'parakeet: v3 does not support Chinese',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, 'auto'),
  false,
  'parakeet: auto has no mismatch warning',
);
eq(
  isParakeetLanguageMismatch(PARAKEET_JA, undefined),
  false,
  'parakeet: absent language has no warning',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
    model: PARAKEET_JA,
  }),
  true,
  'parakeet: selected missing model blocks',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
    model: PARAKEET_V3,
  }),
  false,
  'parakeet: installed selection ready',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'builtin',
    model: 'missing',
  }),
  false,
  'parakeet: guard does not change other engines',
);
eq(
  hasUnavailableParakeetModel(parakeetReady, {
    transcriptionEngine: 'parakeet',
  }),
  false,
  'parakeet: absent selection may use installed v3',
);
eq(
  hasUnavailableParakeetModel(
    { parakeetVadInstalled: true, parakeetModelsInstalled: [PARAKEET_JA] },
    { transcriptionEngine: 'parakeet' },
  ),
  true,
  'parakeet: absent selection cannot choose Japanese implicitly',
);
eq(
  pickDefaultEngineModel(getEngineModelGroups(parakeetReady), {
    engine: 'parakeet',
    model: PARAKEET_JA,
  }),
  { engine: 'parakeet', model: PARAKEET_JA },
  'parakeet: frontend preserves deleted selection',
);
eq(
  pickDefaultEngineModel([
    { engine: 'parakeet', models: [PARAKEET_V2, PARAKEET_JA] },
  ]),
  { engine: 'parakeet', model: '' },
  'parakeet: frontend requires explicit choice without v3',
);
eq(
  buildParakeetCtcRecognizerConfig(
    '/ja/model.int8.onnx',
    '/ja/tokens.txt',
    PARAKEET_RP,
  ),
  {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      nemoCtc: { model: '/ja/model.int8.onnx' },
      tokens: '/ja/tokens.txt',
      numThreads: 4,
      provider: 'cpu',
      debug: 0,
    },
  },
  'parakeet: CTC binding config',
);
const parakeetRecognizerConfig = buildParakeetRecognizerConfig(
  {
    encoder: '/m/encoder.int8.onnx',
    decoder: '/m/decoder.int8.onnx',
    joiner: '/m/joiner.int8.onnx',
  },
  '/m/tokens.txt',
  PARAKEET_RP,
);
eq(
  parakeetRecognizerConfig.modelConfig.transducer,
  {
    encoder: '/m/encoder.int8.onnx',
    decoder: '/m/decoder.int8.onnx',
    joiner: '/m/joiner.int8.onnx',
  },
  'sherpa: parakeet maps encoder+decoder+joiner',
);
eq(
  parakeetRecognizerConfig.modelConfig.tokens,
  '/m/tokens.txt',
  'sherpa: parakeet uses top-level tokens',
);
eq(
  parakeetRecognizerConfig.modelConfig.modelType,
  'nemo_transducer',
  'sherpa: parakeet explicitly selects nemo_transducer',
);
eq(
  buildParakeetParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: 0,
  },
  'parakeet: default params reuse shared VAD defaults',
);
eq(
  buildParakeetParams({
    parakeetProvider: 'cuda',
    parakeetNumThreads: 8,
  }),
  {
    provider: 'cuda',
    num_threads: 8,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: 0,
  },
  'parakeet: provider and threads passthrough',
);

// --- fireRedParams: defaults + segment-length safety gate (design D8) ---
eq(
  buildFireRedParams({}),
  {
    provider: 'cpu',
    num_threads: 2,
    vad_threshold: 0.5,
    vad_min_silence_duration_ms: 100,
    vad_min_speech_duration_ms: 250,
    vad_max_speech_duration_s: FIRERED_DEFAULT_MAX_SPEECH_S,
  },
  'fireRed: default params (max speech clamped to 30s, not 0/unlimited)',
);
eq(
  buildFireRedParams({ fireRedProvider: 'cuda', fireRedNumThreads: 4 })
    .provider,
  'cuda',
  'fireRed: cuda provider passthrough',
);
eq(
  buildFireRedParams({ fireRedProvider: 'metal' as never }).provider,
  'cpu',
  'fireRed: unknown provider falls back to cpu',
);
// Segment-length safety gate: 0 / unset / over limit -> 60s hard cap or 30s default; valid values pass through.
eq(
  clampFireRedMaxSpeech(0),
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: 0 (unlimited) clamps to 60s hard cap',
);
eq(
  clampFireRedMaxSpeech(120),
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: >60 clamps to 60s hard cap',
);
eq(clampFireRedMaxSpeech(45), 45, 'fireRed: in-range value passes through');
eq(
  clampFireRedMaxSpeech(undefined),
  FIRERED_DEFAULT_MAX_SPEECH_S,
  'fireRed: undefined -> 30s default',
);
eq(
  buildFireRedParams({ vadMaxSpeechDuration: 0 }).vad_max_speech_duration_s,
  FIRERED_HARD_MAX_SPEECH_S,
  'fireRed: buildFireRedParams overrides 0=unlimited convention (clamps to 60)',
);

// --- modelImport: validateModelLayout (including nested relative paths) ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'modelimport-'));
  fs.writeFileSync(nodePath.join(tmp, 'encoder.int8.onnx'), 'x');
  fs.writeFileSync(nodePath.join(tmp, 'decoder.int8.onnx'), 'x');
  fs.writeFileSync(nodePath.join(tmp, 'tokens.txt'), 'x');
  eq(
    validateModelLayout(tmp, [
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'tokens.txt',
    ]).ok,
    true,
    'import: complete fireRed layout -> ok',
  );
  eq(
    validateModelLayout(tmp, ['tokenizer/vocab.json']).missing,
    ['tokenizer/vocab.json'],
    'import: missing nested file -> reported in missing',
  );
  fs.mkdirSync(nodePath.join(tmp, 'tokenizer'), { recursive: true });
  fs.writeFileSync(nodePath.join(tmp, 'tokenizer', 'vocab.json'), 'x');
  eq(
    validateModelLayout(tmp, ['tokenizer/vocab.json']).ok,
    true,
    'import: present nested file -> ok',
  );
  fs.writeFileSync(nodePath.join(tmp, 'empty.onnx'), '');
  fs.mkdirSync(nodePath.join(tmp, 'directory.onnx'));
  eq(
    validateModelLayout(tmp, ['empty.onnx', 'directory.onnx']).missing,
    ['empty.onnx', 'directory.onnx'],
    'import: empty files and directories are rejected',
  );
  eq(
    validateModelLayoutWithSizes(tmp, [
      { path: 'encoder.int8.onnx', size: 1 },
      { path: 'decoder.int8.onnx', size: 2 },
    ]).missing,
    ['decoder.int8.onnx'],
    'import: exact-size validation reports wrong-sized files',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- downloadSession: stale finally New session cannot be cleared ---
{
  const tracker = new DownloadSessionTracker();
  const oldSession = tracker.begin();
  const newSession = tracker.begin();
  eq(
    tracker.finish(oldSession),
    false,
    'download session: stale completion does not own active session',
  );
  eq(
    tracker.owns(newSession),
    true,
    'download session: new session survives stale completion',
  );
  eq(
    tracker.finish(newSession),
    true,
    'download session: active completion clears its own session',
  );
}

// --- modelImport: resolveOverridePath (override first / empty fallback) ---
eq(
  resolveOverridePath('/custom/models', '/default/models'),
  '/custom/models',
  'path: override wins',
);
eq(
  resolveOverridePath(undefined, '/default/models'),
  '/default/models',
  'path: undefined -> fallback',
);
eq(
  resolveOverridePath('', '/default/models'),
  '/default/models',
  'path: empty -> fallback',
);
eq(
  resolveOverridePath('   ', '/default/models'),
  '/default/models',
  'path: whitespace -> fallback',
);

// CTranslate2 load_vocabulary tries vocabulary.json then vocabulary.txt; if neither can be opened,
// it throws "Cannot load the vocabulary from the model directory".
const CT2_VOCABULARY_MISSING =
  'vocabulary.json or vocabulary.txt is missing or empty';

// --- CT2 model integrity: incomplete snapshots are not counted as installed; complete snapshots take precedence ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-integrity-'));
  const snapshots = nodePath.join(tmp, 'snapshots');
  const incomplete = nodePath.join(snapshots, 'a-incomplete');
  const complete = nodePath.join(snapshots, 'b-complete');
  fs.mkdirSync(incomplete, { recursive: true });
  fs.mkdirSync(complete, { recursive: true });
  fs.writeFileSync(nodePath.join(incomplete, 'model.bin'), 'model');
  fs.writeFileSync(nodePath.join(complete, 'model.bin'), 'model');
  fs.writeFileSync(nodePath.join(complete, 'vocabulary.txt'), 'token\n');
  fs.writeFileSync(
    nodePath.join(complete, 'config.json'),
    JSON.stringify({
      lang_ids: [],
      suppress_ids: [],
      suppress_ids_begin: [],
    }),
  );

  eq(
    CT2_REQUIRED_FILES,
    ['model.bin', 'config.json'],
    'ct2 integrity: minimum required files stay centralized',
  );
  eq(
    CT2_REQUIRED_CONFIG_ARRAYS,
    ['lang_ids', 'suppress_ids', 'suppress_ids_begin'],
    'ct2 integrity: native config arrays stay centralized',
  );
  eq(
    validateCt2ModelSnapshot(incomplete).issues,
    ['config.json is missing', CT2_VOCABULARY_MISSING],
    'ct2 integrity: missing config and vocabulary are diagnosed together',
  );
  eq(
    inspectCt2SnapshotRoot(snapshots).snapshotDir,
    complete,
    'ct2 integrity: complete snapshot wins over earlier incomplete snapshot',
  );

  fs.writeFileSync(nodePath.join(complete, 'config.json'), 'null');
  eq(
    validateCt2ModelSnapshot(complete).issues,
    ['config.json is invalid'],
    'ct2 integrity: null config is rejected before native runtime',
  );
  fs.writeFileSync(nodePath.join(complete, 'config.json'), '{}');
  eq(
    validateCt2ModelSnapshot(complete).issues,
    [
      'config.json.lang_ids is missing or invalid',
      'config.json.suppress_ids is missing or invalid',
      'config.json.suppress_ids_begin is missing or invalid',
    ],
    'ct2 integrity: missing native config arrays are diagnosed',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- CT2 vocabulary: snapshots with only model.bin + config.json are not counted as installed ---
// The downloader fetches files in alphabetical order (config.json -> model.bin -> ... -> tokenizer.json ->
// vocabulary.*); failing, cancelling, or exiting after model.bin leaves such half-finished directories, as do
// manual imports or incompletely copied folders. Without checking, the UI shows installed, transcription throws
// a CTranslate2 vocabulary error, and the downloader returns "already installed" without fetching missing files.
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-vocabulary-'));
  const config = JSON.stringify({
    lang_ids: [],
    suppress_ids: [],
    suppress_ids_begin: [],
  });
  const makeSnapshot = (
    parent: string,
    name: string,
    extra: Record<string, string> = {},
  ): string => {
    const dir = nodePath.join(parent, name);
    fs.mkdirSync(dir, { recursive: true });
    const files = { 'model.bin': 'model', 'config.json': config, ...extra };
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(nodePath.join(dir, file), content);
    }
    return dir;
  };
  const issuesOf = (dir: string) => validateCt2ModelSnapshot(dir).issues;

  eq(
    issuesOf(makeSnapshot(tmp, 'partial', { 'tokenizer.json': '{}' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: model.bin + config.json + tokenizer.json is still incomplete',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'json', { 'vocabulary.json': '["a"]' })),
    [],
    'ct2 vocabulary: vocabulary.json is enough (large-v3, turbo, distil)',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'txt', { 'vocabulary.txt': 'a\n' })),
    [],
    'ct2 vocabulary: vocabulary.txt is enough (tiny, base, small, medium)',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'empty', { 'vocabulary.json': '' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: an empty vocabulary file does not count',
  );
  eq(
    issuesOf(makeSnapshot(tmp, 'misnamed', { 'vocab.txt': 'a\n' })),
    [CT2_VOCABULARY_MISSING],
    'ct2 vocabulary: the name must be exactly vocabulary.json or vocabulary.txt',
  );

  // Files in HuggingFace cache are symlinks to blobs/: pointing to an existing blob should be recognized;
  // dangling links left after copying cache without blobs/ must not be recognized. Skipped on platforms without symlink permission.
  try {
    const blobs = nodePath.join(tmp, 'blobs');
    fs.mkdirSync(blobs, { recursive: true });
    fs.writeFileSync(nodePath.join(blobs, 'vocabulary-blob'), '["a"]');
    const linked = makeSnapshot(tmp, 'linked');
    fs.symlinkSync(
      nodePath.join(blobs, 'vocabulary-blob'),
      nodePath.join(linked, 'vocabulary.json'),
    );
    const dangling = makeSnapshot(tmp, 'dangling');
    fs.symlinkSync(
      nodePath.join(blobs, 'missing-blob'),
      nodePath.join(dangling, 'vocabulary.json'),
    );
    eq(
      issuesOf(linked),
      [],
      'ct2 vocabulary: a symlink to a real blob counts (HuggingFace cache layout)',
    );
    eq(
      issuesOf(dangling),
      [CT2_VOCABULARY_MISSING],
      'ct2 vocabulary: a dangling symlink does not count',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }

  // Half-finished snapshots are not counted as installed; fetching the missing file repairs them in place.
  const snapshotRoot = nodePath.join(tmp, 'snapshots');
  const stopped = makeSnapshot(snapshotRoot, 'rev-1', {
    'tokenizer.json': '{}',
  });
  const stoppedInspection = inspectCt2SnapshotRoot(snapshotRoot);
  eq(
    [
      stoppedInspection.snapshotDir,
      stoppedInspection.incompleteSnapshotDir,
      stoppedInspection.issues,
    ],
    [null, stopped, [CT2_VOCABULARY_MISSING]],
    'ct2 vocabulary: a download that stopped after model.bin is incomplete, not installed',
  );
  fs.writeFileSync(nodePath.join(stopped, 'vocabulary.json'), '["a"]');
  eq(
    inspectCt2SnapshotRoot(snapshotRoot).snapshotDir,
    stopped,
    'ct2 vocabulary: fetching the missing file repairs the snapshot in place',
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- CT2 download recovery: final file verified by size, short files resumed, mismatched Range rejected ---
{
  const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ct2-resume-'));
  const dest = nodePath.join(tmp, 'model.bin');
  const partial = `${dest}.download`;

  fs.writeFileSync(dest, 'abc');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: false, startByte: 3 },
    'ct2 resume: short final file becomes resumable temp file',
  );
  eq(
    [fs.existsSync(dest), fs.statSync(partial).size],
    [false, 3],
    'ct2 resume: incomplete final file is never skipped',
  );

  fs.writeFileSync(partial, 'abcdef');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: false, startByte: 0 },
    'ct2 resume: oversized temp file is discarded',
  );

  fs.writeFileSync(dest, 'abcde');
  eq(
    prepareDownloadTarget(dest, partial, 5),
    { complete: true, startByte: 0 },
    'ct2 resume: exact-size final file may be skipped',
  );
  assertFileSize(dest, 5);

  fs.writeFileSync(dest, 'abc');
  let shortFileError = '';
  try {
    assertFileSize(dest, 5, 'model.bin');
  } catch (error) {
    shortFileError = error instanceof Error ? error.message : String(error);
  }
  eq(
    shortFileError.includes('size mismatch'),
    true,
    'ct2 resume: early EOF cannot pass final size check',
  );

  eq(
    validateDownloadResponse(200, undefined, 3, 5),
    'restart',
    'ct2 resume: ignored Range restarts from zero',
  );
  eq(
    validateDownloadResponse(206, 'bytes 3-4/5', 3, 5),
    'accept',
    'ct2 resume: matching Content-Range is accepted',
  );
  let rangeError = '';
  try {
    validateDownloadResponse(206, 'bytes 2-4/5', 3, 5);
  } catch (error) {
    rangeError = error instanceof Error ? error.message : String(error);
  }
  eq(
    rangeError.includes('Content-Range mismatch'),
    true,
    'ct2 resume: mismatched Content-Range is rejected',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- modelImport: built-in shared VAD path (bundled with app, decoupled from engine model root) ---
eq(
  SHERPA_VAD_SUBPATH,
  nodePath.join('sherpa', 'vad', 'silero_vad.onnx'),
  'vad: bundled subpath is sherpa/vad/silero_vad.onnx',
);
eq(
  resolveBundledVadPath('/opt/app/extraResources'),
  nodePath.join('/opt/app/extraResources', 'sherpa', 'vad', 'silero_vad.onnx'),
  'vad: resolveBundledVadPath joins extraResources root (engine-root independent)',
);

// --- catalog requiredFiles (import disambiguation / nested check source of truth) ---
eq(
  FUNASR_MODELS['sensevoice-small'].requiredFiles,
  FUNASR_MODELS['paraformer-zh'].requiredFiles,
  'import: funasr two ASR models share requiredFiles (must disambiguate by id)',
);
eq(
  QWEN_MODELS['qwen3-asr-0.6b'].requiredFiles.includes('tokenizer/vocab.json'),
  true,
  'import: qwen requiredFiles include nested tokenizer file',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].requiredFiles,
  QWEN_MODELS['qwen3-asr-0.6b'].requiredFiles,
  'import: qwen model sizes share the same runtime layout',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].requiredFiles.includes(
    'tokenizer/tokenizer_config.json',
  ),
  true,
  'import: qwen runtime marker includes required tokenizer_config.json',
);
{
  const qwen06Sizes = Object.fromEntries(
    getQwenRequiredFileExpectations('qwen3-asr-0.6b').map((file) => [
      file.path,
      file.size,
    ]),
  );
  const qwen17Sizes = Object.fromEntries(
    getQwenRequiredFileExpectations('qwen3-asr-1.7b').map((file) => [
      file.path,
      file.size,
    ]),
  );
  eq(
    qwen06Sizes['decoder.int8.onnx'],
    755_914_231,
    'qwen catalog: 0.6B decoder has pinned official size',
  );
  eq(
    qwen17Sizes['decoder.int8.onnx'],
    2_037_458_645,
    'qwen catalog: 1.7B decoder has pinned official size',
  );
  eq(
    qwen17Sizes['decoder.int8.onnx'] === qwen06Sizes['decoder.int8.onnx'],
    false,
    'qwen import: 0.6B decoder cannot satisfy the 1.7B slot identity',
  );
  eq(
    qwen17Sizes['tokenizer/tokenizer_config.json'],
    12_487,
    'qwen catalog: tokenizer_config has pinned official size',
  );
}
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].modelScopeFiles
    .map((file) => file.remote)
    .slice(0, 3),
  [
    'model_1.7B/conv_frontend.onnx',
    'model_1.7B/encoder.int8.onnx',
    'model_1.7B/decoder.int8.onnx',
  ],
  'qwen catalog: 1.7B points at the official int8 ModelScope layout',
);
eq(
  QWEN_MODELS['qwen3-asr-1.7b'].modelScopeFiles.reduce(
    (total, file) => total + file.size,
    0,
  ),
  2_404_230_105,
  'qwen catalog: 1.7B pinned files total 2.404 GB',
);
eq(
  getQwenModelScopeFileUrl(
    QWEN_MODELS['qwen3-asr-1.7b'],
    'model_1.7B/decoder.int8.onnx',
  ).includes('/resolve/master/'),
  false,
  'qwen catalog: file downloads use an immutable revision',
);
eq(
  getQwenModelScopeTreeUrl(QWEN_MODELS['qwen3-asr-1.7b']).includes(
    'Revision=master',
  ),
  false,
  'qwen catalog: tree metadata uses the same immutable revision',
);
eq(
  getQwenModelIds(),
  ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
  'qwen catalog: exposes both 0.6B and 1.7B',
);
eq(
  getQwenSupportedSources('qwen3-asr-0.6b'),
  ['modelscope', 'ghproxy', 'github'],
  'qwen catalog: 0.6B retains all download sources',
);
eq(
  getQwenSupportedSources('qwen3-asr-1.7b'),
  ['modelscope'],
  'qwen catalog: 1.7B only exposes its available ModelScope source',
);
eq(
  getQwenArchiveUrl(QWEN_MODELS['qwen3-asr-1.7b'], 'github'),
  null,
  'qwen catalog: 1.7B never fabricates a missing GitHub archive URL',
);
eq(
  getQwenSourceOrder('github', getQwenSupportedSources('qwen3-asr-1.7b')),
  ['modelscope'],
  'qwen catalog: unsupported 1.7B source safely falls back to ModelScope',
);
eq(
  resolveQwenSelection('qwen3-asr-1.7b', ['qwen3-asr-0.6b', 'qwen3-asr-1.7b']),
  { id: 'qwen3-asr-1.7b' },
  'qwen selection: requested installed 1.7B reaches the runtime',
);
eq(
  resolveQwenSelection('qwen3-asr-1.7b', ['qwen3-asr-0.6b']),
  { id: 'qwen3-asr-0.6b' },
  'qwen selection: missing 1.7B falls back to an installed model',
);
eq(
  FIRERED_MODELS['fire-red-asr-large-zh-en'].requiredFiles,
  ['encoder.int8.onnx', 'decoder.int8.onnx', 'tokens.txt'],
  'import: fireRed requiredFiles',
);

// --- funasr download failure: surface manual fallback next step ---
{
  const translations: Record<string, string> = {
    'engines.funasr.downloadFailed': 'FunASR model download failed',
    'engines.funasr.downloadFailedManualHint':
      'Manual import requires: {{files}}.',
  };
  const t = (key: string, values?: Record<string, string>) =>
    (translations[key] || key).replace(
      /\{\{(\w+)\}\}/g,
      (_match, name: string) => values?.[name] ?? '',
    );
  const toast = formatFunasrDownloadFailureToast(
    t,
    'sensevoice-small',
    'HTTP Error: 403',
  );
  eq(
    toast.title,
    'FunASR model download failed',
    'funasr download error: localized title',
  );
  eq(
    toast.description.includes('HTTP Error: 403'),
    true,
    'funasr download error: keeps raw failure detail',
  );
  eq(
    toast.description.includes('model.int8.onnx, tokens.txt'),
    true,
    'funasr download error: names required manual import files',
  );
  eq(
    isFunasrDownloadCancelled('Download cancelled'),
    true,
    'funasr download error: suppresses active user cancellation',
  );
  eq(
    isFunasrDownloadCancelled('Download canceled'),
    true,
    'funasr download error: suppresses alternate canceled spelling',
  );
  eq(
    isFunasrDownloadCancelled(
      new DOMException('The operation was aborted.', 'AbortError'),
    ),
    true,
    'funasr download error: suppresses abort errors',
  );
  eq(
    isFunasrDownloadCancelled('HTTP Error: 403'),
    false,
    'funasr download error: keeps real download failures visible',
  );
  eq(
    isFunasrDownloadCancelled('Error: aborted'),
    false,
    'funasr download error: keeps aborted network failures visible',
  );
}

// --- subtitleSegmentation: tokensToTriples (native token ms -> subtitle triple) ---
const T = (a: string, b: string, c: string): TokenTriple => [a, b, c];
{
  // Millisecond t0/t1 -> HH:MM:SS,mmm; inter-segment pauses (gap) are preserved by native segment-aware mapping into TokenTriple
  eq(
    tokensToTriples([
      { text: 'hello', t0: 0, t1: 2000 },
      { text: 'world', t0: 12000, t1: 13000 },
    ]),
    [
      ['00:00:00,000', '00:00:02,000', 'hello'],
      ['00:00:12,000', '00:00:13,000', 'world'],
    ],
    'tokensToTriples: ms token times -> SRT triples (native gap preserved)',
  );
  // Invalid time (NaN/missing) -> emit empty string on that endpoint (groupTokenCues merges text without splitting or dropping words)
  eq(
    tokensToTriples([{ text: 'x', t0: NaN as unknown as number, t1: 500 }]),
    [['', '00:00:00,500', 'x']],
    'tokensToTriples: non-finite start emits empty string (no split, no drop)',
  );
  // Empty / non-array input -> empty array (graceful degradation)
  eq(tokensToTriples([]), [], 'tokensToTriples: empty input -> empty output');
}

// --- subtitleSegmentation: vadSegmentsToSpeech + clampTriplesToSpeechSegments ---
{
  // Millisecond VAD segments -> seconds, sorted, invalid segments dropped
  eq(
    vadSegmentsToSpeech([
      { t0: 25110, t1: 27140 },
      { t0: 19500, t1: 21510 },
      { t0: 5000, t1: 5000 }, // invalid (end <= start), dropped
    ]),
    [
      { start: 19.5, end: 21.51 },
      { start: 25.11, end: 27.14 },
    ],
    'vadSegmentsToSpeech: ms->s, sorted, drops invalid',
  );

  const segs = [
    { start: 19.5, end: 21.51 },
    { start: 25.11, end: 27.14 },
  ];
  // Tokens inside speech segment stay as-is; tokens in inter-segment silence closer to previous segment snap to previous end.
  eq(
    clampTriplesToSpeechSegments(
      [
        T('00:00:20,000', '00:00:21,000', 'Celsius'), // inside segment
        T('00:00:22,000', '00:00:23,000', 'degree'), // silence (21.51-25.11), midpoint 22.5 -> closer to prev end 21.51
        T('00:00:26,000', '00:00:26,500', 'please'), // inside segment
      ],
      segs,
    ),
    [
      ['00:00:20,000', '00:00:21,000', 'Celsius'],
      ['00:00:21,510', '00:00:21,510', 'degree'],
      ['00:00:26,000', '00:00:26,500', 'please'],
    ],
    'clampTriplesToSpeechSegments: silence tail token snaps to previous boundary',
  );
  // Grouping after clamping: tokens on either side of silence split by natural gap, no subtitle spill across silence
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:20,800', '00:00:21,000', 'warm'),
          T('00:00:23,000', '00:00:24,000', 'please'), // silence midpoint ~23.5 -> closer to next start 25.11 (dist to 21.51 = 1.99, dist to 25.11 = 1.61)
          T('00:00:26,000', '00:00:26,500', 'remember'),
        ],
        segs,
      ),
    ).length >= 2,
    true,
    'clamp+group: silence yields a cue split (no spill across silence)',
  );
  // #372 real public video clip: first token after silence stretched by whisper to
  // [prev segment end, next segment start]; snapping by midpoint would accidentally pull it back into the previous sentence.
  // Content tokens bridging an entire silence gap must be assigned to the following segment to keep sentence starts intact.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:06,130', '00:00:06,400', 'Pass'),
          T('00:00:06,400', '00:00:23,700', 'This '),
          T('00:00:23,700', '00:00:24,030', 'is me'),
        ],
        [
          { start: 4.7, end: 6.44 },
          { start: 23.7, end: 25.83 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['Pass', 'This is me'],
    'clamp+group: full-gap bridge token belongs to following speech segment (#372)',
  );
  // #372 strict regression: when a continuation of the same sentence has tokens linearly smeared across several seconds of silence,
  // the entire run must go into the same speech segment rather than splitting at the silence midpoint ("second half of prev + first half of next").
  const issue372Speech = [
    { start: 0, end: 2 },
    { start: 7, end: 9 },
    { start: 15, end: 17 },
  ];
  const issue372Input = [
    T('00:00:00,200', '00:00:01,800', 'statement1\u3002'),
    T('00:00:02,100', '00:00:02,800', 'statement2-front'),
    T('00:00:04,200', '00:00:04,400', '-mid'),
    T('00:00:06,700', '00:00:06,950', '-back'),
    T('00:00:07,600', '00:00:08,700', '-end\u3002'),
    T('00:00:09,100', '00:00:09,800', 'statement3-front'),
    T('00:00:12,200', '00:00:12,400', '-mid'),
    T('00:00:14,700', '00:00:14,950', '-back'),
    T('00:00:15,600', '00:00:16,700', '-end\u3002'),
  ];
  const issue372Cues = groupTokenCues(
    clampTriplesToSpeechSegments(issue372Input, issue372Speech),
  );
  const issue372Seconds = (value: string) => {
    const parts = value.replace(',', '.').split(':').map(Number);
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  };
  eq(
    issue372Cues.map((cue) => cue[2]),
    [
      'statement1\u3002',
      'statement2-front-mid-back-end\u3002',
      'statement3-front-mid-back-end\u3002',
    ],
    'clamp+group: long-silence token runs keep complete sentences (#372)',
  );
  eq(
    issue372Cues.map((cue) => [cue[0], cue[1]]),
    [
      ['00:00:00,200', '00:00:01,800'],
      ['00:00:07,000', '00:00:08,700'],
      ['00:00:15,000', '00:00:16,700'],
    ],
    'clamp+group: long-silence cues stay inside their speech segments (#372)',
  );
  eq(
    issue372Cues.every(
      (cue) => issue372Seconds(cue[1]) > issue372Seconds(cue[0]),
    ),
    true,
    'clamp+group: long-silence fix emits no zero-duration cue (#372)',
  );
  eq(
    issue372Cues.map((cue) => cue[2]).join(''),
    issue372Input.map((token) => token[2]).join(''),
    'clamp+group: long-silence fix preserves every token exactly once (#372)',
  );
  // Reverse guardrail: trailing sentence-end words near the previous segment should backfill into the previous segment as a whole,
  // rather than becoming the start of the next sentence due to uniform forward shifting.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:49,850', '00:00:49,916', 'ex'),
          T('00:00:50,090', '00:00:50,400', 'tensive'),
          T('00:00:53,862', '00:00:54,200', 'please'),
        ],
        [
          { start: 44.96, end: 49.916 },
          { start: 53.862, end: 56.76 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['extensive', 'please'],
    'clamp+group: trailing token run stays with previous speech segment',
  );
  // When the same silence region holds both the end of the previous sentence and the start of the next, sentence-end punctuation must split the floating run;
  // otherwise the entire run shifts forward with the next sentence start, pulling "ending." into the following segment as a lone sentence.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', 'previous sentence '),
          T('00:00:02,100', '00:00:02,300', 'ending\u3002'),
          T('00:00:06,800', '00:00:06,950', 'next sentence start'),
          T('00:00:07,200', '00:00:08,000', ' and end'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ).map((cue) => cue[2]),
    ['previous sentence ending\u3002', 'next sentence start and end'],
    'clamp+group: sentence end separates opposite floating runs in one gap',
  );
  // Only tokens whose start is near the previous segment's end are bridge tokens caused by native VAD;
  // long tokens originating inside the previous segment should stay there based on actual maximum overlap.
  eq(
    clampTriplesToSpeechSegments(
      [T('00:00:00,500', '00:00:07,010', 'Long words in the previous sentence')],
      [
        { start: 0, end: 2 },
        { start: 7, end: 9 },
      ],
    ),
    [['00:00:00,500', '00:00:02,000', 'Long words in the previous sentence']],
    'clamp: only an edge-aligned token can bridge a full VAD gap',
  );
  // Forward runs must finish before subsequent anchored tokens; they must not backtrack after filling the target speech segment.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', 'before\u3002'),
          T('00:00:04,000', '00:00:05,000', 'before last '),
          T('00:00:06,800', '00:00:06,900', 'end\u3002'),
          T('00:00:07,100', '00:00:07,500', 'next sentence'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ),
    [
      ['00:00:01,000', '00:00:01,900', 'before\u3002'],
      ['00:00:07,000', '00:00:07,100', 'before last end\u3002'],
      ['00:00:07,100', '00:00:07,500', 'next sentence'],
    ],
    'clamp+group: forward run reserves time for following anchored token',
  );
  // Standalone punctuation splits two forward runs; the second run must still continue after the first's end,
  // rather than restarting from target segment start just because the original item is preserved as punctuation.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:01,000', '00:00:01,900', 'before\u3002'),
          T('00:00:04,000', '00:00:05,000', 'last sentence'),
          T('00:00:05,100', '00:00:05,200', '\u3002'),
          T('00:00:06,800', '00:00:06,900', 'before next '),
          T('00:00:07,500', '00:00:08,000', 'after next'),
        ],
        [
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
      ),
    ),
    [
      ['00:00:01,000', '00:00:01,900', 'before\u3002'],
      ['00:00:07,000', '00:00:07,500', 'last sentence\u3002'],
      ['00:00:07,500', '00:00:08,000', 'before next after next'],
    ],
    'clamp+group: punctuation-separated forward runs keep a monotonic cursor',
  );
  // Zero-duration content runs shift forward behind the next segment's start and join subsequent real tokens into a non-zero duration subtitle.
  eq(
    groupTokenCues(
      clampTriplesToSpeechSegments(
        [
          T('00:00:36,000', '00:00:36,956', 'No.'),
          T('00:00:41,400', '00:00:41,400', 'arti'),
          T('00:00:41,400', '00:00:41,400', 'ficial'),
          T('00:00:41,926', '00:00:43,400', ' work'),
        ],
        [
          { start: 30, end: 36.956 },
          { start: 41.926, end: 44.96 },
        ],
      ),
    ),
    [
      ['00:00:36,000', '00:00:36,956', 'No.'],
      ['00:00:41,926', '00:00:43,400', 'artificial work'],
    ],
    'clamp+group: zero-duration run joins following speech without an orphan cue',
  );
  // No segment info (VAD off / legacy accelerator) -> identity transform
  eq(
    clampTriplesToSpeechSegments([T('00:00:01,000', '00:00:02,000', 'x')], []),
    [['00:00:01,000', '00:00:02,000', 'x']],
    'clampTriplesToSpeechSegments: no segments -> identity',
  );
}

// --- subtitleSegmentation: clampCuesToDominantSegments + dropCuesInDeepSilence (VAD off path) ---
{
  const energy = [
    { start: 14.0, end: 17.0 }, // actual speech segment for this sentence
    { start: 25.0, end: 30.0 },
  ];
  // Cue spans across silence (11->15.5, includes 10.9-13.9 silence): high coverage of dominant segment 14-17 -> pull whole cue forward to 14 without splitting words
  eq(
    clampCuesToDominantSegments(
      [T('00:00:11,000', '00:00:15,500', 'today is 2026-06-25')],
      energy,
    ),
    [['00:00:14,000', '00:00:15,500', 'today is 2026-06-25']],
    'clampCuesToDominantSegments: cue moves to dominant segment (no word split)',
  );
  // Weak overlap (barely grazes segment end by 0.2s) -> no clamping (avoid clipping into fragments), leave as-is
  eq(
    clampCuesToDominantSegments(
      [T('00:00:21,000', '00:00:23,000', 'Please record the following information')],
      [
        { start: 19.5, end: 21.2 },
        { start: 25.0, end: 30.0 },
      ],
    ),
    [['00:00:21,000', '00:00:23,000', 'Please record the following information']],
    'clampCuesToDominantSegments: weak overlap left untouched',
  );
  // Empty segments -> identity
  eq(
    clampCuesToDominantSegments([T('00:00:01,000', '00:00:02,000', 'x')], []),
    [['00:00:01,000', '00:00:02,000', 'x']],
    'clampCuesToDominantSegments: no segments -> identity',
  );
  // Floating cue in deep silence (nearest segment >1.5s and zero overlap) -> drop; boundary-hugging real trailing word (<1.5s) -> keep
  eq(
    dropCuesInDeepSilence(
      [
        T('00:00:14,000', '00:00:15,000', 'true'),
        T('00:00:22,000', '00:00:23,000', 'hallucination'), // >1.5s from segments (17/25) and zero overlap -> dropped
        T('00:00:17,300', '00:00:17,600', 'suffix'), // 0.3s from segment end 17.0 -> kept
      ],
      [
        { start: 13.0, end: 17.0 },
        { start: 25.0, end: 30.0 },
      ],
    ),
    [
      ['00:00:14,000', '00:00:15,000', 'true'],
      ['00:00:17,300', '00:00:17,600', 'suffix'],
    ],
    'dropCuesInDeepSilence: drops deep-silence hallucination, keeps boundary word',
  );
  // Empty segments -> keep as-is (graceful degradation, never delete subtitles without evidence)
  eq(
    dropCuesInDeepSilence([T('00:00:40,000', '00:00:41,000', 'x')], []),
    [['00:00:40,000', '00:00:41,000', 'x']],
    'dropCuesInDeepSilence: no segments -> identity',
  );
}

// --- subtitleSegmentation: groupTokenCues (pause / sentence-end punct / width aggregation) ---
// pause > 0.5s -> split into two cues
eq(
  groupTokenCues([
    T('00:00:00,000', '00:00:00,300', 'hel'),
    T('00:00:00,300', '00:00:00,600', 'lo'),
    T('00:00:02,000', '00:00:02,300', 'wor'),
    T('00:00:02,300', '00:00:02,600', 'ld'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', 'hello'],
    ['00:00:02,000', '00:00:02,600', 'world'],
  ],
  'group: gap > 0.5s splits into two cues',
);
// Sentence-end punctuation -> close current cue (punctuation stays at cue end)
eq(
  groupTokenCues([
    T('00:00:00,000', '00:00:00,300', 'hel'),
    T('00:00:00,300', '00:00:00,600', 'lo'),
    T('00:00:00,600', '00:00:00,900', '\u3002'),
    T('00:00:00,900', '00:00:01,200', 'next '),
    T('00:00:01,200', '00:00:01,500', 'sentence'),
  ]),
  [
    ['00:00:00,000', '00:00:00,900', 'hello\u3002'],
    ['00:00:00,900', '00:00:01,500', 'next sentence'],
  ],
  'group: sentence-end punctuation flushes the cue',
);
// Punctuation-only token is not split into its own cue by maxWidth (attaches to adjacent cue end)
eq(
  groupTokenCues(
    [
      T('00:00:00,000', '00:00:00,300', 'good'),
      T('00:00:00,300', '00:00:00,600', '\u3002'),
    ],
    { maxWidth: 2 },
  ),
  [['00:00:00,000', '00:00:00,600', 'good\u3002']],
  'group: punct-only token is not split out by maxWidth',
);
// Contrast: non-punctuation characters do split at maxWidth=2 (proving width gate is active and punctuation is exempt)
eq(
  groupTokenCues(
    [
      T('00:00:00,000', '00:00:00,300', 'good'),
      T('00:00:00,300', '00:00:00,600', 'people'),
    ],
    { maxWidth: 2 },
  ),
  [
    ['00:00:00,000', '00:00:00,300', 'good'],
    ['00:00:00,300', '00:00:00,600', 'people'],
  ],
  'group: non-punct char splits at maxWidth (contrast)',
);
// Empty input → Empty output
eq(groupTokenCues([]), [], 'group: empty input -> empty output');

// --- subtitleSegmentation: Task-level maximum word count setting and repeated sentence segmentation ---
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 0 }),
  undefined,
  'splitConfig: 0 keeps engine default',
);
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 20 }),
  { maxWidth: 20, softMaxWidth: 12 },
  'splitConfig: positive maxSubtitleChars maps to cue width options',
);
eq(
  getSubtitleCueOptions({ maxSubtitleChars: 3 }),
  { maxWidth: 8, softMaxWidth: 6 },
  'splitConfig: user value is clamped to readable minimum',
);
// -1 = "unlimited length": disable hard width splitting (split only on pause / punctuation / duration), lift merge cap simultaneously,
// and disable segment-level fallback re-splitting (preserve native sentence boundaries without width-based hard cuts).
eq(
  getSubtitleCueOptions({ maxSubtitleChars: -1 }),
  { maxWidth: Number.POSITIVE_INFINITY },
  'splitConfig: -1 (unlimited) disables width hard cut',
);
eq(
  getMergeShortCueOptions({ maxSubtitleChars: -1 }),
  { maxWidth: Number.POSITIVE_INFINITY },
  'splitConfig: -1 (unlimited) lifts merge width cap',
);
eq(
  resplitSubtitleCues([T('0', '5', 'One, two, three, four, five, six, seven, eight, ninety')], {
    maxSubtitleChars: -1,
  }),
  [['0', '5', 'One, two, three, four, five, six, seven, eight, ninety']],
  'splitConfig: -1 (unlimited) keeps segment-level cues unsplit',
);
eq(
  groupTokenCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxWidth: 12, softMaxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'splitConfig: word-level timestamps rebuild long English subtitles by width',
);
eq(
  resplitSubtitleCues(
    [T('0', '5', '\u7532\u4e59\u4e19\u4e01\u620a\u5df1\u5e9a\u8f9b\u58ec\u7678')],
    {
      maxSubtitleChars: 8,
    },
  ),
  [
    ['00:00:00,000', '00:00:02,000', '\u7532\u4e59\u4e19\u4e01'],
    ['00:00:02,000', '00:00:04,000', '\u620a\u5df1\u5e9a\u8f9b'],
    ['00:00:04,000', '00:00:05,000', '\u58ec\u7678'],
  ],
  'splitConfig: segment-level fallback splits long CJK cue proportionally',
);
// Text-level fallback and token-level hard-break backtracking share breakable punctuation (dunhao): split after dunhao rather than mid-word.
eq(
  resplitSubtitleCues(
    [T('0', '8', '\u4e00\u4e8c\u3001\u4e09\u56db\u4e94\u516d\u4e03')],
    {
      maxSubtitleChars: 8,
    },
  ),
  [
    ['00:00:00,000', '00:00:03,000', '\u4e00\u4e8c\u3001'],
    ['00:00:03,000', '00:00:07,000', '\u4e09\u56db\u4e94\u516d'],
    ['00:00:07,000', '00:00:08,000', '\u4e03'],
  ],
  'splitConfig: text fallback breaks after dunhao (shared punct set)',
);
// Text-level second-level breakpoint: when no punctuation is available and a direct cut would split a word -> fall back to word boundary
// (Intl.Segmenter), interpolating time proportionally by visual width.
eq(
  resplitSubtitleCues(
    [T('0', '7', '\u6211\u4eec\u7684\u4eba\u5de5\u667a\u80fd')],
    {
      maxSubtitleChars: 8,
    },
  ),
  [
    ['00:00:00,000', '00:00:03,000', '\u6211\u4eec\u7684'],
    ['00:00:03,000', '00:00:07,000', '\u4eba\u5de5\u667a\u80fd'],
  ],
  'splitConfig: text fallback backtracks to word boundary (no mid-word split)',
);
// composeWordCues unified entry point: word-level triples + task-level limit -> group (with hard-break backtracking) + merge + minDisplay.
eq(
  composeWordCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxSubtitleChars: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'splitConfig: composeWordCues applies user width on word timestamps',
);
// Unset limit (0/default) -> engine default segmentation (single cue, unaffected by user width).
eq(
  composeWordCues(
    wordsToTriples([
      { start: 0, end: 0.3, word: 'Hello ' },
      { start: 0.3, end: 0.6, word: 'world ' },
      { start: 0.6, end: 0.9, word: 'again ' },
      { start: 0.9, end: 1.2, word: 'today' },
    ]),
    { maxSubtitleChars: 0 },
  ),
  [['00:00:00,000', '00:00:01,200', 'Hello world again today']],
  'splitConfig: composeWordCues keeps engine defaults when limit unset',
);
// -1 (unlimited) vs default: same unpunctuated, pause-free speech stream (width > 40);
// default 40-width guard splits it, while -1 keeps it as one cue (split only on pause/punctuation/duration).
{
  const longTokens = [
    T('0', '0.5', 'This is a very '),
    T('0.5', '1', 'long stream '),
    T('1', '1.5', 'with no punct '),
    T('1.5', '2', 'of Chinese speech '),
    T('2', '2.5', 'content example'),
  ];
  eq(
    composeWordCues(longTokens, { maxSubtitleChars: 0 }).length > 1,
    true,
    'splitConfig: default 40-width guard still splits punctless stream (contrast)',
  );
  eq(
    composeWordCues(longTokens, { maxSubtitleChars: -1 }),
    [
      [
        '00:00:00,000',
        '00:00:02,500',
        'This is a very long stream with no punct of Chinese speech content example',
      ],
    ],
    'splitConfig: -1 (unlimited) keeps punctless stream as one cue',
  );
}

// --- subtitleSegmentation: hard-cut backtracking to nearest breakable punctuation (avoid orphan tail words) ---
// When exceeding width, do not cut before the current token; backtrack to after the last breakable punctuation in the cue,
// and start a new cue with the remainder (preserving real word-level timestamps).
eq(
  groupTokenCues(
    [
      T('0', '0.3', '\u7532'),
      T('0.3', '0.6', '\u4e59'),
      T('0.6', '0.9', '\uff0c'),
      T('0.9', '1.2', '\u4e19'),
      T('1.2', '1.5', '\u4e01'),
      T('1.5', '1.8', '\u620a'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '\u7532\u4e59\uff0c'],
    ['00:00:00,900', '00:00:01,800', '\u4e19\u4e01\u620a'],
  ],
  'group: hard-cut backtracks to last breakable punct (comma)',
);
// Ideographic comma (dunhao) does not trigger soft breaks (list protection), but does participate in hard-cut backtracking.
eq(
  groupTokenCues(
    [
      T('0', '0.3', '\u7532'),
      T('0.3', '0.6', '\u4e59'),
      T('0.6', '0.9', '\u3001'),
      T('0.9', '1.2', '\u4e19'),
      T('1.2', '1.5', '\u4e01'),
      T('1.5', '1.8', '\u620a'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '\u7532\u4e59\u3001'],
    ['00:00:00,900', '00:00:01,800', '\u4e19\u4e01\u620a'],
  ],
  'group: hard-cut backtracks at dunhao (excluded from soft cut only)',
);
// No intra-sentence punctuation and direct cut aligns with word boundary -> same behavior as before (cut before current token).
eq(
  groupTokenCues(
    [
      T('0', '0.3', '\u7532'),
      T('0.3', '0.6', '\u4e59'),
      T('0.6', '0.9', '\u4e19'),
      T('0.9', '1.2', '\u4e01'),
      T('1.2', '1.5', '\u620a'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:01,200', '\u7532\u4e59\u4e19\u4e01'],
    ['00:00:01,200', '00:00:01,500', '\u620a'],
  ],
  'group: hard-cut without punct falls back to cut-before-token',
);
// Second-level fallback: without punctuation, when a direct cut would split a multi-char word across tokens -> backtrack to
// a token boundary aligned with an Intl.Segmenter word boundary.
eq(
  groupTokenCues(
    [
      T('0', '0.3', '\u4eca\u5929'),
      T('0.3', '0.6', '\u5929\u6c14'),
      T('0.6', '0.9', '\u5f88'),
      T('0.9', '1.2', '\u4e0d'),
      T('1.2', '1.5', '\u9519'),
    ],
    { maxWidth: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,900', '\u4eca\u5929\u5929\u6c14\u5f88'],
    ['00:00:00,900', '00:00:01,500', '\u4e0d\u9519'],
  ],
  'group: hard-cut backtracks to word boundary (no mid-word split)',
);
// When remainder plus incoming token still exceeds maxWidth -> flush remainder as its own cue (no cue exceeds maxWidth; single-char remainders are reclaimed by mergeShortCues).
eq(
  groupTokenCues(
    [
      T('0', '0.3', '\u7532'),
      T('0.3', '0.6', '\uff0c'),
      T('0.6', '0.9', '\u4e59'),
      T('0.9', '1.2', '\u4e19\u4e19\u4e19\u4e19'),
    ],
    { maxWidth: 8 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', '\u7532\uff0c'],
    ['00:00:00,600', '00:00:00,900', '\u4e59'],
    ['00:00:00,900', '00:00:01,200', '\u4e19\u4e19\u4e19\u4e19'],
  ],
  'group: rest still over limit -> rest flushed alone (never overflow)',
);
// English (Latin words with leading spaces) also backtracks: splits after comma with real word timestamps.
eq(
  groupTokenCues(
    [
      T('0', '0.35', ' aaaa'),
      T('0.4', '0.75', ' bb,'),
      T('0.8', '1.15', ' cc'),
      T('1.2', '1.55', ' dddd'),
    ],
    { maxWidth: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,750', 'aaaa bb,'],
    ['00:00:00,800', '00:00:01,550', 'cc dddd'],
  ],
  'group: hard-cut backtracks at latin comma with real word times',
);
// Real regression (Aliyun word-level longgap Chinese sentence): sentence > 20 CJK chars with only dunhao inside ->
// backtracks to dunhao, no orphan tail character cue.
eq(
  groupTokenCues([
    T('44.701', '45.212', '\u8bed\u97f3'),
    T('45.212', '45.722', '\u8bc6\u522b\u3001'),
    T('45.722', '46.743', '\u673a\u5668\u7ffb\u8bd1'),
    T('46.743', '46.998', '\u548c'),
    T('46.998', '48.018', '\u81ea\u7136\u8bed\u8a00'),
    T('48.018', '48.529', '\u5904\u7406'),
    T('48.529', '49.039', '\u5e94\u7528'),
    T('49.039', '49.549', '\u5341\u5206'),
    T('49.549', '50.060', '\u5e7f\u6cdb\u3002'),
  ]),
  [
    ['00:00:44,701', '00:00:45,722', '\u8bed\u97f3\u8bc6\u522b\u3001'],
    [
      '00:00:45,722',
      '00:00:50,060',
      '\u673a\u5668\u7ffb\u8bd1\u548c\u81ea\u7136\u8bed\u8a00\u5904\u7406\u5e94\u7528\u5341\u5206\u5e7f\u6cdb\u3002',
    ],
  ],
  'group: real aliyun longgap sentence splits at dunhao, no orphan tail word',
);

// --- subtitleSegmentation: §6.2 punctuation-priority soft break + leading punctuation attribution ---
// Soft break: once cue reaches soft width (softMaxWidth default 10), break at pause punctuation (fullwidth comma).
eq(
  groupTokenCues([
    T('0', '0.3', '\u4eca'),
    T('0.3', '0.6', '\u5929'),
    T('0.6', '0.9', '\u662f'),
    T('0.9', '1.2', '\u6674'),
    T('1.2', '1.5', '\u5929'),
    T('1.5', '1.8', '\uff0c'),
    T('1.8', '2.1', '\u5fc3'),
    T('2.1', '2.4', '\u60c5'),
    T('2.4', '2.7', '\u597d'),
  ]),
  [
    ['00:00:00,000', '00:00:01,800', '\u4eca\u5929\u662f\u6674\u5929\uff0c'],
    ['00:00:01,800', '00:00:02,700', '\u5fc3\u60c5\u597d'],
  ],
  'group(§6.2): soft-split at comma once cue reaches soft width',
);
// No break: short comma phrase below soft width stays one cue (width 8 < 10).
eq(
  groupTokenCues([
    T('0', '0.3', 'good'),
    T('0.3', '0.6', '\uff0c'),
    T('0.6', '0.9', 'of'),
  ]),
  [['00:00:00,000', '00:00:00,900', 'good\uff0cof']],
  'group(§6.2): short comma phrase below soft width stays one cue',
);
// List protection: dunhao does not participate in soft breaks, so numbers/lists are not fragmented even when width > softMaxWidth.
eq(
  groupTokenCues([
    T('0', '0.3', 'One'),
    T('0.3', '0.6', 'Two'),
    T('0.6', '0.9', 'Three'),
    T('0.9', '1.2', 'Four'),
    T('1.2', '1.5', 'Five'),
    T('1.5', '1.8', '\u3001'),
    T('1.8', '2.1', 'Six'),
    T('2.1', '2.4', 'Seven'),
  ]),
  [['00:00:00,000', '00:00:02,400', 'OneTwoThreeFourFive\u3001SixSeven']],
  'group(§6.2): ideographic comma does NOT trigger soft-split (keeps numbers/lists intact)',
);
// Soft break (duration gate): even with small width, duration >= softMaxDuration (2.5s) triggers a break at comma.
eq(
  groupTokenCues([
    T('0', '1.4', 'Ah'),
    T('1.4', '2.8', '\uff0c'),
    T('2.8', '3.2', 'good'),
  ]),
  [
    ['00:00:00,000', '00:00:02,800', 'Ah\uff0c'],
    ['00:00:02,800', '00:00:03,200', 'good'],
  ],
  'group(§6.2): soft-split by duration gate when width is small',
);
// Leading punctuation attribution: punctuation-only token after a gap attaches to the previous cue's end instead of starting a cue with a comma.
eq(
  groupTokenCues([
    T('0', '0.3', 'A'),
    T('0.3', '0.6', 'B'),
    T('2.0', '2.3', '\uff0c'),
    T('2.3', '2.6', 'C'),
    T('2.6', '2.9', 'D'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', 'AB\uff0c'],
    ['00:00:02,300', '00:00:02,900', 'CD'],
  ],
  'group(§6.2): leading punctuation after a gap attaches to previous cue',
);
// Soft break does not affect sentence-end punctuation: sentence-end still flushes immediately regardless of soft width.
eq(
  groupTokenCues([
    T('0', '0.3', 'good'),
    T('0.3', '0.6', '\u3002'),
    T('0.6', '0.9', 'go'),
  ]),
  [
    ['00:00:00,000', '00:00:00,600', 'good\u3002'],
    ['00:00:00,600', '00:00:00,900', 'go'],
  ],
  'group(§6.2): sentence-end still flushes immediately regardless of soft width',
);

// --- subtitleSegmentation: tokensToTriples + group end-to-end (native segment-aware tokens with gap) ---
{
  // Native layer already mapped inter-segment silence to token gap (prev ends at 2.0s, next starts at 12.0s) -> group splits at gap,
  // reproducing pauses naturally (replaces legacy retime+group without needing external speech segments).
  const native = [
    { text: 'first', t0: 0, t1: 1000 },
    { text: ' seg', t0: 1000, t1: 2000 },
    { text: 'second', t0: 12000, t1: 12300 },
    { text: ' seg', t0: 12300, t1: 12600 },
  ];
  eq(
    groupTokenCues(tokensToTriples(native)),
    [
      ['00:00:00,000', '00:00:02,000', 'first seg'],
      ['00:00:12,000', '00:00:12,600', 'second seg'],
    ],
    'tokensToTriples+group: native segment-aware gap splits into two cues',
  );
}

// --- subtitleSegmentation: mergeShortCues (merge weak-model/VAD mis-split short fragments back into adjacent cue, §6.2 D10) ---
{
  // Reproduces user report: two single tokens split by a sub-second false pause merge back into one cue.
  eq(
    mergeShortCues([
      T('00:00:49,000', '00:00:49,300', '\u5e7f'),
      T('00:00:49,900', '00:00:50,200', '\u6cdb\u3002'),
    ]),
    [['00:00:49,000', '00:00:50,200', '\u5e7f\u6cdb\u3002']],
    'merge: single-char fragments across sub-second false gap join into previous',
  );
  // Short cues separated by a real multi-second pause -> not merged
  eq(
    mergeShortCues([
      T('00:00:10,000', '00:00:10,300', 'good'),
      T('00:00:15,000', '00:00:15,300', 'go'),
    ]),
    [
      ['00:00:10,000', '00:00:10,300', 'good'],
      ['00:00:15,000', '00:00:15,300', 'go'],
    ],
    'merge: short cues separated by a real (multi-second) pause are kept',
  );
  // Normal cues wide enough -> left untouched (only fragments are merged)
  eq(
    mergeShortCues([
      T('00:00:00,000', '00:00:01,000', 'Hello everyone'),
      T('00:00:01,000', '00:00:02,000', 'Welcome'),
    ]),
    [
      ['00:00:00,000', '00:00:01,000', 'Hello everyone'],
      ['00:00:01,000', '00:00:02,000', 'Welcome'],
    ],
    'merge: cues at/above minWidth are left untouched',
  );
  // Multiple consecutive single-char fragments -> cascade into the same cue
  eq(
    mergeShortCues([
      T('0', '0.3', '1'),
      T('0.5', '0.8', '2'),
      T('1.0', '1.3', '3'),
    ]),
    [['00:00:00,000', '00:00:01,300', '123']],
    'merge: consecutive single-char fragments cascade into one cue',
  );
  // Leading fragment with no previous cue -> kept as-is (nowhere to merge)
  eq(
    mergeShortCues([T('0', '0.3', 'A')]),
    [['00:00:00,000', '00:00:00,300', 'A']],
    'merge: leading lone fragment with no previous cue kept as-is',
  );
  // Merging would exceed maxWidth -> skip merge, keep fragment separate
  eq(
    mergeShortCues([T('0', '1.0', 'full'), T('1.1', '1.4', 'word')], {
      minContentChars: 1,
      maxWidth: 2,
    }),
    [
      ['00:00:00,000', '00:00:01,000', 'full'],
      ['00:00:01,100', '00:00:01,400', 'word'],
    ],
    'merge: skip when joined width would exceed maxWidth',
  );
  // Arabic and non-ASCII letters are also content chars; full words must not be misclassified as fragments.
  eq(
    mergeShortCues([T('0', '1.0', 'عيون'), T('1.0', '1.4', 'ماما.')]),
    [
      ['00:00:00,000', '00:00:01,000', 'عيون'],
      ['00:00:01,000', '00:00:01,400', 'ماما.'],
    ],
    'merge: Arabic words are not misclassified as short fragments',
  );
}

// --- subtitleSegmentation: enforceMinDisplayDuration (minimum readable display duration guardrail, D15) ---
{
  // Too-short cue (0.5s < 0.8s hard floor) -> end extends into following gap to 0.8s; long-enough next cue is untouched.
  eq(
    enforceMinDisplayDuration([
      T('00:00:10,000', '00:00:10,500', 'short'),
      T('00:00:13,000', '00:00:16,000', 'This is a long enough subtitle'),
    ]),
    [
      ['00:00:10,000', '00:00:10,800', 'short'],
      ['00:00:13,000', '00:00:16,000', 'This is a long enough subtitle'],
    ],
    'minDisplay: too-short cue end extended into following gap (hard floor)',
  );
  // Long text with short duration (observed JA 19-22 chars in 0.5s) -> scaled by content char count: desired = 20 * 0.06 = 1.2s
  const longCjk = '\u3042'.repeat(20);
  eq(
    enforceMinDisplayDuration([
      T('00:00:10,000', '00:00:10,400', longCjk),
      T('00:00:14,000', '00:00:17,000', 'Later text'),
    ]),
    [
      ['00:00:10,000', '00:00:11,200', longCjk],
      ['00:00:14,000', '00:00:17,000', 'Later text'],
    ],
    'minDisplay: long-text short-duration cue scaled by content char count',
  );
  // Extension capped at "nextStart - guardGap(0.1)" (observed EN when next cue is close -> partial improvement only)
  eq(
    enforceMinDisplayDuration([
      T('00:00:40,000', '00:00:40,280', 'subtitles'),
      T('00:00:40,600', '00:00:42,000', 'The next longer subtitle'),
    ]),
    [
      ['00:00:40,000', '00:00:40,500', 'subtitles'],
      ['00:00:40,600', '00:00:42,000', 'The next longer subtitle'],
    ],
    'minDisplay: extension capped at next-start minus guard gap',
  );
  // Next cue too close (no slack to extend) -> unchanged, never overlaps next cue
  eq(
    enforceMinDisplayDuration([
      T('00:00:40,000', '00:00:40,500', 'subtitles'),
      T('00:00:40,550', '00:00:42,000', 'Next to the next one'),
    ]),
    [
      ['00:00:40,000', '00:00:40,500', 'subtitles'],
      ['00:00:40,550', '00:00:42,000', 'Next to the next one'],
    ],
    'minDisplay: next cue too close leaves cue unchanged (no overlap)',
  );
  // Last cue (no subsequent parseable start) -> not extended (pure function has no total audio length; handled by trim)
  eq(
    enforceMinDisplayDuration([T('00:00:10,000', '00:00:10,300', 'short')]),
    [['00:00:10,000', '00:00:10,300', 'short']],
    'minDisplay: last cue not extended (pure fn has no audio length)',
  );
  // Empty input -> empty
  eq(
    enforceMinDisplayDuration([]),
    [],
    'minDisplay: empty input returns empty',
  );
  // Already long enough cue -> normalized time only, not extended
  eq(
    enforceMinDisplayDuration([T('5', '8.5', 'long enough')]),
    [['00:00:05,000', '00:00:08,500', 'long enough']],
    'minDisplay: already-long cue normalized but not extended',
  );
  // Unparseable time -> returned as-is
  eq(
    enforceMinDisplayDuration([T('bad', 'x', 'y')]),
    [['bad', 'x', 'y']],
    'minDisplay: unparseable cue returned as-is',
  );
  // perCharSeconds=0 disables length scaling -> uses hard floor 0.8s only (20 chars only reach 0.8s)
  eq(
    enforceMinDisplayDuration(
      [
        T('00:00:10,000', '00:00:10,400', longCjk),
        T('00:00:14,000', '00:00:17,000', 'Later text'),
      ],
      { perCharSeconds: 0 },
    ),
    [
      ['00:00:10,000', '00:00:10,800', longCjk],
      ['00:00:14,000', '00:00:17,000', 'Later text'],
    ],
    'minDisplay: perCharSeconds=0 uses only the hard floor',
  );
  // Configurable hard floor (minDurationSeconds=1.5)
  eq(
    enforceMinDisplayDuration(
      [
        T('00:00:10,000', '00:00:10,500', 'short'),
        T('00:00:20,000', '00:00:23,000', 'after'),
      ],
      { minDurationSeconds: 1.5 },
    ),
    [
      ['00:00:10,000', '00:00:11,500', 'short'],
      ['00:00:20,000', '00:00:23,000', 'after'],
    ],
    'minDisplay: configurable minDurationSeconds floor',
  );
}

// --- outcomePresets: Subtitle effect gear → Engine differentiation underlying parameters ---
{
  const pick = (
    s: Record<string, unknown>,
    keys: string[],
  ): Record<string, unknown> =>
    keys.reduce((o, k) => ((o[k] = s[k]), o), {} as Record<string, unknown>);

  // builtin (whisper.cpp): maps useVAD / maxContext / reduceRepetition
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'accurate' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: false, maxContext: -1, reduceRepetition: false },
    'outcome/builtin: accurate → VAD off, ctx -1, repetition off',
  );
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'balanced' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: true, maxContext: -1, reduceRepetition: false },
    'outcome/builtin: balanced → VAD on, ctx -1, repetition off',
  );
  eq(
    pick(
      resolveEffectiveSettings(
        { transcriptionEngine: 'builtin', subtitleOutcome: 'clean' },
        {},
      ),
      ['useVAD', 'maxContext', 'reduceRepetition'],
    ),
    { useVAD: true, maxContext: 0, reduceRepetition: true },
    'outcome/builtin: clean → VAD on, ctx 0, repetition on',
  );

  // faster-whisper: accurate keeps VAD on (unlike builtin); clean enables reduceRepetition
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fasterWhisper', subtitleOutcome: 'accurate' },
      {},
    ).useVAD,
    true,
    'outcome/fw: accurate keeps VAD on (≠ builtin)',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fasterWhisper', subtitleOutcome: 'clean' },
      {},
    ).reduceRepetition,
    true,
    'outcome/fw: clean → reduceRepetition on',
  );

  // sherpa: maps VAD sensitivity only; never disables VAD or sets maxContext / reduceRepetition
  const sherpaAccurate = resolveEffectiveSettings(
    { transcriptionEngine: 'funasr', subtitleOutcome: 'accurate' },
    {},
  );
  eq(
    pick(sherpaAccurate, [
      'vadThreshold',
      'vadMinSpeechDuration',
      'vadMinSilenceDuration',
      'vadMaxSpeechDuration',
    ]),
    {
      vadThreshold: 0.35,
      vadMinSpeechDuration: 100,
      vadMinSilenceDuration: 100,
      vadMaxSpeechDuration: 0,
    },
    'outcome/sherpa: accurate → VAD sensitive (Quiet)',
  );
  eq(
    sherpaAccurate.maxContext,
    undefined,
    'outcome/sherpa: accurate does NOT set maxContext',
  );
  eq(
    sherpaAccurate.reduceRepetition,
    undefined,
    'outcome/sherpa: accurate does NOT set reduceRepetition',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'qwen', subtitleOutcome: 'clean' },
      {},
    ).vadThreshold,
    0.65,
    'outcome/sherpa(qwen): clean → VAD conservative (Noisy) threshold',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'fireRedAsr', subtitleOutcome: 'balanced' },
      {},
    ).vadThreshold,
    0.5,
    'outcome/sherpa(fireRed): balanced → VAD standard threshold',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'parakeet', subtitleOutcome: 'clean' },
      {},
    ).vadThreshold,
    0.65,
    'outcome/sherpa(parakeet): clean → VAD conservative threshold',
  );

  // custom preset: read back user underlying knobs (builtin reads maxContext from formData)
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        maxContext: 7,
      },
      { useVAD: false, reduceRepetition: true },
    ),
    {
      useVAD: false,
      reduceRepetition: true,
      maxContext: 7,
    },
    'outcome/custom: passthrough user knobs + formData.maxContext',
  );

  // custom preset (B): task-level (formData) useVAD / reduceRepetition take precedence over global without cross-task pollution;
  // falls back to global when absent (preserves legacy task migration behavior).
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        useVAD: false,
      },
      { useVAD: true },
    ).useVAD,
    false,
    'outcome/custom: task-level useVAD=false overrides global true',
  );
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        useVAD: true,
      },
      { useVAD: false },
    ).useVAD,
    true,
    'outcome/custom: task-level useVAD=true overrides global false',
  );
  eq(
    resolveEffectiveSettings(
      {
        transcriptionEngine: 'builtin',
        subtitleOutcome: 'custom',
        reduceRepetition: true,
      },
      { reduceRepetition: false },
    ).reduceRepetition,
    true,
    'outcome/custom: task-level reduceRepetition=true overrides global false',
  );
  eq(
    resolveEffectiveSettings(
      { transcriptionEngine: 'builtin', subtitleOutcome: 'custom' },
      { useVAD: false, reduceRepetition: true },
    ).useVAD,
    false,
    'outcome/custom: missing task-level useVAD → falls back to global',
  );

  // No write-back / no mutation: resolver must not mutate input settings object
  {
    const settings = { useVAD: true, vadThreshold: 0.5 };
    const frozen = JSON.stringify(settings);
    resolveEffectiveSettings(
      { transcriptionEngine: 'funasr', subtitleOutcome: 'clean' },
      settings,
    );
    eq(
      JSON.stringify(settings),
      frozen,
      'outcome: resolver does not mutate input settings (no global pollution)',
    );
  }

  // inferSubtitleOutcome (lazy migration inference, design D7)
  eq(inferSubtitleOutcome({}), 'balanced', 'infer: defaults → balanced');
  eq(
    inferSubtitleOutcome({
      useVAD: true,
      maxContext: -1,
      reduceRepetition: false,
    }),
    'balanced',
    'infer: explicit balanced shape',
  );
  eq(
    inferSubtitleOutcome({
      useVAD: true,
      maxContext: 0,
      reduceRepetition: true,
    }),
    'clean',
    'infer: clean shape',
  );
  eq(
    inferSubtitleOutcome({ useVAD: false }),
    'custom',
    'infer: VAD off → custom (no behavior change)',
  );
  eq(
    inferSubtitleOutcome({ maxContext: 5 }),
    'custom',
    'infer: nonstandard maxContext → custom',
  );

  // getSubtitleOutcome (runtime effective preset) priority: formData > global > custom (never infers)
  eq(
    getSubtitleOutcome(
      { subtitleOutcome: 'clean' },
      { subtitleOutcome: 'accurate' },
    ),
    'clean',
    'getOutcome: task formData wins',
  );
  eq(
    getSubtitleOutcome({}, { subtitleOutcome: 'accurate' }),
    'accurate',
    'getOutcome: falls back to global default',
  );
  eq(
    getSubtitleOutcome(
      {},
      { useVAD: true, maxContext: 0, reduceRepetition: true },
    ),
    'custom',
    'getOutcome: no explicit → custom (migration-safe, never infers)',
  );
  eq(
    getSubtitleOutcome({}, {}),
    'custom',
    'getOutcome: fresh/absent → custom (= balanced-equivalent via defaults)',
  );

  // inferDisplayOutcome (UI display default): explicit wins; otherwise infer backward from task-level maxContext
  eq(
    inferDisplayOutcome({}, {}),
    'balanced',
    'displayOutcome: fresh defaults → balanced',
  );
  eq(
    inferDisplayOutcome({ subtitleOutcome: 'accurate' }, {}),
    'accurate',
    'displayOutcome: explicit wins',
  );
  eq(
    inferDisplayOutcome(
      { maxContext: 0 },
      { useVAD: true, reduceRepetition: true },
    ),
    'clean',
    'displayOutcome: task maxContext=0 + global reduceRepetition → clean',
  );
  eq(
    inferDisplayOutcome(
      { maxContext: 0 },
      { useVAD: true, reduceRepetition: false },
    ),
    'custom',
    'displayOutcome: task maxContext=0 alone (no reduceRepetition) → custom (no false balanced)',
  );

  // Engine classification assertion
  eq(isSherpaEngineId('funasr'), true, 'isSherpa: funasr');
  eq(isSherpaEngineId('qwen'), true, 'isSherpa: qwen');
  eq(isSherpaEngineId('fireRedAsr'), true, 'isSherpa: fireRedAsr');
  eq(isSherpaEngineId('parakeet'), true, 'isSherpa: parakeet');
  eq(isSherpaEngineId('builtin'), false, 'isSherpa: builtin no');
  eq(isSherpaEngineId('fasterWhisper'), false, 'isSherpa: fasterWhisper no');
  eq(
    outcomeSupportsContextKnobs('builtin'),
    true,
    'ctxKnobs: builtin supports ctx/repetition',
  );
  eq(
    outcomeSupportsContextKnobs('funasr'),
    false,
    'ctxKnobs: sherpa hides ctx/repetition',
  );
}

// ===========================================================================
// Cloud ASR: provider parsing / chunk boundaries / word-level mapping and fallbacks (pure logic)
// ===========================================================================

// --- asrProvider: parseAsrModels ---
eq(
  parseAsrModels({ models: 'whisper-1, gpt-4o-transcribe' }),
  ['whisper-1', 'gpt-4o-transcribe'],
  'asr: parseAsrModels splits comma list',
);
eq(
  parseAsrModels({ models: 'whisper-1\ngpt-4o-transcribe\nwhisper-1' }),
  ['whisper-1', 'gpt-4o-transcribe'],
  'asr: parseAsrModels newline + dedupe',
);
eq(
  parseAsrModels({ models: ['a', ' b ', 'a'] }),
  ['a', 'b'],
  'asr: parseAsrModels array trims + dedupe',
);
eq(parseAsrModels({ models: '' }), [], 'asr: parseAsrModels empty -> []');
eq(parseAsrModels(undefined), [], 'asr: parseAsrModels undefined -> []');
eq(
  parseAsrModels({ models: 'a\uff0cb\u3001c\uff1bd;e' }),
  ['a', 'b', 'c', 'd', 'e'],
  'asr: parseAsrModels tolerates full-width comma/enum/semicolon separators',
);

// --- asrProvider: brand model lists use enumerated options (select/read-only in UI, no free text) ---
{
  const eleven = getAsrProviderType(ASR_ELEVENLABS)!;
  eq(
    eleven.fields.find((f) => f.key === 'models')?.options,
    ['scribe_v3', 'scribe_v2', 'scribe_v1'],
    'asr: ElevenLabs offers Scribe v3 alongside the existing file models',
  );
  const instance = buildInstanceFromPreset(eleven, undefined, () => 'eleven');
  eq(
    parseAsrModels(instance),
    ['scribe_v3'],
    'asr: a new ElevenLabs instance enables only Scribe v3 by default',
  );
  const saved = { ...instance, apiKey: 'test', models: 'scribe_v1, scribe_v2' };
  const groups = getEngineModelGroups(undefined, { asrProviders: [saved] });
  eq(
    groups[0]?.models,
    ['scribe_v1', 'scribe_v2'],
    'asr: the task picker preserves the saved ElevenLabs model list and order',
  );
  const last = {
    engine: 'cloud' as const,
    model: 'scribe_v2',
    asrProviderId: saved.id,
  };
  const selected = pickDefaultEngineModel(groups, last);
  eq(selected?.engine, last.engine, 'asr: restores the saved cloud engine');
  eq(
    selected?.asrProviderId,
    last.asrProviderId,
    'asr: restores the saved ElevenLabs provider instance',
  );
  eq(selected?.model, last.model, 'asr: restores the saved Scribe model');
}
eq(
  getAsrProviderType('deepgram')?.fields.find((f) => f.key === 'models')
    ?.options,
  ['nova-2', 'nova-3'],
  'asr: deepgram models are enumerable options',
);
eq(
  getAsrProviderType(ASR_VOLCENGINE)?.fields.find((f) => f.key === 'models')
    ?.options,
  ['bigmodel'],
  'asr: volcengine model fixed to single option (read-only in UI)',
);
eq(
  getAsrProviderType(ASR_OPENAI_COMPATIBLE)?.fields.find(
    (f) => f.key === 'models',
  )?.options,
  undefined,
  'asr: openaiCompatible models stay free-form (tag input)',
);
// tencent: models = billing tier (standard/large); recognition language maps to engine_type from task source language.
{
  const tencentModels = getAsrProviderType(ASR_TENCENT)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    tencentModels?.options,
    ['standard', 'large'],
    'asr: tencent models are billing tiers, not engine ids',
  );
  eq(
    tencentModels?.defaultValue,
    'standard',
    'asr: tencent default tier standard (cheaper, concurrency 20)',
  );
}
// aliyun: model fixed to flash (API has no model param; language is determined by appkey project settings).
{
  const aliyunModels = getAsrProviderType(ASR_ALIYUN)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    aliyunModels?.options,
    ['flash'],
    'asr: aliyun model fixed to single option (read-only in UI)',
  );
  eq(aliyunModels?.defaultValue, 'flash', 'asr: aliyun default model flash');
  eq(
    getAsrProviderType(ASR_ALIYUN)?.fields.some((f) => f.key === 'apiUrl'),
    false,
    'asr: aliyun has no apiUrl field (fixed endpoints)',
  );
}
// xfyun: models = language tier (autodialect/autominor), auto-detects language without switching.
{
  const xfyunModels = getAsrProviderType(ASR_XFYUN)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    xfyunModels?.options,
    ['autodialect', 'autominor'],
    'asr: xfyun models are language tiers, not engine ids',
  );
  eq(
    xfyunModels?.defaultValue,
    'autodialect',
    'asr: xfyun default tier autodialect (autominor needs manual activation)',
  );
  eq(
    getAsrProviderType(ASR_XFYUN)?.fields.some((f) => f.key === 'apiUrl'),
    false,
    'asr: xfyun has no apiUrl field (fixed endpoint)',
  );
  eq(
    getAsrProviderType(ASR_XFYUN)?.fields.find(
      (f) => f.key === 'requestTimeoutSec',
    )?.defaultValue,
    300,
    'asr: xfyun request timeout defaults to 300s (async upload is slower)',
  );
}
// gladia: models = model tier (solaria-1 all-language default / solaria-3 EU-specialized), apiUrl optional (reverse proxy).
{
  const gladiaModels = getAsrProviderType(ASR_GLADIA)?.fields.find(
    (f) => f.key === 'models',
  );
  eq(
    gladiaModels?.options,
    ['solaria-1', 'solaria-3'],
    'asr: gladia models are solaria tiers',
  );
  eq(
    gladiaModels?.defaultValue,
    'solaria-1',
    'asr: gladia default solaria-1 (100+ languages; solaria-3 is EU-specialized)',
  );
  eq(
    getAsrProviderType(ASR_GLADIA)?.fields.find((f) => f.key === 'apiUrl')
      ?.required,
    false,
    'asr: gladia apiUrl optional (official endpoint by default)',
  );
  eq(
    getAsrProviderType(ASR_GLADIA)?.fields.find(
      (f) => f.key === 'requestTimeoutSec',
    )?.defaultValue,
    300,
    'asr: gladia request timeout defaults to 300s (async upload is slower)',
  );
}

// --- asrProvider: isAsrProviderConfigured (required = apiUrl/apiKey/models) ---
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-xxx',
    models: 'whisper-1',
  }),
  true,
  'asr: configured when all required present',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: '',
    models: 'whisper-1',
  }),
  false,
  'asr: not configured when apiKey empty',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'openaiCompatible',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'sk',
    models: '',
  }),
  false,
  'asr: not configured when models empty',
);
eq(
  isAsrProviderConfigured({
    id: '1',
    name: 'x',
    type: 'unknownType',
    apiKey: 'sk',
  }),
  false,
  'asr: unknown type -> not configured',
);
// volcengine: new console single API Key (standard apiKey field)
eq(
  isAsrProviderConfigured({
    id: 'v1',
    name: 'volc',
    type: ASR_VOLCENGINE,
    apiKey: 'volc-api-key',
    models: 'bigmodel',
    apiUrl: 'https://openspeech.bytedance.com',
  }),
  true,
  'asr: volcengine ready with apiKey',
);
eq(
  isAsrProviderConfigured({
    id: 'v1',
    name: 'volc',
    type: ASR_VOLCENGINE,
    apiKey: '',
    models: 'bigmodel',
    apiUrl: 'https://openspeech.bytedance.com',
  }),
  false,
  'asr: volcengine not ready without apiKey',
);
// tencent: three-field credentials (appid/secretId/secretKey); not ready if any is missing.
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '1300000000',
    secretId: 'AKIDxxx',
    secretKey: 'sk',
    models: 'standard,large',
  }),
  true,
  'asr: tencent ready with appid + secretId + secretKey',
);
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '1300000000',
    secretId: 'AKIDxxx',
    secretKey: '',
    models: 'standard',
  }),
  false,
  'asr: tencent not ready without secretKey',
);
eq(
  isAsrProviderConfigured({
    id: 't1',
    name: 'tencent',
    type: ASR_TENCENT,
    appid: '',
    secretId: 'AKIDxxx',
    secretKey: 'sk',
    models: 'standard',
  }),
  false,
  'asr: tencent not ready without appid',
);
// aliyun: three-field credentials (accessKeyId/accessKeySecret/appkey); not ready if any is missing.
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: 'LTAIxxx',
    accessKeySecret: 'secret',
    appkey: 'a3Hwxxxx',
    models: 'flash',
  }),
  true,
  'asr: aliyun ready with accessKeyId + accessKeySecret + appkey',
);
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: 'LTAIxxx',
    accessKeySecret: 'secret',
    appkey: '',
    models: 'flash',
  }),
  false,
  'asr: aliyun not ready without appkey',
);
eq(
  isAsrProviderConfigured({
    id: 'a1',
    name: 'aliyun',
    type: ASR_ALIYUN,
    accessKeyId: '',
    accessKeySecret: 'secret',
    appkey: 'a3Hwxxxx',
    models: 'flash',
  }),
  false,
  'asr: aliyun not ready without accessKeyId',
);
// xfyun: three-field credentials (appid/apiKey/apiSecret); not ready if any is missing.
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '9f000000',
    apiKey: 'ak',
    apiSecret: 'as',
    models: 'autodialect',
  }),
  true,
  'asr: xfyun ready with appid + apiKey + apiSecret',
);
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '9f000000',
    apiKey: 'ak',
    apiSecret: '',
    models: 'autodialect',
  }),
  false,
  'asr: xfyun not ready without apiSecret',
);
eq(
  isAsrProviderConfigured({
    id: 'x1',
    name: 'xfyun',
    type: ASR_XFYUN,
    appid: '',
    apiKey: 'ak',
    apiSecret: 'as',
    models: 'autodialect',
  }),
  false,
  'asr: xfyun not ready without appid',
);
// gladia: single-field credentials (apiKey); optional apiUrl does not affect readiness.
eq(
  isAsrProviderConfigured({
    id: 'g1',
    name: 'gladia',
    type: ASR_GLADIA,
    apiKey: 'gk',
    models: 'solaria-1',
  }),
  true,
  'asr: gladia ready with apiKey (apiUrl optional)',
);
eq(
  isAsrProviderConfigured({
    id: 'g1',
    name: 'gladia',
    type: ASR_GLADIA,
    apiKey: '',
    models: 'solaria-1',
  }),
  false,
  'asr: gladia not ready without apiKey',
);

// --- asrProvider: multiInstance flag (protocol type vs Brand type) ---
// Brand presence assertions are based on the default buildCloudViews list (see dedicated group below for detailed behavior).
const defaultCloudViews = buildCloudViews([]);
const hasEmptyBrandEntry = (typeId: string) =>
  defaultCloudViews.some(
    (v) =>
      v.viewId === cloudViewId(typeId) && v.kind === 'brand' && !v.configured,
  );
eq(
  !!getAsrProviderType(ASR_OPENAI_COMPATIBLE)?.multiInstance,
  true,
  'asr: openaiCompatible is multiInstance (protocol-type)',
);
eq(
  !!getAsrProviderType(ASR_ELEVENLABS)?.multiInstance,
  false,
  'asr: elevenlabs is singleton (brand-type)',
);
eq(
  !!getAsrProviderType(ASR_VOLCENGINE)?.multiInstance,
  false,
  'asr: volcengine is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_VOLCENGINE),
  true,
  'asr: volcengine appears as unconfigured brand entry by default',
);
eq(
  !!getAsrProviderType(ASR_TENCENT)?.multiInstance,
  false,
  'asr: tencent is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_TENCENT),
  true,
  'asr: tencent appears as unconfigured brand entry by default',
);
// aliyun: brand hard singleton (language bound to NLS project; change language in console project config).
eq(
  !!getAsrProviderType(ASR_ALIYUN)?.multiInstance,
  false,
  'asr: aliyun is singleton (brand-type; language configured on console project)',
);
eq(
  hasEmptyBrandEntry(ASR_ALIYUN),
  true,
  'asr: aliyun appears as unconfigured brand entry by default',
);
// xfyun: brand hard singleton (fixed official endpoint; tier is selected in models).
eq(
  !!getAsrProviderType(ASR_XFYUN)?.multiInstance,
  false,
  'asr: xfyun is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_XFYUN),
  true,
  'asr: xfyun appears as unconfigured brand entry by default',
);
eq(
  !!getAsrProviderType(ASR_GLADIA)?.multiInstance,
  false,
  'asr: gladia is singleton (brand-type)',
);
eq(
  hasEmptyBrandEntry(ASR_GLADIA),
  true,
  'asr: gladia appears as unconfigured brand entry by default',
);

// --- asrProvider: resolveAudioLimits (Type declaration overrides global default) ---
const LIMIT_DEFAULTS = {
  maxUploadBytes: 23 * 1024 * 1024,
  maxChunkSeconds: 600,
};
eq(
  resolveAudioLimits(getAsrProviderType(ASR_VOLCENGINE), LIMIT_DEFAULTS),
  { maxUploadBytes: 16 * 1024 * 1024, maxChunkSeconds: 480 },
  'asr: volcengine declares tighter audio limits',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_TENCENT), LIMIT_DEFAULTS),
  { maxUploadBytes: 24 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: tencent declares 24MB byte cap, chunk seconds fall back to defaults',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_ALIYUN), LIMIT_DEFAULTS),
  { maxUploadBytes: 24 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: aliyun declares 24MB byte cap (same 100MB/2h rationale as tencent)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_XFYUN), LIMIT_DEFAULTS),
  { maxUploadBytes: 48 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: xfyun declares 48MB byte cap (~3.3h mp3, clamps 5h duration limit)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_GLADIA), LIMIT_DEFAULTS),
  { maxUploadBytes: 28 * 1024 * 1024, maxChunkSeconds: 600 },
  'asr: gladia declares 28MB byte cap (~2h mp3, clamps 135min duration limit)',
);
eq(
  resolveAudioLimits(getAsrProviderType(ASR_OPENAI_COMPATIBLE), LIMIT_DEFAULTS),
  LIMIT_DEFAULTS,
  'asr: undeclared audioLimits -> global defaults',
);
eq(
  resolveAudioLimits(undefined, LIMIT_DEFAULTS),
  LIMIT_DEFAULTS,
  'asr: unknown type -> global defaults',
);

// --- asrProvider: getAsrPresetsForType (Named preset list) ---
eq(
  getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).map((p) => p.id),
  ['openai', 'groq', 'siliconflow'],
  'asr: openaiCompatible presets list',
);
eq(getAsrPresetsForType(ASR_ELEVENLABS), [], 'asr: brand type has no presets');
eq(getAsrPresetsForType('nope'), [], 'asr: unknown type -> no presets');
eq(getAsrPresetsForType(undefined), [], 'asr: undefined type -> no presets');

// --- asrProvider: buildInstanceFromPreset (Default coverage type default) ---
const oaType = getAsrProviderType(ASR_OPENAI_COMPATIBLE)!;
const groqPreset = getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).find(
  (p) => p.id === 'groq',
)!;
const groqInst = buildInstanceFromPreset(oaType, groqPreset, () => 'fixed1');
eq(
  {
    id: groqInst.id,
    name: groqInst.name,
    type: groqInst.type,
    apiUrl: groqInst.apiUrl,
    models: groqInst.models,
    requestTimeoutSec: groqInst.requestTimeoutSec,
    concurrency: groqInst.concurrency,
  },
  {
    id: 'fixed1',
    name: 'Groq',
    type: ASR_OPENAI_COMPATIBLE,
    apiUrl: 'https://api.groq.com/openai/v1',
    models: 'whisper-large-v3-turbo, whisper-large-v3',
    requestTimeoutSec: 120,
    concurrency: 4,
  },
  'asr: buildInstanceFromPreset applies preset over type defaults',
);
eq(
  isAsrProviderConfigured(groqInst),
  false,
  'asr: preset instance still needs apiKey (not ready until key set)',
);
const customInst = buildInstanceFromPreset(oaType, undefined, () => 'fixed2');
eq(
  {
    id: customInst.id,
    name: customInst.name,
    type: customInst.type,
    apiUrl: customInst.apiUrl,
    models: customInst.models,
  },
  {
    id: 'fixed2',
    name: 'OpenAI Compatible',
    type: ASR_OPENAI_COMPATIBLE,
    apiUrl: 'https://api.openai.com/v1',
    models: 'whisper-1',
  },
  'asr: buildInstanceFromPreset without preset = type defaults (custom)',
);

// --- asrProvider: cloudViewId family (cloud view id Codec) ---
eq(cloudViewId('a'), 'cloud:a', 'asr: cloudViewId prefixes typeId');
eq(
  cloudPresetViewId('a', 'openai'),
  'cloud:a:openai',
  'asr: cloudPresetViewId type+preset',
);
eq(
  cloudCustomViewId('a', 'i1'),
  'cloud:a:i:i1',
  'asr: cloudCustomViewId type+instance',
);
eq(cloudViewTypeId('cloud:a'), 'a', 'asr: cloudViewTypeId extracts typeId');
eq(
  cloudViewTypeId('cloud:a:openai'),
  'a',
  'asr: cloudViewTypeId multi-segment takes first segment',
);
eq(
  cloudViewTypeId('cloud:a:i:i1'),
  'a',
  'asr: cloudViewTypeId custom id takes first segment',
);
eq(cloudViewTypeId('cloud:'), null, 'asr: bare cloud prefix -> null');
eq(cloudViewTypeId('builtin'), null, 'asr: non-cloud view -> null');
eq(cloudViewTypeId(undefined), null, 'asr: undefined view -> null');

// --- asrProvider: buildCloudViews (left sidebar cloud group entry list: one entry, one form) ---
// Brand type a (requires apiKey) + brand type b (no fields) + protocol type p (two presets x/y).
const CVT = [
  {
    id: 'a',
    name: 'A',
    shortName: 'Ashort',
    fields: [{ key: 'apiKey', label: 'k', type: 'password', required: true }],
  },
  { id: 'b', name: 'B', fields: [] },
  {
    id: 'p',
    name: 'P',
    multiInstance: true,
    fields: [
      { key: 'apiUrl', label: 'u', type: 'url', required: true },
      { key: 'apiKey', label: 'k', type: 'password', required: true },
    ],
  },
] as typeof ASR_PROVIDER_TYPES;
const CVP = {
  p: [
    { id: 'x', name: 'X', icon: '🅧', values: { apiUrl: 'https://x.example' } },
    { id: 'y', name: 'Y', values: { apiUrl: 'https://y.example' } },
  ],
};
const cvShape = (vs: ReturnType<typeof buildCloudViews>) =>
  vs.map((v) => ({
    viewId: v.viewId,
    kind: v.kind,
    label: v.label,
    inst: v.instance?.id ?? null,
    configured: v.configured,
  }));

eq(
  cvShape(buildCloudViews(undefined, CVT, CVP)),
  [
    {
      viewId: 'cloud:a',
      kind: 'brand',
      label: 'Ashort',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:b',
      kind: 'brand',
      label: 'B',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: null,
      configured: false,
    },
  ],
  'asr: buildCloudViews empty -> brand entries + preset slots, all unconfigured',
);

eq(
  cvShape(
    buildCloudViews(
      [
        { id: '1', name: 'a1', type: 'a', apiKey: 'k' },
        // presetId explicitly claims slot x (does not drift even if URL changed)
        {
          id: '2',
          name: 'changed name',
          type: 'p',
          presetId: 'x',
          apiUrl: 'https://other',
          apiKey: 'k',
        },
        // Legacy instance: name + URL match default y -> claims slot y
        { id: '3', name: 'Y', type: 'p', apiUrl: 'https://y.example/' },
        // unclaimed -> custom entry
        {
          id: '4',
          name: 'My transfer',
          type: 'p',
          apiUrl: 'https://mine.example',
          apiKey: 'k',
        },
        // Orphan type
        { id: '5', name: 'legacy', type: 'gone' },
      ],
      CVT,
      CVP,
    ),
  ),
  [
    {
      viewId: 'cloud:a',
      kind: 'brand',
      label: 'Ashort',
      inst: '1',
      configured: true,
    },
    {
      viewId: 'cloud:b',
      kind: 'brand',
      label: 'B',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: '2',
      configured: true,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: '3',
      configured: false,
    },
    {
      viewId: 'cloud:p:i:4',
      kind: 'custom',
      label: 'My transfer',
      inst: '4',
      configured: true,
    },
    {
      viewId: 'cloud:gone',
      kind: 'orphan',
      label: 'gone',
      inst: null,
      configured: false,
    },
  ],
  'asr: buildCloudViews claims slots (presetId > name+url), customs appended, orphan last',
);

// Renamed legacy instances are not claimed by slots (preserve user identity) and become custom entries
eq(
  cvShape(
    buildCloudViews(
      [{ id: '6', name: 'Y produce', type: 'p', apiUrl: 'https://y.example' }],
      CVT,
      CVP,
    ),
  ).filter((v) => v.viewId.startsWith('cloud:p')),
  [
    {
      viewId: 'cloud:p:x',
      kind: 'preset',
      label: 'X',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:y',
      kind: 'preset',
      label: 'Y',
      inst: null,
      configured: false,
    },
    {
      viewId: 'cloud:p:i:6',
      kind: 'custom',
      label: 'Y produce',
      inst: '6',
      configured: false,
    },
  ],
  'asr: renamed legacy instance stays custom (not claimed by slot)',
);

// Orphan entries carry all legacy instances
eq(
  buildCloudViews(
    [
      { id: '7', name: 'l1', type: 'gone' },
      { id: '8', name: 'l2', type: 'gone' },
    ],
    CVT,
    CVP,
  )
    .find((v) => v.kind === 'orphan')
    ?.orphanInstances?.map((p) => p.id),
  ['7', '8'],
  'asr: orphan entry carries all leftover instances',
);

// Brand types without shortName fall back to name; default presets table = ASR_PROVIDER_PRESETS
eq(
  buildCloudViews([]).map((v) => v.viewId),
  [
    ...getAsrPresetsForType(ASR_OPENAI_COMPATIBLE).map((p) =>
      cloudPresetViewId(ASR_OPENAI_COMPATIBLE, p.id),
    ),
    ...ASR_PROVIDER_TYPES.filter((t) => !t.multiInstance).map((t) =>
      cloudViewId(t.id),
    ),
  ],
  'asr: default buildCloudViews = openai preset slots then brand types in order',
);

// --- asrProvider: nextInstanceName (Default repeated addition to rename) ---
eq(nextInstanceName([], 'OpenAI'), 'OpenAI', 'asr: nextInstanceName free base');
eq(
  nextInstanceName(undefined, 'OpenAI'),
  'OpenAI',
  'asr: nextInstanceName undefined existing -> base',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }], 'OpenAI'),
  'OpenAI 2',
  'asr: nextInstanceName collision -> suffix 2',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }, { name: 'OpenAI 2' }], 'OpenAI'),
  'OpenAI 3',
  'asr: nextInstanceName consecutive suffixes',
);
eq(
  nextInstanceName([{ name: 'OpenAI' }, { name: 'OpenAI 3' }], 'OpenAI'),
  'OpenAI 2',
  'asr: nextInstanceName fills gap',
);
eq(
  nextInstanceName([{ name: 'Groq' }], 'OpenAI'),
  'OpenAI',
  'asr: nextInstanceName unrelated names ignored',
);

// --- asrProvider: matchAsrPreset (apiUrl Anti-source check default) ---
{
  const openaiPresets = getAsrPresetsForType(ASR_OPENAI_COMPATIBLE);
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://api.groq.com/openai/v1',
    })?.id,
    'groq',
    'asr: matchAsrPreset exact url -> groq',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: ' https://API.groq.com/openai/v1/ ',
    })?.id,
    'groq',
    'asr: matchAsrPreset tolerates case/space/trailing slash',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://my-proxy.example.com/v1',
    }),
    undefined,
    'asr: matchAsrPreset custom url -> undefined',
  );
  eq(
    matchAsrPreset({ id: '1', name: 'x', type: ASR_OPENAI_COMPATIBLE }),
    undefined,
    'asr: matchAsrPreset missing url -> undefined',
  );
  eq(
    matchAsrPreset(
      {
        id: '1',
        name: 'x',
        type: ASR_OPENAI_COMPATIBLE,
        apiUrl: 'https://api.openai.com/v1',
      },
      openaiPresets,
    )?.id,
    'openai',
    'asr: matchAsrPreset explicit presets list',
  );
  eq(
    matchAsrPreset({
      id: '1',
      name: 'x',
      type: 'elevenlabs',
      apiUrl: 'https://api.groq.com/openai/v1',
    }),
    undefined,
    'asr: matchAsrPreset brand type has no presets -> undefined',
  );
}

// --- asrProvider: resolveLegacyCloudView (old 'cloud' Selected state drop point) ---
eq(
  resolveLegacyCloudView(
    [
      { id: '1', name: 'x', type: 'a' },
      { id: '2', name: 'y', type: 'b' },
    ],
    CVT,
  ),
  'cloud:b',
  'asr: legacy cloud -> first configured type (b has no required fields)',
);
eq(
  resolveLegacyCloudView([{ id: '1', name: 'x', type: 'a' }], CVT),
  'cloud:a',
  'asr: legacy cloud with a configured=false b empty -> falls to first type',
);
eq(
  resolveLegacyCloudView([], CVT),
  'cloud:a',
  'asr: legacy cloud no instances -> first known type',
);
eq(
  resolveLegacyCloudView(undefined),
  cloudPresetViewId(ASR_OPENAI_COMPATIBLE, 'openai'),
  'asr: legacy cloud default types -> first entry (OpenAI preset slot)',
);
eq(
  resolveLegacyCloudView([
    {
      id: '1',
      name: 'My transfer',
      type: ASR_OPENAI_COMPATIBLE,
      apiUrl: 'https://mine.example/v1',
      apiKey: 'k',
      models: 'whisper-1',
    },
  ]),
  cloudCustomViewId(ASR_OPENAI_COMPATIBLE, '1'),
  'asr: legacy cloud -> configured custom entry wins over empty slots',
);

// --- engineViews: isEngineViewId (localStorage selection validation, permissive) ---
eq(
  (LOCAL_ENGINE_VIEWS as readonly string[]).every((v) => isEngineViewId(v)),
  true,
  'views: local engine views accepted',
);
eq(
  isEngineViewId('cloud'),
  true,
  'views: legacy cloud accepted (migrated later)',
);
eq(
  isEngineViewId('cloud:openaiCompatible'),
  true,
  'views: cloud:<type> accepted',
);
eq(
  isEngineViewId('cloud:unknownType'),
  true,
  'views: unknown cloud type accepted (lenient)',
);
eq(
  isEngineViewId('cloud:openaiCompatible:groq'),
  true,
  'views: preset slot view id accepted',
);
eq(
  isEngineViewId('cloud:openaiCompatible:i:asr_1'),
  true,
  'views: custom instance view id accepted',
);
eq(isEngineViewId('cloud:'), false, 'views: bare cloud prefix rejected');
eq(
  isEngineViewId('funasr'),
  false,
  'views: raw family id rejected (merged into sherpa)',
);
eq(isEngineViewId(42), false, 'views: non-string rejected');

// --- cloudAudioChunking: computeChunkBoundaries ---
eq(
  computeChunkBoundaries([], 120, 600),
  [{ start: 0, end: 120 }],
  'chunk: no segments + duration -> single chunk',
);
eq(
  computeChunkBoundaries([], 0, 600),
  [],
  'chunk: no segments no duration -> []',
);
eq(
  computeChunkBoundaries(
    [
      { start: 0, end: 10 },
      { start: 12, end: 20 },
    ],
    20,
    600,
  ),
  [{ start: 0, end: 20 }],
  'chunk: within limit -> single chunk',
);
eq(
  computeChunkBoundaries(
    [
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 12, end: 16 },
      { start: 18, end: 22 },
    ],
    22,
    10,
  ),
  [
    { start: 0, end: 10.5 },
    { start: 10.5, end: 17 },
    { start: 17, end: 22 },
  ],
  'chunk: exceeding limit splits at silence midpoints',
);

// --- builtinAudioChunking: planEvenChunkTargets ---
eq(
  planEvenChunkTargets(3600),
  [],
  'builtin chunk: 1h below activate threshold -> no chunking',
);
eq(
  planEvenChunkTargets(10800),
  [],
  'builtin chunk: common long content (3h movie/podcast) keeps single pass',
);
eq(
  planEvenChunkTargets(BUILTIN_CHUNK_ACTIVATE_SECONDS),
  [],
  'builtin chunk: exactly at activate threshold -> no chunking',
);
eq(
  planEvenChunkTargets(43200),
  [3600, 7200, 10800, 14400, 18000, 21600, 25200, 28800, 32400, 36000, 39600],
  'builtin chunk: 12h -> 11 even cut targets (12 chunks of 1h)',
);
eq(
  planEvenChunkTargets(15000),
  [3000, 6000, 9000, 12000],
  'builtin chunk: just above threshold -> balanced chunks (no tiny tail)',
);
eq(
  planEvenChunkTargets(7000, { targetSeconds: 3600, activateSeconds: 5400 }),
  [3500],
  'builtin chunk: ceil-balanced targets keep chunks under target size',
);
eq(planEvenChunkTargets(NaN), [], 'builtin chunk: invalid duration -> []');

// --- builtinAudioChunking: silenceThresholdDb ---
eq(silenceThresholdDb([]), -55, 'builtin chunk: empty frames -> default');
eq(
  silenceThresholdDb(Array(100).fill(-70)),
  -61,
  'builtin chunk: quiet floor -> floor + 9dB',
);
eq(
  silenceThresholdDb(Array(100).fill(-20)),
  -38,
  'builtin chunk: loud continuous speech -> capped at -38dB',
);

// --- builtinAudioChunking: pickSilenceCut ---
{
  // 20ms frame, window starts at 100s: speech -20dB, frames 400-500 are -70dB silence run (108-110s, midpoint 109s)
  const frames = Array(1000).fill(-20);
  for (let i = 400; i < 500; i += 1) frames[i] = -70;
  eq(
    pickSilenceCut(frames, 0.02, 100, 105),
    109,
    'builtin chunk: cut lands at midpoint of longest silence run',
  );
  // Two silence runs: the longer one wins (frames 100-150 midpoint 102.5s vs frames 700-900 midpoint 116s)
  const twoRuns = Array(1000).fill(-20);
  for (let i = 100; i < 150; i += 1) twoRuns[i] = -70;
  for (let i = 700; i < 900; i += 1) twoRuns[i] = -70;
  eq(
    pickSilenceCut(twoRuns, 0.02, 100, 103),
    116,
    'builtin chunk: longer silence run wins over nearer short one',
  );
  // Continuous speech (no qualifying silence run) -> falls back to target cut
  eq(
    pickSilenceCut(Array(1000).fill(-20), 0.02, 100, 105),
    105,
    'builtin chunk: continuous speech window falls back to target cut',
  );
  // shorter than minRun The gap is not considered a tangent point
  const shortGap = Array(1000).fill(-20);
  for (let i = 500; i < 510; i += 1) shortGap[i] = -70; // 0.2s < 0.3s
  eq(
    pickSilenceCut(shortGap, 0.02, 100, 105),
    105,
    'builtin chunk: sub-minimum silence gap is not a cut candidate',
  );
}

// --- builtinAudioChunking: boundariesFromCuts ---
eq(
  boundariesFromCuts(100, [30, 60]),
  [
    { start: 0, end: 30 },
    { start: 30, end: 60 },
    { start: 60, end: 100 },
  ],
  'builtin chunk: cuts -> contiguous boundaries',
);
eq(
  boundariesFromCuts(100, [60, 30, 60, NaN, -5, 200]),
  [
    { start: 0, end: 30 },
    { start: 30, end: 60 },
    { start: 60, end: 100 },
  ],
  'builtin chunk: boundaries dedupe/sort and drop invalid cuts',
);
eq(
  boundariesFromCuts(100, [0.5, 99.5]),
  [{ start: 0, end: 100 }],
  'builtin chunk: cuts creating <1s fragments are skipped',
);
eq(boundariesFromCuts(0, [10]), [], 'builtin chunk: no duration -> []');

// --- builtinAudioChunking: offset merge helpers ---
eq(
  offsetNativeTokens(
    [
      { text: ' Hello', t0: 100, t1: 500, p: 0.9 },
      { text: ' world', t0: NaN, t1: 800 },
    ],
    3600000,
  ),
  [
    { text: ' Hello', t0: 3600100, t1: 3600500, p: 0.9 },
    { text: ' world', t0: NaN, t1: 3600800 },
  ],
  'builtin chunk: token offset in ms, invalid times preserved',
);
eq(
  offsetVadSegments([{ t0: 0, t1: 1500 }], 7200000),
  [{ t0: 7200000, t1: 7201500 }],
  'builtin chunk: vad segment offset in ms',
);
eq(
  offsetSegmentCues(
    [
      ['00:00:01,000', '00:00:02,500', 'hi'],
      ['bogus', '00:00:03,000', 'kept'],
    ],
    3600,
  ),
  [
    ['01:00:01,000', '01:00:02,500', 'hi'],
    ['bogus', '00:00:03,000', 'kept'],
  ],
  'builtin chunk: segment cue offset in sec, unparseable kept as-is',
);

// --- builtinAudioChunking: chunkedProgressPercent ---
eq(
  chunkedProgressPercent(0, 12, 50),
  4,
  'builtin chunk: progress scales within first chunk',
);
eq(
  chunkedProgressPercent(6, 12, 0),
  50,
  'builtin chunk: chunk index maps to overall baseline',
);
eq(
  chunkedProgressPercent(11, 12, 100),
  99,
  'builtin chunk: final chunk caps at 99 until done',
);
eq(chunkedProgressPercent(0, 0, 50), 0, 'builtin chunk: zero chunks -> 0');

// --- wavWindowEnergy: windowFrameDb (synthetic WAV: window read + silence cut end-to-end) ---
{
  const writeTestWav = (
    file: string,
    samples: Int16Array,
    sampleRate: number,
  ) => {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + samples.length * 2, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(samples.length * 2, 40);
    fs.writeFileSync(
      file,
      Buffer.concat([
        header,
        Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
      ]),
    );
  };

  // 4s @16kHz mono: continuous "speech" (amplitude 6000), 1.5s-2.5s pure silence
  const sampleRate = 16000;
  const samples = new Int16Array(4 * sampleRate).fill(6000);
  samples.fill(0, 1.5 * sampleRate, 2.5 * sampleRate);
  const wavPath = nodePath.join(os.tmpdir(), `smartsub-test-${Date.now()}.wav`);
  writeTestWav(wavPath, samples, sampleRate);
  const layout = {
    sampleRate,
    channels: 1,
    bitsPerSample: 16,
    dataOffset: 44,
    dataBytes: samples.length * 2,
  };

  const window = windowFrameDb(wavPath, layout, 1, 3);
  eq(window !== null, true, 'wav window: analyzable window returns frames');
  eq(
    window!.frameDb.length,
    100,
    'wav window: 2s window at 20ms frames -> 100 frames',
  );
  eq(
    Math.abs(window!.frameDurationSec - 0.02) < 1e-9,
    true,
    'wav window: frame duration is 20ms',
  );
  // End-to-end: window energy -> cut lands at silence midpoint (2.0s), not target location (1.8s)
  eq(
    pickSilenceCut(window!.frameDb, window!.frameDurationSec, 1, 1.8),
    2,
    'wav window: end-to-end cut lands at silence midpoint, not mid-sentence',
  );

  eq(
    windowFrameDb(wavPath, { ...layout, bitsPerSample: 32 }, 1, 3),
    null,
    'wav window: non-PCM16 layout rejected',
  );
  eq(
    windowFrameDb(wavPath, layout, 10, 12),
    null,
    'wav window: window beyond data -> null',
  );
  fs.unlinkSync(wavPath);
}

// --- cloudAsrShared: needsSpaceBefore ---
eq(needsSpaceBefore('Hello'), true, 'asr: latin word needs leading space');
eq(needsSpaceBefore('2026'), true, 'asr: digit word needs leading space');
eq(needsSpaceBefore('\u4f60'), false, 'asr: CJK word no leading space');
eq(needsSpaceBefore('\uff0c'), false, 'asr: punctuation no leading space');

// --- cloudAsrShared: wordsToNativeTokens (sec->ms, latin spacing) ---
eq(
  wordsToNativeTokens([
    { word: 'Hello', start: 0, end: 0.5 },
    { word: '\u4f60', start: 0.5, end: 0.8 },
  ]),
  [
    { text: ' Hello', t0: 0, t1: 500 },
    { text: '\u4f60', t0: 500, t1: 800 },
  ],
  'asr: wordsToNativeTokens maps ms + latin leading space',
);

// --- cloudAsrShared: realignPunctuation (best-effort punctuation reattach) ---
eq(
  realignPunctuation(
    [
      { word: '\u4f60', start: 0, end: 0.3 },
      { word: '\u597d', start: 0.3, end: 0.6 },
      { word: '\u4e16', start: 0.6, end: 0.9 },
      { word: '\u754c', start: 0.9, end: 1.2 },
    ],
    '\u4f60\u597d\uff0c\u4e16\u754c\u3002',
  ).map((w) => w.word),
  ['\u4f60', '\u597d\uff0c', '\u4e16', '\u754c\u3002'],
  'asr: realign reattaches mid + trailing CJK punctuation',
);
eq(
  realignPunctuation([{ word: 'x', start: 0, end: 1 }], '').map((w) => w.word),
  ['x'],
  'asr: realign with empty fullText is a no-op',
);
eq(
  realignPunctuation(
    [
      { word: '\u3053\u308c\u306f\u3002', start: 0, end: 1 },
      { word: 'times', start: 1, end: 2 },
    ],
    '\u3053\u308c\u306f \u3002times',
  ).map((w) => w.word),
  ['\u3053\u308c\u306f\u3002', 'times'],
  'asr: realign ignores a gap containing transcript text',
);
eq(
  realignPunctuation(
    [
      { word: 'known', start: 0, end: 1 },
      { word: 'missing', start: 1, end: 2 },
    ],
    'known trailing text.',
  ).map((w) => w.word),
  ['known', 'missing'],
  'asr: realign ignores a tail containing transcript text',
);

// --- cloudAsrShared: offsetWords ---
eq(
  offsetWords([{ word: 'a', start: 1, end: 2 }], 10),
  [{ word: 'a', start: 11, end: 12 }],
  'asr: offsetWords shifts by seconds',
);

// --- cloudAsrShared: wordCuesFromResult (word-level -> reuse builtin segmentation) ---
// Chinese word-level + pause -> split into two; punctuation reattached; min display duration guard extends first cue.
eq(
  wordCuesFromResult({
    words: [
      { word: '\u4f60', start: 0, end: 0.3 },
      { word: '\u597d', start: 0.3, end: 0.6 },
      { word: '\u4e16', start: 2.0, end: 2.3 },
      { word: '\u754c', start: 2.3, end: 2.6 },
    ],
    text: '\u4f60\u597d\u4e16\u754c\u3002',
  }),
  [
    ['00:00:00,000', '00:00:00,800', '\u4f60\u597d'],
    ['00:00:02,000', '00:00:02,600', '\u4e16\u754c\u3002'],
  ],
  'asr: wordCues splits Chinese by pause + reattaches trailing punct',
);
// English subwords joined without stray spaces (spacing between words follows latin rules rather than blind concatenation).
eq(
  wordCuesFromResult({
    words: [
      { word: 'Hello', start: 0, end: 0.5 },
      { word: 'world', start: 0.5, end: 1.0 },
    ],
    text: 'Hello world.',
  }),
  [['00:00:00,000', '00:00:01,000', 'Hello world.']],
  'asr: wordCues joins English words with single spaces',
);
// Cloud word-level path respects task-level maxSubtitleChars via the same shared output helper as local engines (composeWordCues).
eq(
  wordCuesFromResult(
    {
      words: [
        { word: 'Hello', start: 0, end: 0.3 },
        { word: 'world', start: 0.3, end: 0.6 },
        { word: 'again', start: 0.6, end: 0.9 },
        { word: 'today', start: 0.9, end: 1.2 },
      ],
      text: 'Hello world again today',
    },
    { maxSubtitleChars: 12 },
  ),
  [
    ['00:00:00,000', '00:00:00,600', 'Hello world'],
    ['00:00:00,600', '00:00:01,200', 'again today'],
  ],
  'asr: wordCues honors task-level maxSubtitleChars via shared exit',
);

// --- cloudAsrShared: segmentCuesFromSegments (degrade path, with offset) ---
eq(
  segmentCuesFromSegments(
    [
      { start: 0, end: 2, text: 'hi' },
      { start: 2, end: 2, text: 'empty-dur' },
      { start: 3, end: 5, text: '  spaced  ' },
    ],
    10,
  ),
  [
    ['00:00:10,000', '00:00:12,000', 'hi'],
    ['00:00:13,000', '00:00:15,000', 'spaced'],
  ],
  'asr: segmentCues applies offset + filters invalid/empty',
);

// --- cloudAsrShared: singleCueFromText ---
eq(
  singleCueFromText('All text', 0, 12),
  [['00:00:00,000', '00:00:12,000', 'All text']],
  'asr: singleCueFromText spans whole range',
);
eq(
  singleCueFromText('x', 5, 5),
  [],
  'asr: singleCueFromText rejects non-positive span',
);

// --- openaiCompatUtils: normalizeBaseURL ---
eq(
  normalizeBaseURL('https://api.openai.com/v1'),
  'https://api.openai.com/v1',
  'asr: baseURL passthrough',
);
eq(
  normalizeBaseURL('https://api.openai.com/v1/'),
  'https://api.openai.com/v1',
  'asr: baseURL trailing slash stripped',
);
eq(
  normalizeBaseURL('https://api.openai.com/v1/audio/transcriptions'),
  'https://api.openai.com/v1',
  'asr: baseURL strips /audio/transcriptions suffix',
);
eq(
  (() => {
    try {
      normalizeBaseURL('ftp://x');
      return 'no-throw';
    } catch {
      return 'threw';
    }
  })(),
  'threw',
  'asr: baseURL rejects non-http(s)',
);

// --- openaiCompatUtils: normalizeLanguage ---
eq(normalizeLanguage('auto'), undefined, 'asr: language auto -> undefined');
eq(
  normalizeLanguage(undefined),
  undefined,
  'asr: language undefined -> undefined',
);
eq(normalizeLanguage('zh-CN'), 'zh', 'asr: language zh-CN -> zh');
eq(normalizeLanguage('EN'), 'en', 'asr: language EN -> en');

// --- openaiCompatUtils: mapWords (filters non-finite times) ---
eq(
  mapWords([
    { word: 'a', start: 0, end: 1 },
    { word: 'b', start: 'x', end: 2 },
  ]),
  [{ word: 'a', start: 0, end: 1 }],
  'asr: mapWords drops words with non-finite time',
);

// --- openaiCompatUtils: isVerboseUnsupportedError ---
eq(
  isVerboseUnsupportedError({ status: 400 }),
  true,
  'asr: 400 -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError({ status: 422 }),
  true,
  'asr: 422 -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError(new Error('timestamp_granularities not supported')),
  true,
  'asr: message match -> verbose unsupported',
);
eq(
  isVerboseUnsupportedError(new Error('network timeout')),
  false,
  'asr: unrelated error -> not verbose-unsupported',
);

// ===========================================================================
// ElevenLabs Scribe: Base URL normalization / endpoint joining / word mapping (fold spacing) / retry classification
// ===========================================================================

// --- elevenlabsUtils: normalizeElevenLabsBaseURL ---
eq(
  normalizeElevenLabsBaseURL(undefined),
  'https://api.elevenlabs.io/v1',
  'eleven: empty -> official default',
);
eq(
  normalizeElevenLabsBaseURL('   '),
  'https://api.elevenlabs.io/v1',
  'eleven: blank -> official default',
);
eq(
  normalizeElevenLabsBaseURL('ftp://bad'),
  'https://api.elevenlabs.io/v1',
  'eleven: non-http -> official default',
);
eq(
  normalizeElevenLabsBaseURL('https://proxy.example.com/v1/'),
  'https://proxy.example.com/v1',
  'eleven: strips trailing slash on proxy base',
);
eq(
  normalizeElevenLabsBaseURL('https://proxy.example.com/v1/speech-to-text'),
  'https://proxy.example.com/v1',
  'eleven: strips accidental /speech-to-text suffix',
);

// --- elevenlabsUtils: buildSpeechToTextURL ---
eq(
  buildSpeechToTextURL('https://api.elevenlabs.io/v1'),
  'https://api.elevenlabs.io/v1/speech-to-text',
  'eleven: builds speech-to-text endpoint',
);

// --- elevenlabsUtils: mapElevenLabsWords ---
eq(
  mapElevenLabsWords([
    { text: 'Hello', start: 0, end: 0.4, type: 'word' },
    { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
    { text: '\t', start: 0.4, end: 0.4, type: 'spacing' },
    { text: 'world', start: 0.4, end: 0.9, type: 'word' },
    { text: '[laughs]', start: 0.9, end: 1.2, type: 'audio_event' },
  ]),
  [
    { word: 'Hello', start: 0, end: 0.4 },
    { word: ' world', start: 0.4, end: 0.9 },
  ],
  'eleven: folds spacing into next word and drops audio_event',
);
eq(
  wordCuesFromResult({
    words: mapElevenLabsWords([
      { text: 'Hello', start: 0, end: 0.4, type: 'word' },
      { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
      { text: 'world.', start: 0.4, end: 0.9, type: 'word' },
    ]),
    text: 'Hello world.',
  }).map((cue) => cue[2]),
  ['Hello world.'],
  'eleven: explicit spacing does not duplicate Latin automatic spacing',
);
eq(
  mapElevenLabsWords([
    { text: 'hello', start: 0, end: 0.5 },
    { text: '\uff0c', start: 0.5, end: 0.5 },
    { text: 'x', start: NaN, end: 1 },
  ]),
  [
    { word: 'hello', start: 0, end: 0.5 },
    { word: '\uff0c', start: 0.5, end: 0.5 },
  ],
  'eleven: no-type kept; drops non-finite times',
);
eq(mapElevenLabsWords(null), [], 'eleven: non-array -> []');

const elevenArabicText = 'ماما أبي ألعب بالآيباد. طيب يا عيون ماما.';
const elevenArabicWords = mapElevenLabsWords([
  { text: 'ماما', start: 0, end: 0.4, type: 'word' },
  { text: ' ', start: 0.4, end: 0.4, type: 'spacing' },
  { text: 'أبي', start: 0.4, end: 0.7, type: 'word' },
  { text: ' ', start: 0.7, end: 0.7, type: 'spacing' },
  { text: 'ألعب', start: 0.7, end: 1, type: 'word' },
  { text: ' ', start: 1, end: 1, type: 'spacing' },
  { text: 'بالآيباد.', start: 1, end: 1.5, type: 'word' },
  { text: ' ', start: 1.5, end: 1.5, type: 'spacing' },
  { text: 'طيب', start: 1.5, end: 1.8, type: 'word' },
  { text: ' ', start: 1.8, end: 1.8, type: 'spacing' },
  { text: 'يا', start: 1.8, end: 2, type: 'word' },
  { text: ' ', start: 2, end: 2, type: 'spacing' },
  { text: 'عيون', start: 2, end: 2.3, type: 'word' },
  { text: ' ', start: 2.3, end: 2.3, type: 'spacing' },
  { text: 'ماما.', start: 2.3, end: 2.7, type: 'word' },
]);
eq(
  wordCuesFromResult({
    words: elevenArabicWords,
    text: elevenArabicText,
  })
    .map((cue) => cue[2])
    .join(' '),
  elevenArabicText,
  'eleven: issue #449 Arabic spacing survives through final subtitle cue',
);

// --- elevenlabsUtils: isRetriableStatus ---
eq(isRetriableStatus(429), true, 'eleven: 429 retriable');
eq(isRetriableStatus(503), true, 'eleven: 503 retriable');
eq(isRetriableStatus(400), false, 'eleven: 400 not retriable');
eq(isRetriableStatus(200), false, 'eleven: 200 not retriable');

// ===========================================================================
// Deepgram: Base URL normalization / listen query joining / word mapping (punctuated_word preferred) / result extraction
// ===========================================================================

// --- deepgramUtils: normalizeDeepgramBaseURL ---
eq(
  normalizeDeepgramBaseURL(undefined),
  'https://api.deepgram.com/v1',
  'deepgram: empty -> official default',
);
eq(
  normalizeDeepgramBaseURL('https://proxy.example.com/v1/listen'),
  'https://proxy.example.com/v1',
  'deepgram: strips accidental /listen suffix',
);
eq(
  normalizeDeepgramBaseURL('ftp://bad'),
  'https://api.deepgram.com/v1',
  'deepgram: non-http -> official default',
);

// --- deepgramUtils: buildListenURL ---
eq(
  buildListenURL('https://api.deepgram.com/v1', {
    model: 'nova-2',
    language: 'en',
  }),
  'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&punctuate=true&language=en',
  'deepgram: builds listen url with language',
);
eq(
  buildListenURL('https://api.deepgram.com/v1', { model: 'nova-2' }),
  'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&punctuate=true&detect_language=true',
  'deepgram: no language -> detect_language=true',
);

// --- deepgramUtils: mapDeepgramWords (punctuated_word preferred) ---
eq(
  mapDeepgramWords([
    { word: 'hello', punctuated_word: 'Hello,', start: 0, end: 0.4 },
    { word: 'world', punctuated_word: 'world.', start: 0.4, end: 0.9 },
    { word: 'x', start: NaN, end: 1 },
  ]),
  [
    { word: 'Hello,', start: 0, end: 0.4 },
    { word: 'world.', start: 0.4, end: 0.9 },
  ],
  'deepgram: prefers punctuated_word, drops non-finite',
);
eq(
  mapDeepgramWords([{ word: 'plain', start: 1, end: 2 }]),
  [{ word: 'plain', start: 1, end: 2 }],
  'deepgram: falls back to word when no punctuated_word',
);
eq(
  mapDeepgramWords([
    { word: '\u3053\u308c\u306f', punctuated_word: '\u300c\u3053\u308c\u306f', start: 0, end: 1 },
    { word: 'times', punctuated_word: '\u3002\u300dtimes', start: 1, end: 2 },
    { word: '\u3067\u3059', punctuated_word: '\u3067\u3059\u3002', start: 2, end: 3 },
  ]),
  [
    { word: '\u300c\u3053\u308c\u306f\u3002\u300d', start: 0, end: 1 },
    { word: 'times', start: 1, end: 2 },
    { word: '\u3067\u3059\u3002', start: 2, end: 3 },
  ],
  'deepgram: Japanese leading closing punctuation reattaches to previous word (#391)',
);
eq(
  mapDeepgramWords([
    { word: '\u3053\u308c\u306f', punctuated_word: '\u300c\u3053\u308c\u306f', start: 0, end: 1 },
    { word: 'times', punctuated_word: '\u300d\u3002times', start: 1, end: 2 },
  ]),
  [
    { word: '\u300c\u3053\u308c\u306f\u300d\u3002', start: 0, end: 1 },
    { word: 'times', start: 1, end: 2 },
  ],
  'deepgram: Japanese closing quote then period both reattach to previous word',
);
eq(
  mapDeepgramWords([
    { word: 'before', punctuated_word: 'before\u3002', start: 0, end: 1 },
    { word: 'times', punctuated_word: '\u300ctimes', start: 1, end: 2 },
  ]),
  [
    { word: 'before\u3002', start: 0, end: 1 },
    { word: '\u300ctimes', start: 1, end: 2 },
  ],
  'deepgram: Japanese opening quote remains with the following word',
);
eq(
  mapDeepgramWords([
    { word: 'Use', punctuated_word: 'Use', start: 0, end: 1 },
    { word: '.NET', punctuated_word: '.NET', start: 1, end: 2 },
  ]),
  [
    { word: 'Use', start: 0, end: 1 },
    { word: '.NET', start: 1, end: 2 },
  ],
  'deepgram: lexical ASCII leading period is not reattached',
);
eq(
  wordCuesFromResult({
    words: mapDeepgramWords([
      { word: '\u3053\u308c\u306f', punctuated_word: '\u3053\u308c\u306f', start: 0, end: 1 },
      { word: 'times', punctuated_word: '\u3002times', start: 1, end: 2 },
      { word: '\u3067\u3059', punctuated_word: '\u3067\u3059\u3002', start: 2, end: 3 },
    ]),
    // Real Deepgram transcript joins punctuated_word with spaces.
    text: '\u3053\u308c\u306f \u3002times \u3067\u3059\u3002',
  }),
  [
    ['00:00:00,000', '00:00:01,000', '\u3053\u308c\u306f\u3002'],
    ['00:00:01,000', '00:00:03,000', 'times\u3067\u3059\u3002'],
  ],
  'deepgram: works with real space-joined transcript (#391)',
);

// --- deepgramUtils: extractDeepgramResult (nested structure) ---
eq(
  extractDeepgramResult({
    results: {
      channels: [
        {
          detected_language: 'en',
          alternatives: [
            {
              transcript: 'Hello world.',
              words: [
                { word: 'hello', punctuated_word: 'Hello', start: 0, end: 0.4 },
                {
                  word: 'world',
                  punctuated_word: 'world.',
                  start: 0.4,
                  end: 0.9,
                },
              ],
            },
          ],
        },
      ],
    },
  }),
  {
    text: 'Hello world.',
    words: [
      { word: 'Hello', start: 0, end: 0.4 },
      { word: 'world.', start: 0.4, end: 0.9 },
    ],
    language: 'en',
  },
  'deepgram: extracts transcript + words + detected language',
);
eq(
  extractDeepgramResult({}),
  { text: '', words: [], language: undefined },
  'deepgram: empty response -> safe defaults',
);

// ===========================================================================
// Volcengine Doubao: Base URL normalization / headers / request body / status classification / result extraction
// ===========================================================================

// --- volcengineUtils: normalizeVolcBaseURL ---
eq(
  normalizeVolcBaseURL(undefined),
  'https://openspeech.bytedance.com',
  'volc: empty -> official default',
);
eq(
  normalizeVolcBaseURL(
    'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
  ),
  'https://openspeech.bytedance.com',
  'volc: strips accidental flash path suffix',
);
eq(
  normalizeVolcBaseURL('https://proxy.example.com/volc/'),
  'https://proxy.example.com/volc',
  'volc: keeps custom prefix path, trims trailing slash',
);
eq(
  normalizeVolcBaseURL('ftp://bad'),
  'https://openspeech.bytedance.com',
  'volc: non-http -> official default',
);

// --- volcengineUtils: buildVolcHeaders (new console single API Key) ---
eq(
  buildVolcHeaders('single-key', 'req-1'),
  {
    'X-Api-Key': 'single-key',
    'X-Api-Resource-Id': 'volc.bigasr.auc_turbo',
    'X-Api-Request-Id': 'req-1',
    'X-Api-Sequence': '-1',
    'Content-Type': 'application/json',
  },
  'volc: single API key -> X-Api-Key headers',
);
eq(
  buildVolcHeaders('  padded  ', 'req-2')['X-Api-Key'],
  'padded',
  'volc: api key trimmed',
);

// --- volcengineUtils: buildVolcRequestBody ---
eq(
  buildVolcRequestBody('QUJD', 'bigmodel'),
  {
    user: { uid: 'video-subtitle-master' },
    audio: { data: 'QUJD' },
    request: {
      model_name: 'bigmodel',
      enable_punc: true,
      enable_itn: true,
      enable_ddc: false,
      show_utterances: true,
    },
  },
  'volc: request body base64 direct + utterances on, ddc off',
);
eq(
  (buildVolcRequestBody('', '') as { request: { model_name: string } }).request
    .model_name,
  'bigmodel',
  'volc: empty model -> bigmodel default',
);

// --- volcengineUtils: classifyVolcStatus (X-Api-Status-Code takes precedence over HTTP) ---
eq(classifyVolcStatus(200, '20000000'), 'success', 'volc: 20000000 success');
eq(
  classifyVolcStatus(200, '20000003'),
  'empty',
  'volc: 20000003 silent audio -> empty',
);
eq(classifyVolcStatus(401, null), 'auth', 'volc: HTTP 401 -> auth');
eq(classifyVolcStatus(403, '40300001'), 'auth', 'volc: HTTP 403 -> auth');
eq(
  classifyVolcStatus(200, '55000031'),
  'retriable',
  'volc: 55000031 overload -> retriable',
);
eq(
  classifyVolcStatus(200, '55012345'),
  'retriable',
  'volc: 550xxxxx internal error -> retriable',
);
eq(
  classifyVolcStatus(503, null),
  'retriable',
  'volc: HTTP 5xx without api code -> retriable',
);
eq(classifyVolcStatus(429, ''), 'retriable', 'volc: HTTP 429 -> retriable');
eq(
  classifyVolcStatus(200, '45000001'),
  'fatal',
  'volc: 45xxxxxx param error -> fatal',
);
eq(classifyVolcStatus(200, null), 'fatal', 'volc: no api code -> fatal');

// --- volcengineUtils: buildSilentWavBase64 (minimal valid audio for connection self-test) ---
{
  const wav = Buffer.from(buildSilentWavBase64(1, 16000), 'base64');
  eq(wav.length, 44 + 16000 * 2, 'volc: 1s/16k silent wav byte length');
  eq(wav.toString('ascii', 0, 4), 'RIFF', 'volc: wav RIFF magic');
  eq(wav.toString('ascii', 8, 12), 'WAVE', 'volc: wav WAVE magic');
  eq(wav.readUInt32LE(24), 16000, 'volc: wav sample rate 16k');
  eq(
    wav.subarray(44).every((b) => b === 0),
    true,
    'volc: wav data all zero (silence)',
  );
}

// --- volcengineUtils: extractVolcResult (ms -> s, flatten words, utterance -> segment) ---
eq(
  extractVolcResult({
    result: {
      text: 'hello\uff0cworld\u3002',
      utterances: [
        {
          text: 'hello\uff0cworld\u3002',
          start_time: 1000,
          end_time: 2500,
          words: [
            { text: 'hello', start_time: 1000, end_time: 1600 },
            { text: 'world', start_time: 1800, end_time: 2500 },
            { text: '', start_time: 2500, end_time: 2500 },
            { text: 'x', start_time: 'oops', end_time: 2600 },
          ],
        },
      ],
    },
  }),
  {
    text: 'hello\uff0cworld\u3002',
    words: [
      { word: 'hello', start: 1, end: 1.6 },
      { word: 'world', start: 1.8, end: 2.5 },
    ],
    segments: [{ start: 1, end: 2.5, text: 'hello\uff0cworld\u3002' }],
  },
  'volc: ms->s, flattens words, drops empty/non-finite, keeps utterance segment',
);
eq(
  extractVolcResult({
    result: {
      text: 'Hello world.',
      utterances: [{ text: 'Hello world.', start_time: 0, end_time: 900 }],
    },
  }),
  {
    text: 'Hello world.',
    words: [],
    segments: [{ start: 0, end: 0.9, text: 'Hello world.' }],
  },
  'volc: utterances without words -> segment-level fallback only',
);
eq(
  extractVolcResult({}),
  { text: '', words: [], segments: [] },
  'volc: empty response -> safe defaults',
);

// ===========================================================================
// Tencent Flash: Request parameters / lexicographic query string / signature v1 / voice_format / result extraction / code classification
// ===========================================================================

// --- tencentUtils: constants (signature string binds Host; endpoint is fixed and not configurable) ---
eq(TENCENT_ASR_HOST, 'asr.cloud.tencent.com', 'tencent: fixed host');
eq(
  TENCENT_FLASH_PATH,
  '/asr/flash/v1/',
  'tencent: flash path with trailing slash',
);

// --- tencentUtils: buildTencentParams (fixed param set, URL-safe values) ---
const tencentParams = buildTencentParams({
  secretId: 'AKIDtest',
  engineType: '16k_zh',
  voiceFormat: 'wav',
  timestamp: 1700000000,
});
eq(
  tencentParams,
  {
    secretid: 'AKIDtest',
    engine_type: '16k_zh',
    voice_format: 'wav',
    timestamp: '1700000000',
    word_info: '1',
    filter_punc: '0',
    convert_num_mode: '1',
    first_channel_only: '1',
    speaker_diarization: '0',
  },
  'tencent: fixed param set (word_info=1, punct kept, mono, no diarization)',
);
eq(
  Object.values(tencentParams).every((v) => /^[A-Za-z0-9_-]+$/.test(v)),
  true,
  'tencent: all param values URL-safe (no encoding ambiguity in signature)',
);

// --- tencentUtils: buildTencentQuery (lexicographic key order; sorted string IS final URL query string) ---
const tencentQuery = buildTencentQuery(tencentParams);
eq(
  tencentQuery,
  'convert_num_mode=1&engine_type=16k_zh&filter_punc=0&first_channel_only=1&secretid=AKIDtest&speaker_diarization=0&timestamp=1700000000&voice_format=wav&word_info=1',
  'tencent: query sorted lexicographically by key',
);
eq(
  buildTencentQuery({ b: '2', a: '1', c: '3' }),
  'a=1&b=2&c=3',
  'tencent: generic dict-order join',
);

// --- tencentUtils: signTencentRequest (HMAC-SHA1-base64 fixed vector, independently precomputed) ---
// Vector generation: POST + asr.cloud.tencent.com/asr/flash/v1/1300000000?{above query},
// HMAC-SHA1(key='TestSecretKey') -> base64 (independently computed via node:crypto to prevent regression).
eq(
  signTencentRequest('TestSecretKey', '1300000000', tencentQuery),
  'a38vmBf1ujfiJ+tNg9z2viHpnns=',
  'tencent: signature v1 matches precomputed HMAC-SHA1 vector',
);
eq(
  signTencentRequest('AnotherKey', '1300000000', tencentQuery) !==
    signTencentRequest('TestSecretKey', '1300000000', tencentQuery),
  true,
  'tencent: signature varies with secretKey',
);

// --- tencentUtils: resolveTencentEngineType (tier + source language -> engine_type) ---
eq(
  resolveTencentEngineType('standard', 'zh'),
  '16k_zh',
  'tencent: standard + zh -> 16k_zh',
);
eq(
  resolveTencentEngineType('standard', 'en'),
  '16k_en',
  'tencent: standard + en -> 16k_en',
);
eq(
  resolveTencentEngineType('standard', 'ja'),
  '16k_ja',
  'tencent: standard + ja -> 16k_ja',
);
eq(
  resolveTencentEngineType('standard', 'yue'),
  '16k_yue',
  'tencent: standard + yue -> 16k_yue',
);
eq(
  resolveTencentEngineType('standard', 'zh-Hant'),
  '16k_zh',
  'tencent: zh-Hant treated as Mandarin speech',
);
eq(
  resolveTencentEngineType('large', 'zh'),
  '16k_zh_en',
  'tencent: large + zh -> 16k_zh_en (LLM tier)',
);
eq(
  resolveTencentEngineType('large', 'en'),
  '16k_zh_en',
  'tencent: large + en -> 16k_zh_en (covers zh/en/yue)',
);
eq(
  resolveTencentEngineType('large', 'ja'),
  '16k_multi_lang',
  'tencent: large + ja -> 16k_multi_lang (15 languages, no zh)',
);
eq(
  resolveTencentEngineType('standard', 'auto'),
  '16k_zh-PY',
  'tencent: standard + auto -> 16k_zh-PY mixed zh/en/yue',
);
eq(
  resolveTencentEngineType('standard', undefined),
  '16k_zh-PY',
  'tencent: missing language treated as auto',
);
eq(
  resolveTencentEngineType('large', 'auto'),
  '16k_zh_en',
  'tencent: large + auto -> 16k_zh_en',
);
eq(
  resolveTencentEngineType('', 'zh'),
  '16k_zh',
  'tencent: empty tier falls back to standard',
);
eq(
  resolveTencentEngineType('16k_yue', 'en'),
  '16k_yue',
  'tencent: raw engine_type passes through, language ignored (legacy)',
);
eq(
  resolveTencentEngineType('standard', 'ru'),
  null,
  'tencent: unsupported language -> null (caller errors before upload)',
);
eq(
  resolveTencentEngineType('large', 'it'),
  null,
  'tencent: unsupported language on large tier -> null',
);

// --- tencentUtils: voiceFormatFromPath (engine emits only wav/mp3; others passed through or fallback) ---
eq(voiceFormatFromPath('/tmp/a.wav'), 'wav', 'tencent: .wav -> wav');
eq(
  voiceFormatFromPath('/tmp/b.MP3'),
  'mp3',
  'tencent: .MP3 -> mp3 (case-insensitive)',
);
eq(voiceFormatFromPath('/tmp/c.ogg'), 'ogg-opus', 'tencent: .ogg -> ogg-opus');
eq(
  voiceFormatFromPath('/tmp/noext'),
  'wav',
  'tencent: no extension -> wav fallback',
);
eq(voiceFormatFromPath(''), 'wav', 'tencent: empty path -> wav fallback');

// --- tencentUtils: extractTencentResult (doc sample shape: ms -> s, words flattened, punctuated text) ---
eq(
  extractTencentResult({
    code: 0,
    message: 'success',
    audio_duration: 2500,
    flash_result: [
      {
        text: 'hello\uff0cworld\u3002',
        sentence_list: [
          {
            text: 'hello\uff0cworld\u3002',
            start_time: 1000,
            end_time: 2500,
            word_list: [
              { word: 'hello', start_time: 1000, end_time: 1600 },
              { word: 'world', start_time: 1800, end_time: 2500 },
              { word: '', start_time: 2500, end_time: 2500 },
              { word: 'x', start_time: 'oops', end_time: 2600 },
            ],
          },
        ],
      },
    ],
  }),
  {
    text: 'hello\uff0cworld\u3002',
    words: [
      { word: 'hello', start: 1, end: 1.6 },
      { word: 'world', start: 1.8, end: 2.5 },
    ],
    segments: [{ start: 1, end: 2.5, text: 'hello\uff0cworld\u3002' }],
  },
  'tencent: ms->s, flattens word_list, drops empty/non-finite, keeps punctuated text',
);
eq(
  extractTencentResult({
    code: 0,
    flash_result: [
      {
        text: 'Hello world.',
        sentence_list: [{ text: 'Hello world.', start_time: 0, end_time: 900 }],
      },
    ],
  }),
  {
    text: 'Hello world.',
    words: [],
    segments: [{ start: 0, end: 0.9, text: 'Hello world.' }],
  },
  'tencent: sentence_list without word_list -> segment-level fallback only',
);
eq(
  extractTencentResult({ code: 0, flash_result: [] }),
  { text: '', words: [], segments: [] },
  'tencent: empty flash_result -> safe defaults',
);
eq(
  extractTencentResult({}),
  { text: '', words: [], segments: [] },
  'tencent: empty response -> safe defaults',
);

// --- tencentUtils: classifyTencentCode (code takes precedence over HTTP; unknown codes are not retried) ---
eq(classifyTencentCode(200, 0), 'success', 'tencent: code 0 success');
eq(classifyTencentCode(200, '0'), 'success', 'tencent: string code 0 success');
eq(classifyTencentCode(200, 4002), 'auth', 'tencent: 4002 auth failure');
eq(
  classifyTencentCode(200, 4003),
  'fatal',
  'tencent: 4003 service not activated -> fatal',
);
eq(classifyTencentCode(200, 4005), 'fatal', 'tencent: 4005 arrears -> fatal');
eq(
  classifyTencentCode(200, 4006),
  'retriable',
  'tencent: 4006 concurrency -> retriable',
);
eq(
  classifyTencentCode(200, 4008),
  'retriable',
  'tencent: 4008 queue timeout -> retriable',
);
eq(
  classifyTencentCode(200, 5001),
  'retriable',
  'tencent: 5001 server error -> retriable',
);
eq(
  classifyTencentCode(200, 5003),
  'retriable',
  'tencent: 5003 server error -> retriable',
);
eq(
  classifyTencentCode(200, 4001),
  'fatal',
  'tencent: 4001 param error -> fatal',
);
eq(
  classifyTencentCode(200, 4011),
  'fatal',
  'tencent: 4011 audio too large -> fatal',
);
eq(
  classifyTencentCode(200, 9999),
  'fatal',
  'tencent: unknown code -> fatal (no silent retry)',
);
eq(
  classifyTencentCode(503, null),
  'retriable',
  'tencent: HTTP 5xx without code -> retriable',
);
eq(
  classifyTencentCode(429, null),
  'retriable',
  'tencent: HTTP 429 without code -> retriable',
);
eq(
  classifyTencentCode(404, null),
  'fatal',
  'tencent: HTTP 404 without code -> fatal',
);
eq(
  classifyTencentCode(200, null),
  'fatal',
  'tencent: no code + HTTP 200 -> fatal (unparseable)',
);

// ===========================================================================
// Aliyun Flash: POP signature / RFC3986 encoding / token expiry / flash query string / result extraction / status classification
// ===========================================================================

// --- aliyunUtils: constants (recognition and token endpoints are fixed, not configurable) ---
eq(
  ALIYUN_NLS_GATEWAY_HOST,
  'nls-gateway-cn-shanghai.aliyuncs.com',
  'aliyun: fixed gateway host',
);
eq(ALIYUN_FLASH_PATH, '/stream/v1/FlashRecognizer', 'aliyun: flash path');
eq(
  ALIYUN_META_HOST,
  'nls-meta.cn-shanghai.aliyuncs.com',
  'aliyun: fixed meta (CreateToken) host',
);

// --- aliyunUtils: percentEncodeRfc3986 (POP signature encoding spec; single wrong char causes 401) ---
eq(percentEncodeRfc3986('a b'), 'a%20b', 'aliyun: space -> %20 (not +)');
eq(percentEncodeRfc3986('*'), '%2A', 'aliyun: * -> %2A');
eq(
  percentEncodeRfc3986('~'),
  '~',
  'aliyun: ~ stays unencoded (RFC3986 unreserved)',
);
eq(percentEncodeRfc3986("!'()"), '%21%27%28%29', "aliyun: !'() all encoded");
eq(percentEncodeRfc3986('-_.'), '-_.', 'aliyun: -_. stay unencoded');
eq(
  percentEncodeRfc3986('2026-07-02T00:00:00Z'),
  '2026-07-02T00%3A00%3A00Z',
  'aliyun: ISO8601 colon encoded',
);

// --- aliyunUtils: buildCreateTokenQuery (9 common params, lexicographic key order, per-k/v encoding) ---
const aliyunTokenQuery = buildCreateTokenQuery(
  'LTAItest',
  'nonce-1234',
  '2026-07-02T00:00:00Z',
);
eq(
  aliyunTokenQuery,
  'AccessKeyId=LTAItest&Action=CreateToken&Format=JSON&RegionId=cn-shanghai&SignatureMethod=HMAC-SHA1&SignatureNonce=nonce-1234&SignatureVersion=1.0&Timestamp=2026-07-02T00%3A00%3A00Z&Version=2019-02-28',
  'aliyun: CreateToken query sorted + percent-encoded (9 params)',
);

// --- aliyunUtils: signCreateToken (HMAC-SHA1-base64 fixed vector, independently precomputed) ---
// Vector generation: GET&%2F&percentEncode(above query), HMAC-SHA1(key='TestSecret&') -> base64
// (independently computed via node:crypto to prevent regression).
eq(
  signCreateToken('TestSecret', aliyunTokenQuery),
  'epSSDRaAbN3SlUcKjiHPrS1ke6g=',
  'aliyun: POP signature matches precomputed HMAC-SHA1 vector',
);
eq(
  signCreateToken('OtherSecret', aliyunTokenQuery) !==
    signCreateToken('TestSecret', aliyunTokenQuery),
  true,
  'aliyun: signature varies with accessKeySecret',
);

// --- aliyunUtils: isTokenExpired (ExpireTime absolute epoch seconds, 5-min proactive refresh margin) ---
{
  const nowMs = 1_783_000_000_000; // fixed arbitrary "current moment"
  const nowSec = nowMs / 1000;
  eq(
    isTokenExpired(nowSec + 3600, nowMs),
    false,
    'aliyun: token valid 1h before expiry',
  );
  eq(
    isTokenExpired(nowSec + 200, nowMs),
    true,
    'aliyun: token within 5min margin -> treated expired (proactive refresh)',
  );
  eq(isTokenExpired(nowSec - 1, nowMs), true, 'aliyun: token past expiry');
  eq(isTokenExpired(NaN, nowMs), true, 'aliyun: invalid expireTime -> expired');
  eq(isTokenExpired(0, nowMs), true, 'aliyun: zero expireTime -> expired');
  eq(
    isTokenExpired(nowSec + 200, nowMs, 0),
    false,
    'aliyun: margin 0 -> only actual expiry counts',
  );
}

// --- aliyunUtils: buildFlashQuery (fixed param set: word-level on, ITN off, first channel only) ---
eq(
  buildFlashQuery({ appkey: 'a3Hwxxxx', token: 'tok123', format: 'mp3' }),
  'appkey=a3Hwxxxx&token=tok123&format=mp3&sample_rate=16000&enable_word_level_result=true&enable_inverse_text_normalization=false&first_channel_only=true',
  'aliyun: flash query fixed param set',
);

// --- aliyunUtils: extractAliyunResult (empirical shape: string ms words, punc joined, trim trailing whitespace) ---
// Empirical Chinese sample shape (official nls-sample-16k.wav): string ms timestamps, fullwidth punc without spaces.
eq(
  extractAliyunResult({
    task_id: 'x',
    status: 20000000,
    flash_result: {
      duration: 3101,
      sentences: [
        {
          text: 'Beijing weather\u3002',
          begin_time: 880,
          end_time: 3080,
          channel_id: 0,
          words: [
            { text: 'Beijing', begin_time: '880', end_time: '1760', punc: '' },
            { text: 'of', begin_time: '1760', end_time: '2200', punc: '' },
            { text: 'weather', begin_time: '2200', end_time: '3080', punc: '\u3002' },
          ],
        },
      ],
    },
  }),
  {
    text: 'Beijing weather\u3002',
    words: [
      { word: 'Beijing', start: 0.88, end: 1.76 },
      { word: 'of', start: 1.76, end: 2.2 },
      { word: 'weather\u3002', start: 2.2, end: 3.08 },
    ],
    segments: [{ start: 0.88, end: 3.08, text: 'Beijing weather\u3002' }],
  },
  'aliyun: string-ms words -> sec, punc appended to word text',
);
// Empirical English sample shape: word text has trailing space ("welcome "), punc also has trailing space (". ") -- must trim,
// otherwise downstream latin leading-space rule produces double spaces; multi-sentence text joins with space (needsSpaceBefore).
eq(
  extractAliyunResult({
    status: 20000000,
    flash_result: {
      sentences: [
        {
          text: 'hello, ',
          begin_time: 0,
          end_time: 425,
          words: [
            { text: 'hello', begin_time: '0', end_time: '425', punc: ', ' },
          ],
        },
        {
          text: 'welcome to master. ',
          begin_time: 1063,
          end_time: 3402,
          words: [
            {
              text: 'welcome ',
              begin_time: '1063',
              end_time: '1488',
              punc: '',
            },
            { text: 'to ', begin_time: '1488', end_time: '1701', punc: '' },
            {
              text: 'master',
              begin_time: '2977',
              end_time: '3402',
              punc: '. ',
            },
          ],
        },
      ],
    },
  }),
  {
    text: 'hello, welcome to master.',
    words: [
      { word: 'hello,', start: 0, end: 0.425 },
      { word: 'welcome', start: 1.063, end: 1.488 },
      { word: 'to', start: 1.488, end: 1.701 },
      { word: 'master.', start: 2.977, end: 3.402 },
    ],
    segments: [
      { start: 0, end: 0.425, text: 'hello,' },
      { start: 1.063, end: 3.402, text: 'welcome to master.' },
    ],
  },
  'aliyun: trailing spaces trimmed (text+punc), latin sentences joined with space',
);
eq(
  extractAliyunResult({
    status: 20000000,
    flash_result: {
      sentences: [{ text: 'hello\u3002', begin_time: 0, end_time: 900 }],
    },
  }),
  {
    text: 'hello\u3002',
    words: [],
    segments: [{ start: 0, end: 0.9, text: 'hello\u3002' }],
  },
  'aliyun: sentences without words -> segment-level fallback only',
);
eq(
  extractAliyunResult({}),
  { text: '', words: [], segments: [] },
  'aliyun: empty response -> safe defaults',
);

// --- aliyunUtils: classifyAliyunStatus (status takes precedence over HTTP; 40270002 treated as empty) ---
eq(classifyAliyunStatus(200, 20000000), 'success', 'aliyun: 20000000 success');
eq(
  classifyAliyunStatus(200, '20000000'),
  'success',
  'aliyun: string status success',
);
eq(
  classifyAliyunStatus(400, 40270002),
  'empty',
  'aliyun: 40270002 vad silent -> empty (probe passes, task returns empty)',
);
eq(
  classifyAliyunStatus(200, 40000001),
  'auth',
  'aliyun: 40000001 token expired -> auth (force refresh + retry once)',
);
eq(classifyAliyunStatus(403, null), 'auth', 'aliyun: HTTP 403 -> auth');
eq(classifyAliyunStatus(200, 403), 'auth', 'aliyun: status 403 -> auth');
eq(
  classifyAliyunStatus(200, 40000004),
  'retriable',
  'aliyun: 40000004 idle timeout -> retriable (official guidance)',
);
eq(
  classifyAliyunStatus(200, 40000005),
  'retriable',
  'aliyun: 40000005 concurrency -> retriable',
);
eq(
  classifyAliyunStatus(500, 50000000),
  'retriable',
  'aliyun: 50000000 -> retriable',
);
eq(
  classifyAliyunStatus(500, 52010001),
  'retriable',
  'aliyun: 52010001 -> retriable',
);
eq(
  classifyAliyunStatus(400, 40000010),
  'fatal',
  'aliyun: 40000010 trial expired / not activated -> fatal',
);
eq(
  classifyAliyunStatus(400, 40020105),
  'fatal',
  'aliyun: 40020105 appkey not exist -> fatal',
);
eq(
  classifyAliyunStatus(400, 40020106),
  'fatal',
  'aliyun: 40020106 appkey mismatch -> fatal',
);
eq(
  classifyAliyunStatus(400, 40270001),
  'fatal',
  'aliyun: unsupported format -> fatal',
);
eq(
  classifyAliyunStatus(200, 99999999),
  'fatal',
  'aliyun: unknown status -> fatal (no silent retry)',
);
eq(
  classifyAliyunStatus(503, null),
  'retriable',
  'aliyun: HTTP 5xx without status -> retriable',
);
eq(
  classifyAliyunStatus(429, null),
  'retriable',
  'aliyun: HTTP 429 without status -> retriable',
);
eq(
  classifyAliyunStatus(400, null),
  'fatal',
  'aliyun: HTTP 400 without status -> fatal',
);

// --- xfyunUtils: constants (signature text binds Host; endpoint is fixed and not configurable) ---
eq(XFYUN_API_HOST, 'office-api-ist-dx.iflyaisol.com', 'xfyun: host constant');
eq(XFYUN_UPLOAD_PATH, '/v2/upload', 'xfyun: upload path');
eq(XFYUN_GET_RESULT_PATH, '/v2/getResult', 'xfyun: getResult path');

// --- xfyunUtils: normalizeXfyunTier (only autominor recognized as minor-language tier; others fall back to default) ---
eq(normalizeXfyunTier('autodialect'), 'autodialect', 'xfyun tier: autodialect');
eq(normalizeXfyunTier('autominor'), 'autominor', 'xfyun tier: autominor');
eq(
  normalizeXfyunTier(' AutoMinor '),
  'autominor',
  'xfyun tier: trims + case-insensitive',
);
eq(
  normalizeXfyunTier(undefined),
  'autodialect',
  'xfyun tier: undefined -> default',
);
eq(normalizeXfyunTier(''), 'autodialect', 'xfyun tier: empty -> default');
eq(
  normalizeXfyunTier('bogus'),
  'autodialect',
  'xfyun tier: unknown -> default',
);

// --- xfyunUtils: resolveXfyunLanguageSupport (tier x source language pre-upload guard) ---
eq(
  resolveXfyunLanguageSupport('autodialect', 'auto'),
  'ok',
  'xfyun guard: dialect + auto ok (tier itself is auto-detect)',
);
eq(
  resolveXfyunLanguageSupport('autodialect', undefined),
  'ok',
  'xfyun guard: dialect + missing language -> auto ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'zh'),
  'ok',
  'xfyun guard: dialect + zh ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'yue'),
  'ok',
  'xfyun guard: dialect + Cantonese ok (in 202 dialects)',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'en'),
  'ok',
  'xfyun guard: dialect + en ok',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'ja'),
  'switch-tier',
  'xfyun guard: dialect + ja -> suggest autominor',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'ko'),
  'switch-tier',
  'xfyun guard: dialect + ko -> suggest autominor',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'ja'),
  'ok',
  'xfyun guard: minor + ja ok',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'bo'),
  'ok',
  'xfyun guard: minor + Tibetan ok (37-language list)',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'yue'),
  'switch-tier',
  'xfyun guard: minor + Cantonese -> suggest autodialect',
);
eq(
  resolveXfyunLanguageSupport('autodialect', 'am'),
  'unsupported',
  'xfyun guard: Amharic unsupported by both tiers',
);
eq(
  resolveXfyunLanguageSupport('autominor', 'am'),
  'unsupported',
  'xfyun guard: minor + Amharic unsupported',
);
eq(
  resolveXfyunLanguageSupport(undefined, 'ZH'),
  'ok',
  'xfyun guard: default tier + uppercase language normalized',
);

// --- xfyunUtils: buildXfyunDateTime (local timezone yyyy-MM-ddTHH:mm:ss+-HHmm) ---
eq(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/.test(buildXfyunDateTime()),
  true,
  'xfyun dateTime: shape yyyy-MM-ddTHH:mm:ss±HHmm',
);
{
  const d = new Date(2026, 6, 2, 22, 30, 32); // local time zone 2026-07-02 22:30:32
  const s = buildXfyunDateTime(d);
  eq(s.startsWith('2026-07-02T22:30:32'), true, 'xfyun dateTime: local fields');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  eq(
    s.slice(19),
    `${sign}${hh}${mm}`,
    'xfyun dateTime: tz suffix matches host tz',
  );
}

// --- xfyunUtils: buildXfyunRandom (16 alphanumeric chars, unique per call) ---
eq(buildXfyunRandom().length, 16, 'xfyun random: default 16 chars');
eq(
  /^[A-Za-z0-9]{16}$/.test(buildXfyunRandom()),
  true,
  'xfyun random: alphanumeric only',
);
eq(
  buildXfyunRandom() === buildXfyunRandom(),
  false,
  'xfyun random: two draws differ',
);

// --- xfyunUtils: javaUrlEncode (Java URLEncoder compatible: space->+, !'()~ percent-encoded) ---
eq(javaUrlEncode('abc123.-*_'), 'abc123.-*_', 'xfyun encode: safe chars kept');
eq(javaUrlEncode('a b'), 'a+b', 'xfyun encode: space -> +');
eq(
  javaUrlEncode("!'()~"),
  '%21%27%28%29%7E',
  'xfyun encode: java extras escaped',
);
eq(
  javaUrlEncode('2026-07-02T22:30:32+0800'),
  '2026-07-02T22%3A30%3A32%2B0800',
  'xfyun encode: dateTime colon/plus escaped',
);
eq(javaUrlEncode('\u97f3\u9891'), '%E9%9F%B3%E9%A2%91', 'xfyun encode: utf-8 percent');

// --- xfyunUtils: buildXfyunQuery (drop empty values, ASCII sort by key; sorted string is the request query) ---
eq(
  buildXfyunQuery({ b: '2', a: '1', c: undefined, d: '' }),
  'a=1&b=2',
  'xfyun query: sorts keys and drops empty values',
);
eq(
  buildXfyunQuery({
    signatureRandom: '0123456789abcdef',
    appId: 'abc',
    dateTime: '2026-07-02T10:00:00+0800',
  }),
  'appId=abc&dateTime=2026-07-02T10%3A00%3A00%2B0800&signatureRandom=0123456789abcdef',
  'xfyun query: values java-url-encoded, ASCII key order',
);

// --- xfyunUtils: signXfyunRequest (HMAC-SHA1-base64 fixed vector, independently precomputed) ---
eq(
  signXfyunRequest(
    'testsecret',
    'appId=abc&dateTime=2026-07-02T10%3A00%3A00%2B0800&signatureRandom=0123456789abcdef',
  ),
  'TB+lxwHUWgBejbtkyD3TE6qyzxI=',
  'xfyun sign: hmac-sha1 base64 fixed vector',
);

// --- xfyunUtils: xfyunFileNameFromPath (audio.<ext>, unknown falls back to wav) ---
eq(
  xfyunFileNameFromPath('/tmp/a b/video.MP3'),
  'audio.mp3',
  'xfyun name: keeps ext, lowercased',
);
eq(xfyunFileNameFromPath('/tmp/x.wav'), 'audio.wav', 'xfyun name: wav');
eq(
  xfyunFileNameFromPath('/tmp/noext'),
  'audio.wav',
  'xfyun name: no ext -> wav',
);
eq(xfyunFileNameFromPath(''), 'audio.wav', 'xfyun name: empty -> wav');

// --- xfyunUtils: classifyXfyunCode (code takes precedence over HTTP; auth codes are not retried) ---
eq(classifyXfyunCode(200, '000000'), 'success', 'xfyun code: 000000 success');
eq(
  classifyXfyunCode(200, '000002'),
  'auth',
  'xfyun code: 000002 bad APIKey -> auth',
);
eq(
  classifyXfyunCode(200, '100009'),
  'auth',
  'xfyun code: 100009 bad signature -> auth',
);
eq(
  classifyXfyunCode(200, '100008'),
  'auth',
  'xfyun code: 100008 clock skew -> auth',
);
eq(
  classifyXfyunCode(200, '100007'),
  'auth',
  'xfyun code: 100007 permission -> auth',
);
eq(
  classifyXfyunCode(200, '100012'),
  'retriable',
  'xfyun code: 100012 rate limit -> retriable',
);
eq(
  classifyXfyunCode(200, '999999'),
  'retriable',
  'xfyun code: 999999 unknown -> retriable',
);
eq(
  classifyXfyunCode(200, '100003'),
  'fatal',
  'xfyun code: param error -> fatal',
);
eq(
  classifyXfyunCode(429, null),
  'retriable',
  'xfyun code: HTTP 429 no code -> retriable',
);
eq(
  classifyXfyunCode(503, undefined),
  'retriable',
  'xfyun code: HTTP 5xx no code -> retriable',
);
eq(
  classifyXfyunCode(400, null),
  'fatal',
  'xfyun code: HTTP 400 no code -> fatal',
);

// --- xfyunUtils: isXfyunOrderGone (order missing/invalid -> stop polling and fall back to fresh upload) ---
eq(isXfyunOrderGone('100037'), true, 'xfyun gone: 100037 orderId illegal');
eq(isXfyunOrderGone('100001'), true, 'xfyun gone: 100001');
eq(isXfyunOrderGone('100039'), true, 'xfyun gone: 100039');
eq(
  isXfyunOrderGone('100013'),
  false,
  'xfyun gone: 100013 in-progress is not gone',
);
eq(isXfyunOrderGone('000000'), false, 'xfyun gone: success is not gone');
eq(isXfyunOrderGone(undefined), false, 'xfyun gone: missing code');

// --- xfyunUtils: mapXfyunFailType (actionable message; 0/non-numeric mean no error; 6 silence handled by caller) ---
eq(mapXfyunFailType(0), null, 'xfyun fail: 0 -> no error');
eq(mapXfyunFailType(undefined), null, 'xfyun fail: undefined -> no error');
eq(
  /5-hour/.test(String(mapXfyunFailType(4))),
  true,
  'xfyun fail: 4 -> duration limit message',
);
eq(
  /failType 99/.test(String(mapXfyunFailType(99))),
  true,
  'xfyun fail: unknown type keeps code in message',
);

// --- xfyunUtils: extractXfyunResult (empirical shape: json_1best is string, punctuation inlined, wb/we frame math) ---
{
  const orderResult = JSON.stringify({
    lattice: [
      {
        json_1best: JSON.stringify({
          st: {
            bg: '1000',
            ed: '3500',
            rt: [
              {
                ws: [
                  { cw: [{ w: '\u5927\u5bb6', wp: 'n' }], wb: 10, we: 40 },
                  { cw: [{ w: '\u597d', wp: 'n' }], wb: 41, we: 60 },
                  { cw: [{ w: '\uff0c', wp: 'p' }], wb: 0, we: 0 },
                  { cw: [{ w: '\u55ef', wp: 's' }], wb: 61, we: 70 },
                  { cw: [{ w: 'hello', wp: 'n' }], wb: 71, we: 100 },
                ],
              },
            ],
          },
        }),
      },
      {
        json_1best: JSON.stringify({
          st: {
            bg: '4000',
            ed: '5000',
            rt: [
              {
                ws: [
                  { cw: [{ w: 'world', wp: 'n' }], wb: 5, we: 30 },
                  { cw: [{ w: '\u3002', wp: 'p' }], wb: 0, we: 0 },
                ],
              },
            ],
          },
        }),
      },
    ],
  });
  eq(
    extractXfyunResult(orderResult),
    {
      text: '\u5927\u5bb6\u597d\uff0chello world\u3002',
      words: [
        { word: '\u5927\u5bb6', start: 1.1, end: 1.4 },
        { word: '\u597d\uff0c', start: 1.41, end: 1.6 },
        { word: 'hello', start: 1.71, end: 2.0 },
        { word: 'world\u3002', start: 4.05, end: 4.3 },
      ],
      segments: [
        { start: 1, end: 3.5, text: '\u5927\u5bb6\u597d\uff0chello' },
        { start: 4, end: 5, text: 'world\u3002' },
      ],
    },
    'xfyun extract: punctuation inlined, smooth words dropped, frame math (bg+wb*10)/1000',
  );
}
{
  // Doc sample shape: json_1best is already an object (non-string).
  const orderResult = {
    lattice: [
      {
        json_1best: {
          st: {
            bg: '0',
            ed: '2000',
            rt: [
              {
                ws: [{ cw: [{ w: 'Hi', wp: 'n' }], wb: 1, we: 20 }],
              },
            ],
          },
        },
      },
    ],
  };
  eq(
    extractXfyunResult(orderResult),
    {
      text: 'Hi',
      words: [{ word: 'Hi', start: 0.01, end: 0.2 }],
      segments: [{ start: 0, end: 2, text: 'Hi' }],
    },
    'xfyun extract: json_1best as object (doc sample shape)',
  );
}
eq(
  extractXfyunResult('not json'),
  { text: '', words: [], segments: [] },
  'xfyun extract: invalid json -> safe empty',
);
eq(
  extractXfyunResult(JSON.stringify({ lattice: [{ json_1best: 'broken' }] })),
  { text: '', words: [], segments: [] },
  'xfyun extract: broken element skipped -> empty',
);
eq(
  extractXfyunResult(undefined),
  { text: '', words: [], segments: [] },
  'xfyun extract: undefined -> safe empty',
);

// --- gladiaUtils: constants (v2 endpoint paths) ---
eq(GLADIA_DEFAULT_BASE, 'https://api.gladia.io', 'gladia: default base');
eq(GLADIA_UPLOAD_PATH, '/v2/upload', 'gladia: upload path');
eq(GLADIA_PRERECORDED_PATH, '/v2/pre-recorded', 'gladia: pre-recorded path');

// --- gladiaUtils: normalizeGladiaBaseURL (empty/invalid falls back to official, strips accidental /v2 suffix) ---
eq(
  normalizeGladiaBaseURL(undefined),
  'https://api.gladia.io',
  'gladia base: undefined -> default',
);
eq(
  normalizeGladiaBaseURL('  '),
  'https://api.gladia.io',
  'gladia base: blank -> default',
);
eq(
  normalizeGladiaBaseURL('not a url'),
  'https://api.gladia.io',
  'gladia base: invalid -> default',
);
eq(
  normalizeGladiaBaseURL('ftp://x.example.com'),
  'https://api.gladia.io',
  'gladia base: non-http protocol -> default',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/'),
  'https://api.gladia.io',
  'gladia base: trailing slash stripped',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/v2'),
  'https://api.gladia.io',
  'gladia base: /v2 suffix stripped',
);
eq(
  normalizeGladiaBaseURL('https://api.gladia.io/v2/pre-recorded'),
  'https://api.gladia.io',
  'gladia base: /v2/... suffix stripped',
);
eq(
  normalizeGladiaBaseURL('https://proxy.example.com/gladia'),
  'https://proxy.example.com/gladia',
  'gladia base: proxy sub-path kept',
);

// --- gladiaUtils: normalizeGladiaModel (known models kept, unknown/default falls back to solaria-1) ---
eq(normalizeGladiaModel('solaria-1'), 'solaria-1', 'gladia model: solaria-1');
eq(normalizeGladiaModel('solaria-3'), 'solaria-3', 'gladia model: solaria-3');
eq(
  normalizeGladiaModel(' Solaria-3 '),
  'solaria-3',
  'gladia model: trims + case-insensitive',
);
eq(
  normalizeGladiaModel(undefined),
  'solaria-1',
  'gladia model: undefined -> default',
);
eq(
  normalizeGladiaModel('whisper-1'),
  'solaria-1',
  'gladia model: unknown -> default',
);

// --- gladiaUtils: resolveGladiaLanguage (auto transparent detection; supported list guard; primary tag normalization) ---
eq(
  resolveGladiaLanguage('auto'),
  { kind: 'auto' },
  'gladia lang: auto -> server detection',
);
eq(
  resolveGladiaLanguage(undefined),
  { kind: 'auto' },
  'gladia lang: missing -> auto',
);
eq(resolveGladiaLanguage('zh'), { kind: 'ok', code: 'zh' }, 'gladia lang: zh');
eq(
  resolveGladiaLanguage('zh-CN'),
  { kind: 'ok', code: 'zh' },
  'gladia lang: zh-CN -> primary subtag zh',
);
eq(
  resolveGladiaLanguage(' EN '),
  { kind: 'ok', code: 'en' },
  'gladia lang: trims + lowercases',
);
eq(
  resolveGladiaLanguage('haw'),
  { kind: 'ok', code: 'haw' },
  'gladia lang: 3-letter haw supported',
);
eq(
  resolveGladiaLanguage('yue'),
  { kind: 'unsupported', code: 'yue' },
  'gladia lang: Cantonese unsupported -> actionable error upstream',
);

// --- gladiaUtils: buildGladiaInitBody (explicit language sets language_config, auto omits it) ---
eq(
  buildGladiaInitBody({
    audioUrl: 'https://api.gladia.io/file/abc',
    model: 'solaria-1',
    language: 'zh',
  }),
  {
    audio_url: 'https://api.gladia.io/file/abc',
    model: 'solaria-1',
    language_config: { languages: ['zh'] },
  },
  'gladia init body: with language hint',
);
eq(
  buildGladiaInitBody({
    audioUrl: 'https://api.gladia.io/file/abc',
    model: 'solaria-3',
  }),
  { audio_url: 'https://api.gladia.io/file/abc', model: 'solaria-3' },
  'gladia init body: auto omits language_config',
);

// --- gladiaUtils: classifyGladiaStatus / isGladiaJobGone ---
eq(classifyGladiaStatus(401), 'auth', 'gladia status: 401 auth');
eq(classifyGladiaStatus(403), 'auth', 'gladia status: 403 auth');
eq(classifyGladiaStatus(429), 'retriable', 'gladia status: 429 retriable');
eq(classifyGladiaStatus(408), 'retriable', 'gladia status: 408 retriable');
eq(classifyGladiaStatus(503), 'retriable', 'gladia status: 5xx retriable');
eq(classifyGladiaStatus(400), 'fatal', 'gladia status: 400 fatal');
eq(classifyGladiaStatus(404), 'fatal', 'gladia status: 404 fatal (job gone)');
eq(isGladiaJobGone(404), true, 'gladia gone: 404');
eq(isGladiaJobGone(400), false, 'gladia gone: 400 is not gone');

// --- gladiaUtils: extractGladiaResult (empirical shape: latin words have leading space, punctuation inlined) ---
{
  const pollBody = {
    id: '3aeb5b54-a9f3-4dc9-b988-cfd94fba207c',
    status: 'done',
    result: {
      metadata: { audio_duration: 10.624, billing_time: 10.624 },
      transcription: {
        full_transcript: 'Speech recognition, Wide range of applications\u3002',
        languages: ['en'],
        utterances: [
          {
            start: 0.07,
            end: 1.09,
            language: 'en',
            text: 'Speech recognition,',
            words: [
              { word: 'Speech', start: 0.068, end: 0.348, confidence: 0.85 },
              {
                word: ' recognition,',
                start: 0.429,
                end: 1.09,
                confidence: 0.97,
              },
            ],
          },
          {
            start: 1.41,
            end: 2.4,
            language: 'zh',
            text: 'Wide range of applications\u3002',
            words: [
              { word: 'Application', start: 1.41, end: 1.9, confidence: 0.96 },
              { word: 'extensive\u3002', start: 1.95, end: 2.4, confidence: 0.98 },
            ],
          },
        ],
      },
    },
  };
  eq(
    extractGladiaResult(pollBody),
    {
      text: 'Speech recognition, Wide range of applications\u3002',
      words: [
        { word: 'Speech', start: 0.068, end: 0.348 },
        { word: 'recognition,', start: 0.429, end: 1.09 },
        { word: 'Application', start: 1.41, end: 1.9 },
        { word: 'extensive\u3002', start: 1.95, end: 2.4 },
      ],
      segments: [
        { start: 0.07, end: 1.09, text: 'Speech recognition,' },
        { start: 1.41, end: 2.4, text: 'Wide range of applications\u3002' },
      ],
      language: 'en',
      duration: 10.624,
    },
    'gladia extract: words trimmed (leading space), utterances -> segments',
  );
}
eq(
  extractGladiaResult({ status: 'done', result: {} }),
  {
    text: '',
    words: [],
    segments: [],
    language: undefined,
    duration: undefined,
  },
  'gladia extract: missing transcription -> safe empty',
);
eq(
  extractGladiaResult(undefined),
  {
    text: '',
    words: [],
    segments: [],
    language: undefined,
    duration: undefined,
  },
  'gladia extract: undefined -> safe empty',
);
{
  // Words with missing time or empty text are skipped; utterances with invalid time emit no segment.
  const broken = {
    result: {
      transcription: {
        full_transcript: 'x',
        languages: [],
        utterances: [
          {
            start: Number.NaN,
            end: 2,
            text: 'x',
            words: [
              { word: '  ', start: 0, end: 1 },
              { word: 'ok', start: 'bad', end: 1 },
              { word: 'kept', start: 0.5, end: 1 },
            ],
          },
        ],
      },
    },
  };
  eq(
    extractGladiaResult(broken),
    {
      text: 'x',
      words: [{ word: 'kept', start: 0.5, end: 1 }],
      segments: [],
      language: undefined,
      duration: undefined,
    },
    'gladia extract: invalid words/utterance times skipped safely',
  );
}

// --- transcribeGate / cloudProviderGate (async concurrency primitives; must run after sync cases) ---
import { acquireTranscribeSlot } from '../main/helpers/engines/transcribeGate';
import { getCloudProviderGate } from '../main/helpers/engines/cloudProviderGate';
import { isTaskCancelledError } from '../main/helpers/taskContext';

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAsyncConcurrencyTests(): Promise<void> {
  const previousWindow = (globalThis as any).window;
  try {
    let statusReads = 0;
    let installed = [PARAKEET_V3];
    let subtitleExists = true;
    (globalThis as any).window = {
      ipc: {
        invoke: async (channel: string, args?: { filePath: string }) => {
          if (channel === 'checkFileExists') {
            eq(
              args?.filePath,
              '/test.srt',
              'parakeet: verifies subtitle artifact',
            );
            return { exists: subtitleExists };
          }
          eq(
            channel,
            'getParakeetModelStatus',
            'parakeet: fresh model status IPC',
          );
          statusReads++;
          return {
            success: true,
            engineInstalled: true,
            vadInstalled: true,
            models: installed.map((id) => ({ id, installed: true })),
          };
        },
      },
    };
    const form = { transcriptionEngine: 'parakeet', model: PARAKEET_JA };
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      false,
      'parakeet: start/retry rejects deleted model',
    );
    installed = [PARAKEET_JA];
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      true,
      'parakeet: fresh status recognizes reinstalled model',
    );
    const beforeSkipped = statusReads;
    eq(
      await canStartParakeetTask([{ filePath: '/test.srt' }], false, form),
      true,
      'parakeet: translation only requires no model',
    );
    eq(
      await canStartParakeetTask(
        [{ filePath: '/test.mp4', providedSubtitlePath: '/test.srt' }],
        true,
        form,
      ),
      true,
      'parakeet: paired subtitles require no model',
    );
    eq(
      await canStartParakeetTask(
        [
          {
            filePath: '/test.mp4',
            extractSubtitle: 'done',
            srtFile: '/test.srt',
          },
        ],
        true,
        { ...form, model: '', dub: {} },
      ),
      true,
      'parakeet: downstream pipeline retry remains available',
    );
    eq(
      statusReads,
      beforeSkipped,
      'parakeet: skipped ASR does not query model status',
    );
    installed = [];
    subtitleExists = false;
    eq(
      await canStartParakeetTask(
        [{ filePath: '/test.mp4', providedSubtitlePath: '/test.srt' }],
        true,
        form,
      ),
      false,
      'parakeet: deleted paired subtitle requires installed model',
    );
    const completedAsr = {
      filePath: '/test.mp4',
      extractSubtitle: 'done',
      srtFile: '/test.srt',
    };
    eq(
      await canStartParakeetTask([completedAsr], true, {
        ...form,
        compose: {},
      }),
      false,
      'parakeet: deleted pipeline subtitle requires installed model',
    );
    subtitleExists = true;
    eq(
      await canStartParakeetTask(
        [{ ...completedAsr, embeddedSubtitle: true }],
        true,
        { ...form, compose: {}, useEmbeddedSubtitles: false },
      ),
      false,
      'parakeet: invalidated embedded subtitle requires installed model',
    );
    (globalThis as any).window.ipc.invoke = async () => {
      throw new Error('IPC unavailable');
    };
    eq(
      await canStartParakeetTask([{ filePath: '/test.wav' }], true, form),
      false,
      'parakeet: unavailable status cannot start',
    );
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
  }
  // Cancellable JSON request: redirected slow file request must still respect the same AbortSignal.
  {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('Location', '/slow-tree');
        res.end();
      }
      // /slow-tree intentionally never ends response; test must exit via abort.
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('test server did not expose a TCP port');
      }
      const abort = new AbortController();
      let fetchError: unknown = null;
      const pending = fetchJson(`http://127.0.0.1:${address.port}/redirect`, {
        signal: abort.signal,
        timeoutMs: 2_000,
        cancelMessage: 'Download cancelled',
      }).catch((error) => {
        fetchError = error;
        return null;
      });
      await sleepMs(20);
      abort.abort();
      await pending;
      eq(
        fetchError instanceof Error ? fetchError.message : String(fetchError),
        'Download cancelled',
        'qwen download: abort survives JSON redirect and cancels tree fetch',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // Unrestricted engines do not queue: repeated acquisitions before release resolve immediately.
  {
    const r1 = await acquireTranscribeSlot('builtin');
    const r2 = await acquireTranscribeSlot('cloud');
    const r3 = await acquireTranscribeSlot('localCli');
    eq(typeof r1, 'function', 'gate: builtin passes through');
    r1();
    r2();
    r3();
  }

  // Same-group mutual exclusion + FIFO: qwen queues while funasr holds lock; released in order.
  {
    const releaseA = await acquireTranscribeSlot('funasr');
    let bAcquired = false;
    let cAcquired = false;
    const pB = acquireTranscribeSlot('qwen').then((r) => {
      bAcquired = true;
      return r;
    });
    const pC = acquireTranscribeSlot('parakeet').then((r) => {
      cAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(
      [bAcquired, cAcquired],
      [false, false],
      'gate: sherpa group is mutually exclusive while held',
    );
    releaseA();
    const releaseB = await pB;
    await sleepMs(10);
    eq(cAcquired, false, 'gate: FIFO — third waiter still queued');
    releaseB();
    const releaseC = await pC;
    releaseC();
  }

  // Cross-group parallelism: pySidecar and sherpaWorker do not block each other.
  {
    const releaseFw = await acquireTranscribeSlot('fasterWhisper');
    let sherpaAcquired = false;
    const pSherpa = acquireTranscribeSlot('funasr').then((r) => {
      sherpaAcquired = true;
      return r;
    });
    await sleepMs(10);
    eq(sherpaAcquired, true, 'gate: different executor groups run in parallel');
    releaseFw();
    (await pSherpa)();
  }

  // Cancellable queueing: throws cancellation error on abort and leaves the queue.
  {
    const releaseA = await acquireTranscribeSlot('fasterWhisper');
    const abort = new AbortController();
    let bError: unknown = null;
    const pB = acquireTranscribeSlot('fasterWhisper', abort.signal).catch(
      (e) => {
        bError = e;
        return null;
      },
    );
    let cAcquired = false;
    const pC = acquireTranscribeSlot('fasterWhisper').then((r) => {
      cAcquired = true;
      return r;
    });
    abort.abort();
    await pB;
    eq(
      isTaskCancelledError(bError),
      true,
      'gate: queued waiter aborts with TaskCancelledError',
    );
    eq(cAcquired, false, 'gate: later waiter unaffected by aborted one');
    releaseA();
    (await pC)();
    // aborted signal Reject directly
    let immediateError: unknown = null;
    await acquireTranscribeSlot('fasterWhisper', abort.signal).catch((e) => {
      immediateError = e;
    });
    eq(
      isTaskCancelledError(immediateError),
      true,
      'gate: pre-aborted signal rejects immediately',
    );
  }

  // Transactional model dir commit: restores old dir on failure, replaces it on success.
  {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'model-atomic-'));
    const dest = nodePath.join(tmp, 'model');
    const missingStaged = nodePath.join(tmp, 'missing-stage');
    const rollbackBackup = nodePath.join(tmp, 'rollback-backup');
    fs.mkdirSync(dest);
    fs.writeFileSync(nodePath.join(dest, 'marker.txt'), 'old');
    let rollbackError: unknown = null;
    await commitStagedDirectory({
      stagedDir: missingStaged,
      destDir: dest,
      backupDir: rollbackBackup,
    }).catch((error) => {
      rollbackError = error;
    });
    eq(
      rollbackError instanceof Error,
      true,
      'atomic install: missing staging fails the commit',
    );
    eq(
      fs.readFileSync(nodePath.join(dest, 'marker.txt'), 'utf8'),
      'old',
      'atomic install: failed commit restores the existing model',
    );

    const staged = nodePath.join(tmp, 'valid-stage');
    const successBackup = nodePath.join(tmp, 'success-backup');
    fs.mkdirSync(staged);
    fs.writeFileSync(nodePath.join(staged, 'marker.txt'), 'new');
    await commitStagedDirectory({
      stagedDir: staged,
      destDir: dest,
      backupDir: successBackup,
    });
    eq(
      fs.readFileSync(nodePath.join(dest, 'marker.txt'), 'utf8'),
      'new',
      'atomic install: valid staging replaces the existing model',
    );
    eq(
      fs.existsSync(successBackup),
      false,
      'atomic install: successful commit removes the backup',
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Single-connection download: complete response succeeds; truncation, stall, and cancellation must all reject cleanly.
  {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'single-download-'));
    const server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Length': '5' });
        res.end('hello');
        return;
      }
      if (req.url === '/truncated') {
        res.writeHead(200, { 'Content-Length': '10' });
        res.end('short');
        return;
      }
      if (req.url === '/stall') {
        res.writeHead(200, { 'Content-Length': '5' });
        res.flushHeaders();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('test server did not expose a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const okPath = nodePath.join(tmp, 'ok.bin');
      await downloadFileSingle({
        url: `${base}/ok`,
        destPath: okPath,
        timeoutMs: 100,
      });
      eq(
        fs.readFileSync(okPath, 'utf8'),
        'hello',
        'single download: complete response closes successfully',
      );

      let truncatedError: unknown = null;
      await downloadFileSingle({
        url: `${base}/truncated`,
        destPath: nodePath.join(tmp, 'truncated.bin'),
        timeoutMs: 100,
      }).catch((error) => {
        truncatedError = error;
      });
      eq(
        truncatedError instanceof Error,
        true,
        'single download: truncated content-length is rejected',
      );

      let timeoutError: unknown = null;
      await downloadFileSingle({
        url: `${base}/stall`,
        destPath: nodePath.join(tmp, 'timeout.bin'),
        timeoutMs: 40,
      }).catch((error) => {
        timeoutError = error;
      });
      eq(
        String(timeoutError).includes('timed out'),
        true,
        'single download: stalled response hits the inactivity timeout',
      );

      const abort = new AbortController();
      let cancelError: unknown = null;
      const pending = downloadFileSingle({
        url: `${base}/stall`,
        destPath: nodePath.join(tmp, 'cancel.bin'),
        signal: abort.signal,
        timeoutMs: 1000,
      }).catch((error) => {
        cancelError = error;
      });
      setTimeout(() => abort.abort(), 20);
      await pending;
      eq(
        cancelError instanceof Error &&
          cancelError.message === SINGLE_DOWNLOAD_CANCELLED,
        true,
        'single download: abort rejects with the shared cancellation marker',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Cloud provider gate: concurrency cap is shared across calls
  {
    const gate = getCloudProviderGate('test-provider-a');
    gate.setLimits(2, 0);
    const r1 = await gate.acquire();
    const r2 = await gate.acquire();
    let thirdAcquired = false;
    const p3 = gate.acquire().then((r) => {
      thirdAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(thirdAcquired, false, 'cloud gate: concurrency cap holds third request');
    r1();
    const r3 = await p3;
    eq(thirdAcquired, true, 'cloud gate: slot handoff after release');
    r2();
    r3();
  }

  // Cloud provider gate: min interval between request starts >= interval (applies across calls)
  {
    const gate = getCloudProviderGate('test-provider-b');
    gate.setLimits(4, 100);
    const t0 = Date.now();
    (await gate.acquire())();
    (await gate.acquire())();
    const elapsed = Date.now() - t0;
    eq(
      elapsed >= 90,
      true,
      `cloud gate: rate interval enforced (elapsed=${elapsed}ms)`,
    );
  }

  // Cloud provider gate: cancel while waiting for slot; release is idempotent
  {
    const gate = getCloudProviderGate('test-provider-c');
    gate.setLimits(1, 0);
    const r1 = await gate.acquire();
    const abort = new AbortController();
    let err: unknown = null;
    const p2 = gate.acquire(abort.signal).catch((e) => {
      err = e;
      return null;
    });
    abort.abort();
    await p2;
    eq(
      isTaskCancelledError(err),
      true,
      'cloud gate: waiting acquire aborts with TaskCancelledError',
    );
    r1();
    r1(); // Idempotent: repeated release must not inflate count
    const r3 = await gate.acquire();
    let fourthAcquired = false;
    const p4 = gate.acquire().then((r) => {
      fourthAcquired = true;
      return r;
    });
    await sleepMs(20);
    eq(fourthAcquired, false, 'cloud gate: double release does not leak slots');
    r3();
    (await p4)();
  }

  // Cloud provider gate: increasing concurrency limit immediately drains queued waiters
  {
    const gate = getCloudProviderGate('test-provider-d');
    gate.setLimits(1, 0);
    const r1 = await gate.acquire();
    let secondAcquired = false;
    const p2 = gate.acquire().then((r) => {
      secondAcquired = true;
      return r;
    });
    await sleepMs(10);
    eq(secondAcquired, false, 'cloud gate: waiter queued at limit 1');
    gate.setLimits(2, 0);
    const r2 = await p2;
    eq(secondAcquired, true, 'cloud gate: raising limit drains waiters');
    r1();
    r2();
  }
}

function runRuntimeImportTests() {
  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-test-import-'),
  );

  try {
    // 1. normalizeStagingLayout: Expand one-layer nested directory
    {
      const dir = nodePath.join(tmpRoot, 'nested-layout');
      const inner = nodePath.join(dir, 'bundle');
      fs.mkdirSync(nodePath.join(inner, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(inner, 'main.py'), '# main');
      fs.writeFileSync(nodePath.join(inner, 'manifest.json'), '{}');

      normalizeStagingLayout(dir);
      eq(
        fs.existsSync(nodePath.join(dir, 'main.py')),
        true,
        'import layout: unwraps single nested dir into staging root',
      );
      eq(
        fs.existsSync(nodePath.join(dir, 'site-packages')),
        true,
        'import layout: unwrapped site-packages exists at staging root',
      );
      eq(
        fs.existsSync(inner),
        false,
        'import layout: inner wrapper dir removed after unwrap',
      );
    }

    // 2. verifyRuntimeCompatibility: normal match Windows CPU
    {
      const dir = nodePath.join(tmpRoot, 'win-cpu');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
          engineVersion: '0.4.0',
          protocolVersion: 1,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: windows cpu on windows passes');
      eq(res.variant, 'cpu', 'verify import: correctly identifies cpu variant');
      eq(
        res.pkgManifest?.engineVersion,
        '0.4.0',
        'verify import: reads manifest',
      );
    }

    // 3. verifyRuntimeCompatibility: normal match Windows CUDA
    {
      const dir = nodePath.join(tmpRoot, 'win-cuda');
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cuda',
          engineVersion: '0.4.0',
          protocolVersion: 1,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: windows cuda on windows passes');
      eq(
        res.variant,
        'cuda',
        'verify import: correctly identifies cuda variant',
      );
    }

    // 4. verifyRuntimeCompatibility: Infer cuda from site-packages/nvidia when manifest is absent
    {
      const dir = nodePath.join(tmpRoot, 'infer-cuda');
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, true, 'verify import: infer cuda when nvidia dir present');
      eq(res.variant, 'cuda', 'verify import: variant inferred as cuda');
    }

    // 5. verifyRuntimeCompatibility: Platform mismatch guard (e.g. Windows package picked on macOS)
    {
      const dir = nodePath.join(tmpRoot, 'platform-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
      });
      eq(res.ok, false, 'verify import: rejects platform mismatch');
      eq(
        res.error?.includes('does not match'),
        true,
        'verify import: friendly error message on platform mismatch',
      );
    }

    // 6. verifyRuntimeCompatibility: Interpreter binary type guard (only bin/python3 present on Windows)
    {
      const dir = nodePath.join(tmpRoot, 'exe-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'bin', 'python3'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, false, 'verify import: rejects unix binary on windows');
      eq(
        res.error?.includes('macOS/Linux'),
        true,
        'verify import: friendly error on wrong os binary',
      );
    }

    // 7. verifyRuntimeCompatibility: macOS does not support CUDA
    {
      const dir = nodePath.join(tmpRoot, 'macos-cuda');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(dir, 'bin', 'python3'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
      });
      eq(res.ok, false, 'verify import: rejects cuda on macos');
      eq(
        res.error?.includes('does not support the CUDA'),
        true,
        'verify import: friendly error for cuda on macos',
      );
    }

    // 8. verifyRuntimeCompatibility: Rejects incompatible future protocol version
    {
      const dir = nodePath.join(tmpRoot, 'protocol-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({
          platform: 'windows-x64',
          variant: 'cpu',
          protocolVersion: 999,
        }),
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(res.ok, false, 'verify import: rejects future unsupported protocol');
      eq(
        res.error?.includes('protocol version'),
        true,
        'verify import: mentions protocol version in error',
      );
    }

    // 9. buildImportedManifest retains and populates fields
    {
      const manifest = buildImportedManifest({
        pkgManifest: {
          version: 'latest',
          platform: 'windows-x64',
          sha256: '',
          installedAt: '',
          engineVersion: '0.4.0',
          protocolVersion: 1,
          gitSha: 'abcdef1',
          builtAt: '2026-09-15T00:00:00Z',
          variant: 'cuda',
        },
        currentPlatform: 'windows-x64',
        variant: 'cuda',
        sha256: 'computed-sha256-hash',
      });
      eq(manifest.platform, 'windows-x64', 'manifest: platform set');
      eq(manifest.variant, 'cuda', 'manifest: variant set to cuda');
      eq(manifest.engineVersion, '0.4.0', 'manifest: engineVersion retained');
      eq(manifest.sha256, 'computed-sha256-hash', 'manifest: sha256 assigned');
      eq(manifest.protocolVersion, 1, 'manifest: protocolVersion retained');
      eq(manifest.gitSha, 'abcdef1', 'manifest: gitSha retained');
      eq(manifest.engineId, 'faster-whisper', 'manifest: engineId default');
    }

    // 10. Real .tar.gz archive packing, extraction, and verification (verifies manifest.json reading inside bundle)
    {
      const packDir = nodePath.join(tmpRoot, 'source-to-pack');
      fs.mkdirSync(nodePath.join(packDir, 'site-packages', 'nvidia'), {
        recursive: true,
      });
      fs.writeFileSync(nodePath.join(packDir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(packDir, 'main.py'), '# python main');
      fs.writeFileSync(
        nodePath.join(packDir, 'manifest.json'),
        JSON.stringify({
          version: 'latest',
          engineVersion: '0.4.0',
          protocolVersion: 1,
          pythonAbi: 'cp312',
          platform: 'windows-x64',
          variant: 'cuda',
        }),
      );

      const tarPath = nodePath.join(tmpRoot, 'archive.tar.gz');
      tar.create(
        {
          gzip: true,
          file: tarPath,
          sync: true,
          cwd: packDir,
        },
        ['.'],
      );

      const unpackDir = nodePath.join(tmpRoot, 'unpacked-staging');
      fs.mkdirSync(unpackDir, { recursive: true });
      tar.extract({
        file: tarPath,
        cwd: unpackDir,
        sync: true,
      });

      normalizeStagingLayout(unpackDir);
      const res = verifyRuntimeCompatibility({
        stagingDir: unpackDir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });

      eq(res.ok, true, 'tar.gz import: archive extracted and verified');
      eq(res.variant, 'cuda', 'tar.gz import: bundles cuda variant correctly');
      eq(
        res.pkgManifest?.engineVersion,
        '0.4.0',
        'tar.gz import: manifest unpacked',
      );
    }

    // 11. detectBinaryArch: identify Mach-O, ELF, PE Head structure
    {
      const binDir = nodePath.join(tmpRoot, 'binary-arch-tests');
      fs.mkdirSync(binDir, { recursive: true });

      // Mach-O x64
      const machOX64 = nodePath.join(binDir, 'macho-x64');
      const b1 = Buffer.alloc(32);
      b1[0] = 0xcf;
      b1[1] = 0xfa;
      b1[2] = 0xed;
      b1[3] = 0xfe;
      b1.writeUInt32LE(0x01000007, 4);
      fs.writeFileSync(machOX64, b1);
      eq(detectBinaryArch(machOX64), 'x64', 'detectBinaryArch: mach-o x64');

      // Mach-O arm64
      const machOArm64 = nodePath.join(binDir, 'macho-arm64');
      const b2 = Buffer.alloc(32);
      b2[0] = 0xcf;
      b2[1] = 0xfa;
      b2[2] = 0xed;
      b2[3] = 0xfe;
      b2.writeUInt32LE(0x0100000c, 4);
      fs.writeFileSync(machOArm64, b2);
      eq(
        detectBinaryArch(machOArm64),
        'arm64',
        'detectBinaryArch: mach-o arm64',
      );

      // Mach-O Universal
      const machOFat = nodePath.join(binDir, 'macho-fat');
      const b3 = Buffer.alloc(32);
      b3[0] = 0xca;
      b3[1] = 0xfe;
      b3[2] = 0xba;
      b3[3] = 0xbe;
      fs.writeFileSync(machOFat, b3);
      eq(
        detectBinaryArch(machOFat),
        'universal',
        'detectBinaryArch: mach-o universal',
      );

      // ELF x64
      const elfX64 = nodePath.join(binDir, 'elf-x64');
      const b4 = Buffer.alloc(32);
      b4[0] = 0x7f;
      b4[1] = 0x45;
      b4[2] = 0x4c;
      b4[3] = 0x46;
      b4.writeUInt16LE(0x3e, 18);
      fs.writeFileSync(elfX64, b4);
      eq(detectBinaryArch(elfX64), 'x64', 'detectBinaryArch: elf x64');

      // ELF arm64
      const elfArm64 = nodePath.join(binDir, 'elf-arm64');
      const b5 = Buffer.alloc(32);
      b5[0] = 0x7f;
      b5[1] = 0x45;
      b5[2] = 0x4c;
      b5[3] = 0x46;
      b5.writeUInt16LE(0xb7, 18);
      fs.writeFileSync(elfArm64, b5);
      eq(detectBinaryArch(elfArm64), 'arm64', 'detectBinaryArch: elf arm64');

      // PE x64
      const peX64 = nodePath.join(binDir, 'pe-x64.exe');
      const b6 = Buffer.alloc(128);
      b6[0] = 0x4d;
      b6[1] = 0x5a;
      b6.writeUInt32LE(0x40, 0x3c);
      b6[0x40] = 0x50;
      b6[0x41] = 0x45;
      b6[0x42] = 0;
      b6[0x43] = 0;
      b6.writeUInt16LE(0x8664, 0x44);
      fs.writeFileSync(peX64, b6);
      eq(detectBinaryArch(peX64), 'x64', 'detectBinaryArch: pe x64');
    }

    // 12. verifyRuntimeCompatibility: Cross-architecture guard (macOS arm64 rejects x64 interpreter)
    {
      const dir = nodePath.join(tmpRoot, 'arch-mismatch');
      fs.mkdirSync(nodePath.join(dir, 'bin'), { recursive: true });
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');

      const x64Bin = nodePath.join(dir, 'bin', 'python3');
      const buf = Buffer.alloc(32);
      buf[0] = 0xcf;
      buf[1] = 0xfa;
      buf[2] = 0xed;
      buf[3] = 0xfe;
      buf.writeUInt32LE(0x01000007, 4); // x86_64
      fs.writeFileSync(x64Bin, buf);

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'macos-arm64',
        currentOs: 'darwin',
        currentArch: 'arm64',
      });
      eq(res.ok, false, 'verify import: rejects arch mismatch on unix');
      eq(
        res.error?.includes('architecture'),
        true,
        'verify import: error message mentions architecture',
      );
    }

    // 13. extractEmbeddedPythonVersion & dynamic fallback
    {
      const dir = nodePath.join(tmpRoot, 'version-extract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        nodePath.join(dir, '_version.py'),
        'ENGINE_VERSION = "0.9.8"\nPROTOCOL_VERSION = 1\n',
      );

      const parsed = extractEmbeddedPythonVersion(dir);
      eq(parsed.engineVersion, '0.9.8', 'version extract: engineVersion');
      eq(parsed.protocolVersion, 1, 'version extract: protocolVersion');

      const manifest = buildImportedManifest({
        pkgManifest: null,
        currentPlatform: 'windows-x64',
        variant: 'cpu',
        stagingDir: dir,
      });
      eq(
        manifest.engineVersion,
        '0.9.8',
        'buildImportedManifest: uses embedded version dynamically',
      );
    }

    // 14. Future protocol version in _version.py is rejected even without manifest.json
    {
      const dir = nodePath.join(tmpRoot, 'embedded-proto-reject');
      fs.mkdirSync(nodePath.join(dir, 'site-packages'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, 'python.exe'), '');
      fs.writeFileSync(nodePath.join(dir, 'main.py'), '');
      fs.writeFileSync(
        nodePath.join(dir, '_version.py'),
        'ENGINE_VERSION = "2.0.0"\nPROTOCOL_VERSION = 99\n',
      );

      const res = verifyRuntimeCompatibility({
        stagingDir: dir,
        currentPlatform: 'windows-x64',
        currentOs: 'win32',
      });
      eq(
        res.ok,
        false,
        'verify import: rejects future protocol in _version.py',
      );
      eq(
        res.error?.includes('protocol version'),
        true,
        'verify import: mentions protocol error from _version.py',
      );
    }

    // 15. readEngineManifestFromDir
    {
      const dir = nodePath.join(tmpRoot, 'read-manifest-test');
      fs.mkdirSync(dir, { recursive: true });
      eq(
        readEngineManifestFromDir(dir),
        null,
        'readEngineManifestFromDir: null when missing',
      );

      fs.writeFileSync(
        nodePath.join(dir, 'manifest.json'),
        JSON.stringify({ engineVersion: '1.2.3', variant: 'cuda' }),
      );
      const m = readEngineManifestFromDir(dir);
      eq(m?.engineVersion, '1.2.3', 'readEngineManifestFromDir: reads version');
      eq(m?.variant, 'cuda', 'readEngineManifestFromDir: reads variant');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Windows non-ASCII paths: sherpa-onnx C++ narrow-char API opens files, so on
// non-UTF-8 system code pages a Chinese path appears "missing" (root cause of `vad is nullptr`).
// Bundled small models (silero VAD / gtcrn) are copied to an ASCII-only dir first.
// ---------------------------------------------------------------------------
import {
  ensureNativeSafeModelPath,
  hasNonAscii,
  needsNativeSafe,
  resetNativeSafePathCacheForTest,
  stageBundledModel,
  stagingBaseDirs,
} from '../main/helpers/sherpaOnnx/nativeSafePath';

function runNativeSafePathTests(): void {
  // 1. hasNonAscii: strict non-ASCII check; spaces / punctuation / DEL do not trigger it
  eq(hasNonAscii(''), false, 'hasNonAscii: empty string');
  eq(
    hasNonAscii('C:\\Users\\bob smith\\AppData\\Roaming\\SmartSub'),
    false,
    'hasNonAscii: ASCII path with space',
  );
  eq(hasNonAscii('C:\\Users\\\u5f20\u4e09\\x.wav'), true, 'hasNonAscii: CJK');
  eq(hasNonAscii('C:\\Users\\José\\x.wav'), true, 'hasNonAscii: Latin-1');
  eq(hasNonAscii('/tmp/😀/x.wav'), true, 'hasNonAscii: astral emoji');
  eq(hasNonAscii('\u007f'), false, 'hasNonAscii: DEL is still ASCII');
  eq(hasNonAscii('\u0080'), true, 'hasNonAscii: first non-ASCII code point');

  // 2. needsNativeSafe: only intervenes on Windows when path contains non-ASCII chars
  eq(
    needsNativeSafe('C:\\Users\\\u5f20\u4e09\\m.onnx', 'win32'),
    true,
    'needsNativeSafe: win32 + CJK',
  );
  eq(
    needsNativeSafe('C:\\Users\\bob\\m.onnx', 'win32'),
    false,
    'needsNativeSafe: win32 + ASCII',
  );
  eq(
    needsNativeSafe('/Users/\u5f20\u4e09/m.onnx', 'darwin'),
    false,
    'needsNativeSafe: darwin + CJK is untouched',
  );
  eq(
    needsNativeSafe('/home/\u5f20\u4e09/m.onnx', 'linux'),
    false,
    'needsNativeSafe: linux + CJK is untouched',
  );

  // 3. stagingBaseDirs: fixed candidate order; non-ASCII candidates are dropped
  const winEnv = {
    ProgramData: 'C:\\ProgramData',
    PUBLIC: 'C:\\Users\\Public',
    SystemDrive: 'C:',
  };
  const asciiUserData = 'C:\\Users\\bob\\AppData\\Roaming\\VideoDubbing';
  const expectedAll = [
    nodePath.join(asciiUserData, 'native-models'),
    nodePath.join('C:\\ProgramData', 'VideoDubbing', 'native-models'),
    nodePath.join('C:\\Users\\Public', 'VideoDubbing', 'native-models'),
    nodePath.join('C:', 'VideoDubbing', 'native-models'),
  ];
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: asciiUserData,
      env: winEnv,
    }),
    expectedAll,
    'stagingBaseDirs: userData first, then ProgramData / Public / SystemDrive',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: 'C:\\Users\\\u5f20\u4e09\\AppData\\Roaming\\VideoDubbing',
      env: winEnv,
    }),
    expectedAll.slice(1),
    'stagingBaseDirs: a CJK userData directory is dropped',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: asciiUserData,
      env: { ...winEnv, ProgramData: 'D:\\\u6570\u636e' },
    }),
    [expectedAll[0], expectedAll[2], expectedAll[3]],
    'stagingBaseDirs: a CJK ProgramData is dropped',
  );
  eq(
    stagingBaseDirs({ platform: 'win32', env: { SystemDrive: 'C:' } }),
    [expectedAll[3]],
    'stagingBaseDirs: missing env vars / userData are skipped',
  );
  eq(
    stagingBaseDirs({
      platform: 'win32',
      userDataDir: nodePath.join('C:\\ProgramData', 'VideoDubbing'),
      env: { ProgramData: 'C:\\ProgramData' },
    }),
    [nodePath.join('C:\\ProgramData', 'VideoDubbing', 'native-models')],
    'stagingBaseDirs: duplicate candidates are collapsed',
  );
  eq(
    stagingBaseDirs({
      platform: 'darwin',
      userDataDir: asciiUserData,
      env: winEnv,
    }),
    [],
    'stagingBaseDirs: nothing to stage to on non-Windows',
  );

  // 4. stageBundledModel: real filesystem (creates Chinese dir via JS fs, runnable on all platforms)
  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-native-safe-'),
  );
  try {
    const cjkDir = nodePath.join(tmpRoot, '\u4e2d\u6587\u7528\u6237-test');
    fs.mkdirSync(cjkDir, { recursive: true });
    const model = nodePath.join(cjkDir, 'silero_vad.onnx');
    const modelBytes = Buffer.from(
      Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff),
    );
    fs.writeFileSync(model, modelBytes);

    const baseA = nodePath.join(tmpRoot, 'stage-a');
    const baseB = nodePath.join(tmpRoot, 'stage-b');
    const logs: Array<{ message: string; level: string }> = [];
    const log = (message: string, level: string) =>
      logs.push({ message, level });
    const opts = { platform: 'win32' as const, baseDirs: [baseA, baseB], log };

    // 4a. ASCII source path and non-Windows platforms: returned untouched, no dir created
    const asciiModel = nodePath.join(tmpRoot, 'plain.onnx');
    fs.writeFileSync(asciiModel, modelBytes);
    eq(
      ensureNativeSafeModelPath(asciiModel, opts),
      asciiModel,
      'ensureNativeSafeModelPath: ASCII path is returned untouched',
    );
    eq(
      ensureNativeSafeModelPath(model, { ...opts, platform: 'darwin' }),
      model,
      'ensureNativeSafeModelPath: non-Windows is returned untouched',
    );
    eq(
      ensureNativeSafeModelPath('', opts),
      '',
      'ensureNativeSafeModelPath: empty path is returned untouched',
    );
    eq(
      fs.existsSync(baseA),
      false,
      'ensureNativeSafeModelPath: nothing is staged when not needed',
    );

    // 4b. First stage: copied to <base>/<hash16>/<name>, identical content, no leftover tmp file
    resetNativeSafePathCacheForTest();
    const staged = ensureNativeSafeModelPath(model, opts);
    eq(
      nodePath.dirname(nodePath.dirname(staged)),
      baseA,
      'stageBundledModel: lands under the first base directory',
    );
    eq(
      /^[0-9a-f]{16}$/.test(nodePath.basename(nodePath.dirname(staged))),
      true,
      'stageBundledModel: content-addressed directory name',
    );
    eq(
      nodePath.basename(staged),
      'silero_vad.onnx',
      'stageBundledModel: keeps the ASCII file name',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: staged copy has identical content',
    );
    eq(
      fs.readdirSync(nodePath.dirname(staged)),
      ['silero_vad.onnx'],
      'stageBundledModel: no temporary files are left behind',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'stageBundledModel: logs the staging once',
    );

    // 4c. Repeated call in same process: uses cache, does not log again
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: cached within the process',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'stageBundledModel: cached call does not log again',
    );

    // 4d. Fresh process (cleared cache): intact copy is not rewritten
    fs.utimesSync(staged, 1000, 1000);
    const mtimeBefore = fs.statSync(staged).mtimeMs;
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: idempotent across processes (same path)',
    );
    eq(
      fs.statSync(staged).mtimeMs,
      mtimeBefore,
      'stageBundledModel: an intact copy is not rewritten',
    );

    // 4e. Tampered (same size) / truncated / deleted copy: rebuilt to correct content
    fs.writeFileSync(staged, Buffer.alloc(modelBytes.length, 0x41));
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: tampered copy -> same path',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: tampered copy is rebuilt',
    );
    fs.writeFileSync(staged, modelBytes.subarray(0, 100));
    resetNativeSafePathCacheForTest();
    ensureNativeSafeModelPath(model, opts);
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: truncated copy is rebuilt',
    );
    fs.rmSync(staged);
    eq(
      ensureNativeSafeModelPath(model, opts),
      staged,
      'stageBundledModel: deleted copy is re-staged even when cached',
    );
    eq(
      fs.readFileSync(staged).equals(modelBytes),
      true,
      'stageBundledModel: deleted copy is restored',
    );

    // 4f. Different content, same filename: lands in distinct dir (content-addressed, so model updates won't hit stale copy)
    const model2Dir = nodePath.join(tmpRoot, '\u53e6\u4e00\u4e2a\u76ee\u5f55');
    fs.mkdirSync(model2Dir, { recursive: true });
    const model2 = nodePath.join(model2Dir, 'silero_vad.onnx');
    fs.writeFileSync(model2, Buffer.concat([modelBytes, Buffer.from('v2')]));
    const staged2 = ensureNativeSafeModelPath(model2, opts);
    eq(
      staged2 === staged,
      false,
      'stageBundledModel: different content maps to a different directory',
    );

    // 4g. Preferred base dir unusable (regular file blocks path): falls back to next candidate
    resetNativeSafePathCacheForTest();
    const blocker = nodePath.join(tmpRoot, 'blocked-base');
    fs.writeFileSync(blocker, 'not a directory');
    const fallback = ensureNativeSafeModelPath(model, {
      ...opts,
      baseDirs: [blocker, baseB],
    });
    eq(
      nodePath.dirname(nodePath.dirname(fallback)),
      baseB,
      'stageBundledModel: falls back to the next base directory',
    );
    eq(
      fs.readFileSync(fallback).equals(modelBytes),
      true,
      'stageBundledModel: fallback copy has identical content',
    );

    // 4h. All candidates fail: returns original path with warning (no worse than before fix)
    resetNativeSafePathCacheForTest();
    logs.length = 0;
    eq(
      ensureNativeSafeModelPath(model, { ...opts, baseDirs: [blocker] }),
      model,
      'stageBundledModel: every base failed -> original path',
    );
    eq(
      logs.some((l) => l.level === 'warning' && l.message.includes(model)),
      true,
      'stageBundledModel: every base failed -> warning mentions the model',
    );
    resetNativeSafePathCacheForTest();
    eq(
      ensureNativeSafeModelPath(model, { ...opts, baseDirs: [] }),
      model,
      'stageBundledModel: no candidate directory -> original path',
    );

    // 4i. Source missing / oversized: does not throw; hands original path to native lib to report error
    resetNativeSafePathCacheForTest();
    const missing = nodePath.join(cjkDir, 'missing.onnx');
    eq(
      ensureNativeSafeModelPath(missing, opts),
      missing,
      'stageBundledModel: missing source -> original path',
    );
    eq(
      ensureNativeSafeModelPath(model, { ...opts, maxBytes: 16 }),
      model,
      'stageBundledModel: oversized source is never staged',
    );

    // 4j. Non-ASCII filename is sanitized to ASCII while preserving extension
    const cjkNamed = nodePath.join(cjkDir, '\u6a21\u578b.onnx');
    fs.writeFileSync(cjkNamed, modelBytes);
    resetNativeSafePathCacheForTest();
    const stagedNamed = stageBundledModel(cjkNamed, opts);
    eq(
      hasNonAscii(nodePath.basename(stagedNamed)),
      false,
      'stageBundledModel: file name is made ASCII',
    );
    eq(
      nodePath.extname(stagedNamed),
      '.onnx',
      'stageBundledModel: extension is preserved',
    );
    eq(
      fs.readFileSync(stagedNamed).equals(modelBytes),
      true,
      'stageBundledModel: renamed copy has identical content',
    );
  } finally {
    resetNativeSafePathCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runNativeSafePathTests();

// ---------------------------------------------------------------------------
// Built-in whisper.cpp with non-ASCII audio paths on Windows:
// addon uses miniaudio narrow-char API to decode files and only logs
// `failed to read audio file`, returning 0 segments silently ("succeeds").
// Bypass by decoding in JS and feeding pcmf32 (Float32Array) to addon.
// ---------------------------------------------------------------------------
import {
  PCM_INPUT_CHUNK_PLAN,
  adaptWhisperAudioInput,
  needsPcmInput,
  readPcm16Wav,
} from '../main/helpers/engines/whisperAudioInput';

function runWhisperAudioInputTests(): void {
  const wavBytes = (
    samples: number[],
    opts: {
      sampleRate?: number;
      channels?: number;
      format?: number;
      bits?: number;
      listChunk?: boolean;
      declaredDataBytes?: number;
    } = {},
  ): Buffer => {
    const {
      sampleRate = 16000,
      channels = 1,
      format = 1,
      bits = 16,
      listChunk = false,
      declaredDataBytes,
    } = opts;
    const data = Buffer.alloc(samples.length * (bits / 8));
    samples.forEach((value, i) => {
      if (bits === 16) data.writeInt16LE(value, i * 2);
      else if (bits === 8) data.writeUInt8(value, i);
      else data.writeFloatLE(value, i * 4);
    });
    const blockAlign = (channels * bits) / 8;
    const fmt = Buffer.alloc(24);
    fmt.write('fmt ', 0, 'ascii');
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(format, 8);
    fmt.writeUInt16LE(channels, 10);
    fmt.writeUInt32LE(sampleRate, 12);
    fmt.writeUInt32LE(sampleRate * blockAlign, 16);
    fmt.writeUInt16LE(blockAlign, 20);
    fmt.writeUInt16LE(bits, 22);
    // Odd-length LIST chunk (7 bytes + 1 padding byte), used to verify block alignment
    const list = listChunk
      ? Buffer.concat([
          Buffer.from('LIST', 'ascii'),
          Buffer.from([7, 0, 0, 0]),
          Buffer.from('INFOabc', 'ascii'),
          Buffer.alloc(1),
        ])
      : Buffer.alloc(0);
    const dataHead = Buffer.alloc(8);
    dataHead.write('data', 0, 'ascii');
    dataHead.writeUInt32LE(declaredDataBytes ?? data.length, 4);
    const body = Buffer.concat([
      Buffer.from('WAVE', 'ascii'),
      fmt,
      list,
      dataHead,
      data,
    ]);
    const riffHead = Buffer.alloc(8);
    riffHead.write('RIFF', 0, 'ascii');
    riffHead.writeUInt32LE(body.length, 4);
    return Buffer.concat([riffHead, body]);
  };

  // 1. needsPcmInput: same criteria as paths unopenable by native library
  eq(
    needsPcmInput('C:\\Users\\\u5f20\u4e09\\t.wav', 'win32'),
    true,
    'needsPcmInput: win32 + CJK',
  );
  eq(
    needsPcmInput('C:\\Users\\bob\\t.wav', 'win32'),
    false,
    'needsPcmInput: win32 + ASCII',
  );
  eq(
    needsPcmInput('/Users/\u5f20\u4e09/t.wav', 'darwin'),
    false,
    'needsPcmInput: darwin + CJK',
  );
  eq(needsPcmInput('', 'win32'), false, 'needsPcmInput: empty path');
  for (const [length, expected] of [
    [259, false],
    [260, true],
    [262, true],
    [320, true],
  ] as const) {
    const file = 'C:\\' + 'a'.repeat(length - 7) + '.wav';
    eq(
      needsPcmInput(file, 'win32'),
      expected,
      `needsPcmInput: Windows ASCII path of ${length} characters`,
    );
    eq(
      needsPcmInput(file, 'darwin'),
      false,
      `needsPcmInput: macOS path of ${length} characters`,
    );
    eq(
      needsPcmInput(file, 'linux'),
      false,
      `needsPcmInput: Linux path of ${length} characters`,
    );
  }
  eq(
    needsPcmInput(undefined as unknown as string, 'win32'),
    false,
    'needsPcmInput: missing path',
  );

  // 2. Chunk plan: fallback path lowers max single-pass duration from 4h to 1h
  eq(
    planEvenChunkTargets(3600, PCM_INPUT_CHUNK_PLAN).length,
    0,
    'PCM chunk plan: 1h stays single pass',
  );
  eq(
    planEvenChunkTargets(3601, PCM_INPUT_CHUNK_PLAN).length,
    2,
    'PCM chunk plan: just over 1h -> 3 chunks of <= 30 min',
  );
  eq(
    planEvenChunkTargets(7200, PCM_INPUT_CHUNK_PLAN).length,
    3,
    'PCM chunk plan: 2h -> 4 chunks',
  );
  eq(
    planEvenChunkTargets(7200).length,
    0,
    'default chunk plan is untouched (2h is still a single pass)',
  );

  const tmpRoot = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), 'smartsub-whisper-pcm-'),
  );
  try {
    const cjkDir = nodePath.join(tmpRoot, '\u4e2d\u6587\u7528\u6237-test');
    fs.mkdirSync(cjkDir, { recursive: true });

    // 3. readPcm16Wav: same normalization as sherpa wav-io (/32768, first channel only)
    const mono = nodePath.join(cjkDir, 'mono.wav');
    fs.writeFileSync(mono, wavBytes([0, 16384, -16384, 32767, -32768]));
    const monoPcm = readPcm16Wav(mono);
    eq(monoPcm?.sampleRate, 16000, 'readPcm16Wav: sample rate');
    eq(
      monoPcm?.samples instanceof Float32Array,
      true,
      'readPcm16Wav: returns a Float32Array',
    );
    eq(
      Array.from(monoPcm?.samples ?? []),
      [0, 0.5, -0.5, 32767 / 32768, -1],
      'readPcm16Wav: 16-bit PCM is normalised by 32768',
    );

    const stereo = nodePath.join(cjkDir, 'stereo.wav');
    fs.writeFileSync(
      stereo,
      wavBytes([16384, -16384, 8192, -8192], { channels: 2 }),
    );
    eq(
      Array.from(readPcm16Wav(stereo)?.samples ?? []),
      [0.5, 0.25],
      'readPcm16Wav: keeps the first channel only',
    );

    const withList = nodePath.join(cjkDir, 'list.wav');
    fs.writeFileSync(withList, wavBytes([16384, -16384], { listChunk: true }));
    eq(
      Array.from(readPcm16Wav(withList)?.samples ?? []),
      [0.5, -0.5],
      'readPcm16Wav: skips an odd-sized LIST chunk',
    );

    const streamed = nodePath.join(cjkDir, 'streamed.wav');
    fs.writeFileSync(
      streamed,
      wavBytes([100, 200, 300], { declaredDataBytes: 0xffffffff }),
    );
    eq(
      readPcm16Wav(streamed)?.samples.length,
      3,
      'readPcm16Wav: an over-declared data size falls back to the file size',
    );

    const rate44k = nodePath.join(cjkDir, '44k.wav');
    fs.writeFileSync(rate44k, wavBytes([1, 2, 3], { sampleRate: 44100 }));
    eq(
      readPcm16Wav(rate44k)?.sampleRate,
      44100,
      'readPcm16Wav: reports the real sample rate',
    );

    const float = nodePath.join(cjkDir, 'float.wav');
    fs.writeFileSync(float, wavBytes([0.25], { format: 3, bits: 32 }));
    eq(readPcm16Wav(float), null, 'readPcm16Wav: float wav -> null');
    const eightBit = nodePath.join(cjkDir, '8bit.wav');
    fs.writeFileSync(eightBit, wavBytes([128], { bits: 8 }));
    eq(readPcm16Wav(eightBit), null, 'readPcm16Wav: 8-bit wav -> null');
    const garbage = nodePath.join(cjkDir, 'garbage.wav');
    fs.writeFileSync(garbage, 'definitely not a wav file');
    eq(readPcm16Wav(garbage), null, 'readPcm16Wav: not a RIFF file -> null');
    eq(
      readPcm16Wav(nodePath.join(cjkDir, 'missing.wav')),
      null,
      'readPcm16Wav: unreadable file -> null',
    );

    // 4. adaptWhisperAudioInput: only swaps fname_inp / pcmf32, leaves other params untouched
    const abort = new AbortController();
    const baseParams = {
      language: 'en',
      model: 'ggml-tiny.bin',
      fname_inp: mono,
      use_gpu: false,
      signal: abort.signal,
      progress_callback: () => undefined,
    };
    const logs: Array<{ message: string; level: string }> = [];
    const log = (message: string, level: string) =>
      logs.push({ message, level });

    const adapted = adaptWhisperAudioInput(baseParams, {
      platform: 'win32',
      log,
    }) as typeof baseParams & { pcmf32?: Float32Array };
    eq(adapted.fname_inp, '', 'adapt: fname_inp becomes an empty string');
    eq(
      Array.from(adapted.pcmf32 ?? []),
      [0, 0.5, -0.5, 32767 / 32768, -1],
      'adapt: pcmf32 carries the decoded audio',
    );
    eq(
      adapted.signal === abort.signal &&
        adapted.progress_callback === baseParams.progress_callback &&
        adapted.language === 'en' &&
        adapted.model === 'ggml-tiny.bin' &&
        adapted.use_gpu === false,
      true,
      'adapt: every other parameter is preserved',
    );
    eq(baseParams.fname_inp, mono, 'adapt: the input object is not mutated');
    const longDirectory = nodePath.join(
      tmpRoot,
      'a'.repeat(80),
      'b'.repeat(80),
      'c'.repeat(80),
    );
    fs.mkdirSync(longDirectory, { recursive: true });
    const longFile = nodePath.join(longDirectory, 'tempAudioFile.wav');
    fs.writeFileSync(longFile, wavBytes([0, 16384, -16384]));
    const longParams = { ...baseParams, fname_inp: longFile };
    const longAdapted = adaptWhisperAudioInput(longParams, {
      platform: 'win32',
    });
    eq(longAdapted.fname_inp, '', 'adapt: long ASCII path uses PCM input');
    eq(
      Array.from((longAdapted.pcmf32 as Float32Array) ?? []),
      [0, 0.5, -0.5],
      'adapt: long path preserves audio samples',
    );
    eq(
      longParams.fname_inp,
      longFile,
      'adapt: long path input object is not mutated',
    );
    eq(
      logs.filter((l) => l.level === 'info').length,
      1,
      'adapt: logs once that the PCM buffer is used',
    );

    // Not needed / not applicable: returns original object untouched
    const asciiParams = {
      ...baseParams,
      fname_inp: nodePath.join(tmpRoot, 'a.wav'),
    };
    fs.writeFileSync(asciiParams.fname_inp, wavBytes([1, 2, 3]));
    eq(
      adaptWhisperAudioInput(asciiParams, { platform: 'win32', log }) ===
        asciiParams,
      true,
      'adapt: ASCII path -> untouched',
    );
    eq(
      adaptWhisperAudioInput(baseParams, { platform: 'darwin', log }) ===
        baseParams,
      true,
      'adapt: non-Windows -> untouched',
    );
    const alreadyBuffer = { ...baseParams, pcmf32: new Float32Array(4) };
    eq(
      adaptWhisperAudioInput(alreadyBuffer, { platform: 'win32', log }) ===
        alreadyBuffer,
      true,
      'adapt: caller-supplied pcmf32 -> untouched',
    );
    const noInput = { language: 'en' };
    eq(
      adaptWhisperAudioInput(noInput, { platform: 'win32', log }) === noInput,
      true,
      'adapt: no fname_inp -> untouched',
    );

    // Undecodable (missing file / non-16kHz / empty / non-PCM16): keeps original params, logs warning, no worse than before fix
    logs.length = 0;
    for (const [name, file] of [
      ['missing file', nodePath.join(cjkDir, 'missing.wav')],
      ['44.1 kHz audio', rate44k],
      ['float wav', float],
      ['not a wav', garbage],
    ] as const) {
      const params = { ...baseParams, fname_inp: file };
      eq(
        adaptWhisperAudioInput(params, { platform: 'win32', log }) === params,
        true,
        `adapt: ${name} -> untouched`,
      );
    }
    eq(
      logs.filter((l) => l.level === 'warning').length,
      4,
      'adapt: every undecodable input is reported as a warning',
    );
    const emptyWav = nodePath.join(cjkDir, 'empty.wav');
    fs.writeFileSync(emptyWav, wavBytes([]));
    const emptyParams = { ...baseParams, fname_inp: emptyWav };
    eq(
      adaptWhisperAudioInput(emptyParams, { platform: 'win32', log }) ===
        emptyParams,
      true,
      'adapt: zero-length audio -> untouched',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runWhisperAudioInputTests();

// ---------------------------------------------------------------------------
// sherpa native "silent failures": VAD constructor does not throw on invalid config,
// only writing the reason to stderr and logging `vad is nullptr` with 0 speech segments.
// Surface explicit errors with captured reasons and add non-ASCII path remediation hints.
// ---------------------------------------------------------------------------
import {
  NativeStderrWatch,
  collectNativePaths,
  describeNullVad,
  withNonAsciiPathHint,
} from '../main/helpers/sherpaOnnx/nativeFailure';

function runNativeFailureTests(): void {
  // Real Windows capture excerpt (GitHub Actions windows-latest, ACP 1252, Chinese path)
  const WIN_REASON =
    "D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\csrc\\silero-vad-model-config.cc:Validate:60 Silero vad model file 'D:\\a\\_temp\\smartsub\\\u4e2d\u6587\u7528\u6237-test\\silero_vad.onnx' does not exist";
  const WIN_GENERIC =
    'D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\c-api\\c-api.cc:SherpaOnnxCreateVoiceActivityDetector:1330 Errors in config';
  const REASON_TEXT =
    "Silero vad model file 'D:\\a\\_temp\\smartsub\\\u4e2d\u6587\u7528\u6237-test\\silero_vad.onnx' does not exist";

  // 1. NativeStderrWatch: counting + reason snapshot
  {
    const watch = new NativeStderrWatch();
    watch.push(WIN_REASON);
    watch.push(WIN_GENERIC);
    for (let i = 0; i < 643; i++) watch.push('vad is nullptr');
    eq(
      watch.nullVadCount,
      643,
      'native failure: counts every `vad is nullptr` line',
    );
    eq(
      Array.from(watch.nullVadReasons),
      [REASON_TEXT],
      'native failure: reason = the specific line without the source location, generic "Errors in config" dropped',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push(WIN_GENERIC);
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['Errors in config'],
      'native failure: the generic line is kept when it is the only explanation',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push(
      "/home/runner/work/sherpa-onnx/sherpa-onnx/sherpa-onnx/csrc/silero-vad-model-config.cc:Validate:60 Silero vad model file '/m/silero_vad.onnx' does not exist",
    );
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ["Silero vad model file '/m/silero_vad.onnx' does not exist"],
      'native failure: POSIX style source location is stripped too',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('plain failure text without a source location: failed to open');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['plain failure text without a source location: failed to open'],
      'native failure: a line without source location is kept verbatim',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('onnxruntime: initialising provider cpu');
    watch.push('   ');
    watch.push('');
    watch.push('VAD IS NULLPTR');
    eq(
      watch.nullVadCount,
      1,
      'native failure: match is case-insensitive and blank lines are ignored',
    );
    eq(
      Array.from(watch.nullVadReasons),
      [],
      'native failure: unrelated lines are not reported as the reason',
    );
  }
  {
    const watch = new NativeStderrWatch();
    watch.push('first.cc:Validate:1 first thing does not exist');
    watch.push('second.cc:Validate:2 second thing does not exist');
    watch.push('third.cc:Validate:3 third thing does not exist');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['second thing does not exist', 'third thing does not exist'],
      'native failure: at most two reasons, the most recent ones, in order',
    );
    watch.push('later.cc:Validate:9 later thing does not exist');
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ['second thing does not exist', 'third thing does not exist'],
      'native failure: the reason snapshot belongs to the first failure and is not overwritten',
    );
    eq(
      watch.nullVadCount,
      2,
      'native failure: counting continues after the snapshot',
    );
  }
  {
    const watch = new NativeStderrWatch();
    for (let i = 0; i < 500; i++) watch.push(`noise line ${i}`);
    watch.push("x.cc:Validate:1 model 'a' does not exist");
    watch.push('vad is nullptr');
    eq(
      Array.from(watch.nullVadReasons),
      ["model 'a' does not exist"],
      'native failure: a long stretch of unrelated stderr does not hide the reason',
    );
    watch.reset();
    eq(
      [watch.nullVadCount, Array.from(watch.nullVadReasons)],
      [0, []],
      'native failure: reset clears the count and the reasons',
    );
    watch.push('vad is nullptr');
    eq(
      [watch.nullVadCount, Array.from(watch.nullVadReasons)],
      [1, []],
      'native failure: nothing from before the reset leaks into the next failure',
    );
  }

  // 2. describeNullVad: error messages
  const cjkVad =
    'C:\\Users\\\u5f20\u4e09\\AppData\\Local\\SmartSub\\silero_vad.onnx';
  const zhWin = describeNullVad({
    reasons: [REASON_TEXT],
    paths: [cjkVad],
    language: 'zh',
    platform: 'win32',
  });
  eq(
    zhWin.startsWith(
      'The local voice activity detection (VAD) model failed to load',
    ),
    true,
    'native failure: zh message names the VAD model',
  );
  eq(
    zhWin.includes(REASON_TEXT),
    true,
    'native failure: zh message carries the native reason',
  );
  eq(
    zhWin.includes('Unified Storage Directory'),
    true,
    'native failure: zh message points at the unified storage directory when the path is non-ASCII on Windows',
  );
  const enWin = describeNullVad({
    reasons: [REASON_TEXT],
    paths: [cjkVad],
    language: 'en',
    platform: 'win32',
  });
  eq(
    enWin.startsWith(
      'The local voice activity detection (VAD) model failed to load',
    ),
    true,
    'native failure: en message names the VAD model',
  );
  eq(
    enWin.includes('Unified Storage Directory'),
    true,
    'native failure: en message carries the hint',
  );
  const asciiOnly = describeNullVad({
    reasons: [REASON_TEXT],
    paths: ['C:\\SmartSub\\silero_vad.onnx'],
    language: 'en',
    platform: 'win32',
  });
  eq(
    asciiOnly.includes('Unified Storage Directory'),
    false,
    'native failure: no path hint when every path is ASCII',
  );
  const macCjk = describeNullVad({
    reasons: [],
    paths: ['/Users/\u5f20\u4e09/silero_vad.onnx'],
    language: 'en',
    platform: 'darwin',
  });
  eq(
    macCjk,
    'The local voice activity detection (VAD) model failed to load, so no speech could be detected.',
    'native failure: no reason and no hint -> a clean sentence, and no hint off Windows',
  );
  eq(
    describeNullVad({
      reasons: [],
      paths: [],
      language: 'zh',
      platform: 'linux',
    }),
    'The local voice activity detection (VAD) model failed to load, so no speech could be detected.',
    'native failure: zh sentence without reason',
  );

  // 3. withNonAsciiPathHint: only appends hint on native file-open failures + Windows + non-ASCII path
  const cjkModel = 'D:\\\u6a21\u578b\\sense-voice\\model.onnx';
  const hinted = withNonAsciiPathHint('Please check your config!', [cjkModel], {
    language: 'en',
    platform: 'win32',
  });
  eq(
    hinted.startsWith('Please check your config! ') &&
      hinted.includes('Unified Storage Directory'),
    true,
    'native failure: "Please check your config!" gets the hint appended',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [cjkModel], {
      language: 'zh',
      platform: 'win32',
    }).includes('Unified Storage Directory'),
    true,
    'native failure: zh hint',
  );
  eq(
    withNonAsciiPathHint(
      "TypeError: Failed to read 'D:\\\u97f3\u9891\\a.wav'",
      ['D:\\\u97f3\u9891\\a.wav'],
      {
        language: 'en',
        platform: 'win32',
      },
    ).includes('Unified Storage Directory'),
    true,
    'native failure: a "Failed to read" error gets the hint',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', ['D:\\models\\m.onnx'], {
      language: 'en',
      platform: 'win32',
    }),
    'Please check your config!',
    'native failure: ASCII paths -> message unchanged',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [cjkModel], {
      language: 'en',
      platform: 'darwin',
    }),
    'Please check your config!',
    'native failure: non-Windows -> message unchanged',
  );
  eq(
    withNonAsciiPathHint('Please check your config!', [], {
      language: 'en',
      platform: 'win32',
    }),
    'Please check your config!',
    'native failure: no paths -> message unchanged',
  );
  for (const message of [
    'cancelled',
    'ASR worker is busy',
    'denoise produced empty audio',
  ]) {
    eq(
      withNonAsciiPathHint(message, [cjkModel], {
        language: 'en',
        platform: 'win32',
      }),
      message,
      `native failure: unrelated error "${message}" is left alone`,
    );
  }
  eq(
    withNonAsciiPathHint(hinted, [cjkModel], {
      language: 'en',
      platform: 'win32',
    }),
    hinted,
    'native failure: the hint is never appended twice',
  );

  // 4. collectNativePaths: recursively collect strings from request payloads
  eq(
    collectNativePaths('a', undefined, null, { x: 'b', y: { z: 'c' }, n: 3 }, [
      'd',
      1,
      ['e'],
    ]),
    ['a', 'b', 'c', 'd', 'e'],
    'native failure: collects nested string values only',
  );
  {
    const cyclic: Record<string, unknown> = { path: 'p' };
    cyclic.self = cyclic;
    eq(
      collectNativePaths(cyclic).includes('p'),
      true,
      'native failure: a cyclic structure does not hang the collector',
    );
  }
}

runNativeFailureTests();

runRuntimeImportTests();

runAsyncConcurrencyTests()
  .catch((error) => {
    failed++;
    console.error(`✗ async concurrency tests crashed: ${error}`);
  })
  .finally(() => {
    console.log(`\nengine unit tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      process.exit(1);
    }
  });
