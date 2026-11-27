import type { ProviderField } from './provider';

/**
 * Cloud dictation (online ASR) provider type definitions.
 *
 * Reuses the multi-instance credential model of translation providers (see types/provider.ts):
 * - `AsrProviderType` describes a class of cloud ASR service (starting with OpenAI-compatible), driving config form rendering;
 * - `AsrProvider` is a user-configured instance (including credentials + model list), persisted in store.asrProviders;
 * - During transcription, the "single cloud engine adapter" dispatches by instance `type` to the concrete service implementation (ASR_TRANSCRIBER_MAP).
 *
 * Pure types/constants (no dependency on electron / fs), directly importable by main, renderer, and test:engines.
 */
export type AsrProviderField = ProviderField;

/**
 * Audio upload constraints declared by a provider type (limits vary widely across vendors: OpenAI 25MB, Volcengine base64 inflation,
 * Qwen 10MB/5min...). The cloud engine reads the declared values; undeclared fields fall back to global defaults (see resolveAudioLimits).
 */
export type AsrAudioLimits = {
  /** Maximum upload size in bytes per request (measured by local file size before compression/encoding). */
  maxUploadBytes?: number;
  /** Maximum duration in seconds per chunk when splitting oversized audio. */
  maxChunkSeconds?: number;
};

export type AsrProviderType = {
  id: string;
  name: string;
  /** Short brand name for narrow spaces such as the sidebar (e.g., "Tencent Cloud"); falls back to name if omitted. */
  shortName?: string;
  fields: AsrProviderField[];
  isBuiltin?: boolean;
  icon?: string;
  iconImg?: string;
  /**
   * Whether multiple instances of the same type are allowed.
   * - Protocol-based (e.g., OpenAI-compatible): `true` — one protocol maps to multiple vendors / base URLs, requiring multiple instances.
   * - Brand-based (e.g., ElevenLabs / Deepgram): omit (falsy) — fixed single service endpoint, strict singleton suffices.
   * Only affects config panel presentation (multi-instance allows "Add Instance"; singleton allows configuring 1, capped at 1), without changing backend dispatch.
   */
  multiInstance?: boolean;
  /** Audio upload constraint declarations; undeclared = use cloud engine global defaults. */
  audioLimits?: AsrAudioLimits;
  /** Providers without native timestamps go straight to silence-based chunking, avoiding an initial full-file request. */
  timestampMode?: 'dynamic' | 'none';
};

/** User-configured cloud ASR provider instance (multi-instance). type points to AsrProviderType.id. */
export type AsrProvider = {
  id: string;
  name: string;
  type: string;
  /**
   * Source preset id (e.g., 'openai' / 'groq'): instances materialized from a preset sidebar slot carry this tag,
   * so slot binding does not drift when the URL changes; custom and legacy instances lack this field (the latter are claimed by URL).
   */
  presetId?: string;
  [key: string]: any;
};

/** Cloud ASR provider type ids. */
export const ASR_OPENAI_COMPATIBLE = 'openaiCompatible';
export const ASR_ELEVENLABS = 'elevenlabs';
export const ASR_DEEPGRAM = 'deepgram';
export const ASR_VOLCENGINE = 'volcengine';
export const ASR_TENCENT = 'tencent';
export const ASR_ALIYUN = 'aliyun';
export const ASR_XFYUN = 'xfyun';
export const ASR_GLADIA = 'gladia';
export const ASR_XIAOMI_MIMO = 'xiaomiMimo';

export const DEFAULT_ELEVENLABS_ASR_MODEL = 'scribe_v3';

/**
 * Volcengine Doubao Flash: official audio limit is 2h/100MB, but base64 in JSON body inflates by 4/3 and stays resident in memory,
 * so conservatively cap at 16MB (≈21.3MB after base64). Chunks are uploaded directly as uncompressed WAV (16kHz mono ≈1.92MB/min);
 * 480s ≈15.4MB fits safely within 16MB (the global default 600s ≈18.4MB would exceed it).
 */
const VOLC_MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const VOLC_MAX_CHUNK_SECONDS = 480;

/**
 * Tencent Flash: official dual limits are "request body ≤100MB and duration ≤2 hours", whereas engine chunking checks only bytes
 * (prepareCloudAudio has no duration check). Compressed output is 32kbps mp3 (≈0.24MB/min); declaring 100MB would allow ≈7h of audio
 * and hit the duration limit rejection. Setting 24MB ≈100min mp3 < 2h (about 17% headroom) indirectly clamps duration via byte limit.
 * Raw WAV (1.92MB/min) ≤24MB is ≈12.5min, well below the limit. Chunk duration is left undeclared, falling back to global 600s
 * (WAV ≈18.4MB, satisfying both). Re-evaluate this value if compression bitrate changes.
 */
const TENCENT_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

/**
 * Alibaba Cloud NLS Recording File Recognition Flash: official dual limits are the same as Tencent ("≤100MB and ≤2 hours"),
 * and engine chunking checks only bytes — use 24MB with the same rationale and value as TENCENT_MAX_UPLOAD_BYTES
 * (32kbps mp3 ≈0.24MB/min, 24MB ≈100min < 2h leaving 17% headroom; 600s WAV chunk ≈18.4MB passes).
 * Re-evaluate alongside the Tencent constant if compression bitrate changes.
 */
const ALIYUN_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

/**
 * Tencent Flash "model tiers": recognition language is not selected here — engine_type is mapped
 * at transcription time from "tier + task source language" (see tencentUtils.resolveTencentEngineType).
 * - standard: single-language engines (16k_zh / 16k_en / 16k_ja ...), free concurrency 20;
 * - large: 16k_zh_en (Chinese/English/Cantonese + dialects) / 16k_multi_lang (15 languages),
 *   higher accuracy, higher unit price, free concurrency only 5.
 * Legacy stored configs with raw engine_type (16k_*) are still passed through verbatim, unaffected by tiering.
 */
const TENCENT_MODEL_TIERS = ['standard', 'large'];

/**
 * iFlytek "Large-Model Audio File Transcription": official dual limits "500MB and ≤5 hours", while engine chunking checks only bytes.
 * Compressed output at 32kbps mp3 ≈0.24MB/min; declaring 500MB would allow ≈34h and definitely hit the 5h duration limit.
 * Using 48MB ≈ 3.3h mp3 indirectly clamps duration — for subtitle workflows, almost all videos transcribe as a single whole-file order
 * without chunking (iFlytek also recommends transcribing audio over 5 minutes, as fine chunking performs poorly). Chunk duration
 * is undeclared and falls back to global 600s (WAV chunk ≈18.4MB passes). Re-evaluate with Tencent/Aliyun constants if bitrate changes.
 */
const XFYUN_MAX_UPLOAD_BYTES = 48 * 1024 * 1024;

/**
 * iFlytek "language tiers" (stored in models, semantically aligned with Tencent tier mode; recognition language is auto-detected
 * without manual switching, and task source language only acts as a pre-upload guard, see xfyunUtils.resolveXfyunLanguageSupport):
 * - autodialect (default): Chinese/English + 202 dialects auto-switched recognition, available out of the box once enabled;
 * - autominor: 37 languages auto-switched recognition, requires contacting iFlytek support for separate activation.
 */
const XFYUN_LANGUAGE_TIERS = ['autodialect', 'autominor'];

/**
 * Gladia: official dual limits "1GB and ≤135 minutes" (standard tier), while engine chunking checks only bytes.
 * Compressed output at 32kbps mp3 ≈0.24MB/min; declaring 1GB would allow ≈70h and definitely hit the 135min duration limit.
 * Using 28MB ≈ 2h mp3 indirectly clamps duration (~11% headroom). Chunk duration is undeclared and falls back to global 600s
 * (WAV chunk ≈18.4MB passes). Re-evaluate with Tencent/Aliyun/iFlytek constants if compression bitrate changes.
 */
const GLADIA_MAX_UPLOAD_BYTES = 28 * 1024 * 1024;
/** Base64 string limit is 10MB; leave headroom for 4/3 expansion, JSON overhead, and boundary margin. */
const XIAOMI_MIMO_MAX_UPLOAD_BYTES = 7 * 1024 * 1024;

/**
 * Gladia "model tiers" (recognition language is auto-detected without switching; task source language only acts as a pre-upload guard):
 * - solaria-1 (default): all-language tier, 100+ languages (including 42 exclusive) + auto-detection + code-switching;
 * - solaria-3 (released 2026-06): European live-recording specialized tier (EN/FR/DE/ES/IT), stronger on noisy/multi-speaker recordings,
 *   but weaker than solaria-1 on clean speech and minority languages; do not use as default.
 */
const GLADIA_MODELS = ['solaria-1', 'solaria-3'];

export const ASR_PROVIDER_TYPES: AsrProviderType[] = [
  {
    id: ASR_OPENAI_COMPATIBLE,
    name: 'OpenAI Compatible',
    isBuiltin: true,
    icon: '🎙️',
    // Protocol-based: supports OpenAI / Groq / SiliconFlow and other compatible endpoints; allows multiple instances.
    multiInstance: true,
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.openai.com/v1',
        tips: 'asrApiUrlTips',
        placeholder: 'https://api.openai.com/v1',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrApiKeyTips',
        placeholder: 'phAsrApiKey',
      },
      {
        // Free-form model list (model names across compatible endpoints are not enumerable): UI uses tag input, Enter creates a tag.
        key: 'models',
        label: 'asrModels',
        type: 'text',
        required: true,
        defaultValue: 'whisper-1',
        tips: 'asrModelsTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_ELEVENLABS,
    name: 'ElevenLabs Scribe',
    shortName: 'ElevenLabs',
    isBuiltin: true,
    icon: '🗣️',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrElevenApiKeyTips',
        placeholder: 'phElevenApiKey',
      },
      {
        // Enumerated model list (checkbox selection, no free text): scribe_v3 is the official latest and default for new configs; v2 remains available;
        // v1 is officially deprecated and kept only for legacy configs. Checked items follow this options order; the first item is the default model.
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: [DEFAULT_ELEVENLABS_ASR_MODEL, 'scribe_v2', 'scribe_v1'],
        required: true,
        defaultValue: DEFAULT_ELEVENLABS_ASR_MODEL,
        tips: 'asrModelsElevenTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: false,
        defaultValue: 'https://api.elevenlabs.io/v1',
        tips: 'asrApiUrlElevenTips',
        placeholder: 'https://api.elevenlabs.io/v1',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_DEEPGRAM,
    name: 'Deepgram',
    isBuiltin: true,
    icon: '🐬',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrDeepgramApiKeyTips',
        placeholder: 'phDeepgramApiKey',
      },
      {
        // Enumerated model list (checkbox selection, no free text); nova-3 supports fewer languages, default to nova-2 for broader multilingual coverage.
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: ['nova-2', 'nova-3'],
        required: true,
        defaultValue: 'nova-2',
        tips: 'asrModelsDeepgramTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: false,
        defaultValue: 'https://api.deepgram.com/v1',
        tips: 'asrApiUrlDeepgramTips',
        placeholder: 'https://api.deepgram.com/v1',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_VOLCENGINE,
    name: 'Volcengine Doubao ASR',
    shortName: 'Doubao ASR',
    isBuiltin: true,
    icon: '🌋',
    iconImg: '/images/providers/volcengine-color.svg',
    // Brand-based strict singleton: fixed official endpoint; direct base64 upload -> declare conservative upload limit and chunk duration (see constant comments).
    audioLimits: {
      maxUploadBytes: VOLC_MAX_UPLOAD_BYTES,
      maxChunkSeconds: VOLC_MAX_CHUNK_SECONDS,
    },
    fields: [
      {
        // API Key issued by the new Speech Console "API Key Management" (single X-Api-Key auth; legacy two-piece credentials unsupported).
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrVolcApiKeyTips',
        placeholder: 'phVolcApiKey',
      },
      {
        // Single fixed model: read-only display in UI, not editable.
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: ['bigmodel'],
        required: true,
        defaultValue: 'bigmodel',
        tips: 'asrModelsVolcTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: false,
        defaultValue: 'https://openspeech.bytedance.com',
        tips: 'asrApiUrlVolcTips',
        placeholder: 'https://openspeech.bytedance.com',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_TENCENT,
    name: 'Tencent Cloud Flash ASR',
    shortName: 'Tencent Cloud',
    isBuiltin: true,
    icon: '🐧',
    iconImg: '/images/providers/tencentcloud-color.svg',
    // Brand-based strict singleton. Fixed endpoint asr.cloud.tencent.com (signature plaintext binds Host, customization disabled).
    // Dual limits 100MB/2h are indirectly clamped via the 24MB byte limit (see constant comments).
    audioLimits: {
      maxUploadBytes: TENCENT_MAX_UPLOAD_BYTES,
    },
    fields: [
      {
        // One of the three-piece credentials in Speech Recognition Console "API Key Management" (appid is included in request path and signature).
        key: 'appid',
        label: 'AppID',
        type: 'text',
        required: true,
        tips: 'asrTencentAppidTips',
        placeholder: 'phTencentAppid',
      },
      {
        key: 'secretId',
        label: 'SecretID',
        type: 'password',
        required: true,
        tips: 'asrTencentSecretIdTips',
        placeholder: 'phTencentSecretId',
      },
      {
        key: 'secretKey',
        label: 'SecretKey',
        type: 'password',
        required: true,
        tips: 'asrTencentSecretKeyTips',
        placeholder: 'phTencentSecretKey',
      },
      {
        // Tier selection (recognition language maps engine_type automatically from task source language; no language selection needed here).
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: TENCENT_MODEL_TIERS,
        required: true,
        defaultValue: 'standard',
        tips: 'asrModelsTencentTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_ALIYUN,
    name: 'Alibaba Cloud NLS Flash ASR',
    shortName: 'Alibaba Cloud',
    isBuiltin: true,
    icon: '☁️',
    iconImg: '/images/providers/alibabacloud.svg',
    // Brand-based strict singleton (same as Doubao/Tencent). Recognition language is bound to the NLS console project (appkey) rather than request params;
    // change language in console project settings (Mandarin model natively handles Chinese-English mixed speech for mainstream scenarios).
    // Endpoints are fixed (recognition nls-gateway / token nls-meta, module constants), customization disabled.
    audioLimits: {
      maxUploadBytes: ALIYUN_MAX_UPLOAD_BYTES,
    },
    fields: [
      {
        // AccessKey pair issued by RAM Access Control (used for CreateToken temporary token, two-step auth).
        key: 'accessKeyId',
        label: 'AccessKey ID',
        type: 'password',
        required: true,
        tips: 'asrAliyunAccessKeyIdTips',
        placeholder: 'phAliyunAccessKeyId',
      },
      {
        key: 'accessKeySecret',
        label: 'AccessKey Secret',
        type: 'password',
        required: true,
        tips: 'asrAliyunAccessKeySecretTips',
        placeholder: 'phAliyunAccessKeySecret',
      },
      {
        // Obtained after creating a project under NLS Console "All Projects"; recognition language is set in project feature settings.
        key: 'appkey',
        label: 'Appkey',
        type: 'text',
        required: true,
        tips: 'asrAliyunAppkeyTips',
        placeholder: 'phAliyunAppkey',
      },
      {
        // Single fixed model (API has no model param; model semantics are absorbed by appkey project config): read-only display in UI.
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: ['flash'],
        required: true,
        defaultValue: 'flash',
        tips: 'asrModelsAliyunTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_XFYUN,
    name: 'iFlytek Large-Model File ASR',
    shortName: 'iFlytek ASR',
    isBuiltin: true,
    icon: '🎤',
    iconImg: '/images/providers/spark-color.svg',
    // Brand-based strict singleton. Fixed endpoint office-api-ist-dx.iflyaisol.com (module constant), customization disabled.
    // Async order-based (upload -> poll); 500MB/5h indirectly clamped via 48MB byte limit (see constant comments).
    audioLimits: {
      maxUploadBytes: XFYUN_MAX_UPLOAD_BYTES,
    },
    fields: [
      {
        // Three-piece credentials from iFlytek Open Platform Console "Service Interface Auth Info": APPID / APIKey / APISecret
        // (APIKey/APISecret map to the transcription API's accessKeyId/accessKeySecret, verified by testing).
        key: 'appid',
        label: 'APPID',
        type: 'text',
        required: true,
        tips: 'asrXfyunAppidTips',
        placeholder: 'phXfyunAppid',
      },
      {
        key: 'apiKey',
        label: 'APIKey',
        type: 'password',
        required: true,
        tips: 'asrXfyunApiKeyTips',
        placeholder: 'phXfyunApiKey',
      },
      {
        key: 'apiSecret',
        label: 'APISecret',
        type: 'password',
        required: true,
        tips: 'asrXfyunApiSecretTips',
        placeholder: 'phXfyunApiSecret',
      },
      {
        // Language tier selection (recognition language is auto-detected; task source language only acts as pre-upload guard, not sent upstream).
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: XFYUN_LANGUAGE_TIERS,
        required: true,
        defaultValue: 'autodialect',
        tips: 'asrModelsXfyunTips',
      },
      {
        // Async order-based: per-request HTTP timeout (uploading large files takes longer than sync providers), relaxed to 300s by default;
        // polling cadence and total wait timeout are driven by internal service policy, unaffected by this value.
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 300,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_GLADIA,
    name: 'Gladia',
    isBuiltin: true,
    icon: '🎧',
    // Brand-based strict singleton. Async task-based (upload -> create task -> poll), x-gladia-key header auth, no signing.
    // 1GB/135min indirectly clamped via 28MB byte limit (see constant comments).
    audioLimits: {
      maxUploadBytes: GLADIA_MAX_UPLOAD_BYTES,
    },
    fields: [
      {
        // Issued in app.gladia.io console "API Keys" (free tier provides 10h/month; free-tier audio is used for model training).
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrGladiaApiKeyTips',
        placeholder: 'phGladiaApiKey',
      },
      {
        // Model tier selection (recognition language is auto-detected; task source language only acts as pre-upload guard, sent only if supported).
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: GLADIA_MODELS,
        required: true,
        defaultValue: 'solaria-1',
        tips: 'asrModelsGladiaTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: false,
        defaultValue: 'https://api.gladia.io',
        tips: 'asrApiUrlGladiaTips',
        placeholder: 'https://api.gladia.io',
      },
      {
        // Async task-based: per-request HTTP timeout (uploading large files takes longer than sync providers), relaxed to 300s by default;
        // polling cadence and total wait timeout are driven by internal service policy, unaffected by this value.
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 300,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 4,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
  {
    id: ASR_XIAOMI_MIMO,
    name: 'Xiaomi MiMo ASR',
    shortName: 'MiMo ASR',
    isBuiltin: true,
    icon: '🎙️',
    iconImg: '/images/providers/xiaomi-mimo.svg',
    timestampMode: 'none',
    audioLimits: {
      maxUploadBytes: XIAOMI_MIMO_MAX_UPLOAD_BYTES,
      maxChunkSeconds: 20,
    },
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'asrXiaomiMimoApiKeyTips',
        placeholder: 'phXiaomiMimoApiKey',
      },
      {
        key: 'models',
        label: 'asrModels',
        type: 'select',
        options: ['mimo-v2.5-asr'],
        required: true,
        defaultValue: 'mimo-v2.5-asr',
        tips: 'asrModelsXiaomiMimoTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.xiaomimimo.com/v1',
        tips: 'asrApiUrlXiaomiMimoTips',
        placeholder: 'https://api.xiaomimimo.com/v1',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 120,
        step: 10,
        tips: 'asrRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'asrConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0.7,
        step: 0.1,
        tips: 'asrRequestIntervalTips',
      },
    ],
  },
];

/** Get provider type definition by id. */
export function getAsrProviderType(
  type: string | undefined,
): AsrProviderType | undefined {
  if (!type) return undefined;
  return ASR_PROVIDER_TYPES.find((t) => t.id === type);
}

/**
 * Resolve effective audio upload constraints for a provider type: type-declared values take precedence,
 * falling back to caller-supplied defaults (cloud engine passes global CLOUD_MAX_* constants).
 * Pure function; defaults are injected by caller to keep this module dependency-free.
 */
export function resolveAudioLimits(
  type: AsrProviderType | undefined,
  defaults: { maxUploadBytes: number; maxChunkSeconds: number },
): { maxUploadBytes: number; maxChunkSeconds: number } {
  return {
    maxUploadBytes:
      type?.audioLimits?.maxUploadBytes ?? defaults.maxUploadBytes,
    maxChunkSeconds:
      type?.audioLimits?.maxChunkSeconds ?? defaults.maxChunkSeconds,
  };
}

export function shouldPreChunkAsr(type: AsrProviderType | undefined): boolean {
  return type?.timestampMode === 'none';
}

/**
 * "Named presets": common vendors under protocol-based types (e.g., OpenAI-compatible) for one-click prefill of base URL + models.
 * Presets **only override field values** (apiUrl / models ...); instance `type` is unchanged — backend dispatch and credential validation are completely unaffected.
 */
export interface AsrProviderPreset {
  id: string;
  name: string;
  icon?: string;
  /** Field values applied to the instance (keys match AsrProviderField.key). */
  values: Record<string, string>;
}

/**
 * Named presets per provider type (key = `AsrProviderType.id`).
 * Only needed for protocol-based types (same protocol connecting multiple vendors); brand-based types have fixed endpoints and no presets.
 * Base URL / model names follow each vendor's official OpenAI-compatible transcription endpoint (Groq / SiliconFlow verified).
 */
export const ASR_PROVIDER_PRESETS: Record<string, AsrProviderPreset[]> = {
  [ASR_OPENAI_COMPATIBLE]: [
    {
      id: 'openai',
      name: 'OpenAI',
      icon: '🤖',
      values: {
        apiUrl: 'https://api.openai.com/v1',
        models: 'whisper-1, gpt-4o-transcribe',
      },
    },
    {
      id: 'groq',
      name: 'Groq',
      icon: '⚡',
      values: {
        apiUrl: 'https://api.groq.com/openai/v1',
        models: 'whisper-large-v3-turbo, whisper-large-v3',
      },
    },
    {
      id: 'siliconflow',
      name: 'SiliconFlow',
      icon: '🧊',
      values: {
        apiUrl: 'https://api.siliconflow.cn/v1',
        models: 'FunAudioLLM/SenseVoiceSmall',
      },
    },
  ],
};

/** Get named presets for a type (empty array if none). */
export function getAsrPresetsForType(
  typeId: string | undefined,
): AsrProviderPreset[] {
  if (!typeId) return [];
  return ASR_PROVIDER_PRESETS[typeId] ?? [];
}

/**
 * Construct a new instance from "type + optional preset": apply type field defaults first, then override with preset `values`.
 * Without a preset, equivalent to "Custom" (type defaults only). Pure function — shared by panel and `test:engines`;
 * `idFactory` allows unit tests to inject a deterministic id.
 */
export function buildInstanceFromPreset(
  type: AsrProviderType,
  preset?: AsrProviderPreset,
  idFactory: () => string = () => `asr_${Date.now()}`,
): AsrProvider {
  const instance: AsrProvider = {
    id: idFactory(),
    name: preset?.name ?? type.name,
    type: type.id,
  };
  for (const f of type.fields) {
    if (f.defaultValue !== undefined) instance[f.key] = f.defaultValue;
  }
  if (preset) {
    Object.entries(preset.values).forEach(([k, v]) => {
      instance[k] = v;
    });
  }
  return instance;
}

/** Normalize endpoint URL for preset matching: trim whitespace, strip trailing slashes, lowercase. */
function normalizeEndpoint(url: unknown): string {
  return String(url ?? '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * Reverse-lookup source preset by instance `apiUrl` (used by instance rows to show preset icon/identity):
 * matches if normalized `values.apiUrl` is equal; returns undefined for custom or modified-URL instances.
 */
export function matchAsrPreset(
  instance: AsrProvider,
  presets: AsrProviderPreset[] = getAsrPresetsForType(instance.type),
): AsrProviderPreset | undefined {
  const url = normalizeEndpoint(instance.apiUrl);
  if (!url) return undefined;
  return presets.find((p) => normalizeEndpoint(p.values.apiUrl) === url);
}

/**
 * Deduplicated instance naming: return `base` verbatim if unused, otherwise append a sequence number
 * (`OpenAI` -> `OpenAI 2` -> `OpenAI 3`...) to avoid indistinguishable duplicate names when adding the same preset multiple times.
 */
export function nextInstanceName(
  existing: Pick<AsrProvider, 'name'>[] | undefined,
  base: string,
): string {
  const names = new Set((existing ?? []).map((p) => p.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

// ── Left sidebar "Cloud Dictation" group navigation ─────────────────────────
//
// Each entry = one directly fillable form (zero instance-management concepts):
// - Brand-based types (ElevenLabs / Tencent Cloud ...) -> one entry;
// - Protocol-based types (OpenAI-compatible) -> **one fixed slot entry per preset** (OpenAI / Groq / SiliconFlow,
//   selecting opens the form directly, same as brand-based), plus per-instance entries created by user "Add Custom";
// - Orphan instances of retired types -> one fallback entry per type (viewable and deletable).

/** Cloud view id prefix: left sidebar cloud entry view ids look like `cloud:<typeId>[...]`. */
export const CLOUD_VIEW_PREFIX = 'cloud:';

/** View id for brand-based / orphan type entries. */
export function cloudViewId(typeId: string): string {
  return `${CLOUD_VIEW_PREFIX}${typeId}`;
}

/** View id for protocol-based preset slot entries: `cloud:<typeId>:<presetId>`. */
export function cloudPresetViewId(typeId: string, presetId: string): string {
  return `${CLOUD_VIEW_PREFIX}${typeId}:${presetId}`;
}

/** View id for protocol-based custom instance entries: `cloud:<typeId>:i:<instanceId>`. */
export function cloudCustomViewId(typeId: string, instanceId: string): string {
  return `${CLOUD_VIEW_PREFIX}${typeId}:i:${instanceId}`;
}

/** Extract type id (first segment) from any cloud view id; returns null for non-cloud views. */
export function cloudViewTypeId(viewId: string | undefined): string | null {
  if (!viewId || !viewId.startsWith(CLOUD_VIEW_PREFIX)) return null;
  const typeId = viewId.slice(CLOUD_VIEW_PREFIX.length).split(':')[0];
  return typeId || null;
}

/** An entry in the left sidebar cloud group (one entry = one form). */
export interface CloudEngineView {
  viewId: string;
  /** Entry kind: brand singleton / protocol preset slot / protocol custom instance / orphan type. */
  kind: 'brand' | 'preset' | 'custom' | 'orphan';
  type: AsrProviderType;
  /** Sidebar display label (brand=shortName; preset=preset name; custom=instance name; orphan=type id). */
  label: string;
  icon?: string;
  iconImg?: string;
  /** Preset definition when kind='preset' (icon / prefilled values). */
  preset?: AsrProviderPreset;
  /** Bound instance: brand singleton / preset-claimed instance / custom instance; omitted when unmaterialized or orphan. */
  instance?: AsrProvider;
  /** All legacy instances of the retired type when kind='orphan'. */
  orphanInstances?: AsrProvider[];
  configured: boolean;
}

/**
 * Produce the left sidebar "Cloud Dictation" group entry list. Pure function for EngineModelTab rendering and test:engines unit tests.
 *
 * Protocol-based "slot claiming" rules (at most one instance per slot):
 * 1. Instance `presetId` explicitly points to the preset (tagged when a new slot is materialized; does not drift on URL edits);
 * 2. Legacy compatibility: no `presetId`, and both name and URL match the preset (legacy instances with modified name/URL
 *    are treated as custom entries, preserving user identity).
 * Unclaimed protocol-based instances each become custom entries, appended after that type's preset slots.
 */
export function buildCloudViews(
  providers?: AsrProvider[],
  types: AsrProviderType[] = ASR_PROVIDER_TYPES,
  presetsByType: Record<string, AsrProviderPreset[]> = ASR_PROVIDER_PRESETS,
): CloudEngineView[] {
  const list = providers ?? [];
  const knownIds = new Set(types.map((t) => t.id));
  const views: CloudEngineView[] = [];

  for (const type of types) {
    const instances = list.filter((p) => p.type === type.id);

    if (!type.multiInstance) {
      const instance = instances[0];
      views.push({
        viewId: cloudViewId(type.id),
        kind: 'brand',
        type,
        label: type.shortName ?? type.name,
        icon: type.icon,
        iconImg: type.iconImg,
        instance,
        configured: instance ? isAsrProviderConfigured(instance, type) : false,
      });
      continue;
    }

    const presets = presetsByType[type.id] ?? [];
    const claimed = new Set<string>();
    for (const preset of presets) {
      const instance =
        instances.find((p) => !claimed.has(p.id) && p.presetId === preset.id) ??
        instances.find(
          (p) =>
            !claimed.has(p.id) &&
            p.presetId === undefined &&
            p.name === preset.name &&
            matchAsrPreset(p, presets)?.id === preset.id,
        );
      if (instance) claimed.add(instance.id);
      views.push({
        viewId: cloudPresetViewId(type.id, preset.id),
        kind: 'preset',
        type,
        label: preset.name,
        icon: preset.icon ?? type.icon,
        preset,
        instance,
        configured: instance ? isAsrProviderConfigured(instance, type) : false,
      });
    }
    for (const instance of instances) {
      if (claimed.has(instance.id)) continue;
      views.push({
        viewId: cloudCustomViewId(type.id, instance.id),
        kind: 'custom',
        type,
        label: instance.name,
        instance,
        configured: isAsrProviderConfigured(instance, type),
      });
    }
  }

  // Orphan type fallback: legacy instances of retired types are grouped by type and appended at the end (viewable/deletable, always unconfigured).
  const orphanByType = new Map<string, AsrProvider[]>();
  for (const p of list) {
    if (knownIds.has(p.type)) continue;
    const arr = orphanByType.get(p.type);
    if (arr) arr.push(p);
    else orphanByType.set(p.type, [p]);
  }
  orphanByType.forEach((orphanInstances, typeId) => {
    views.push({
      viewId: cloudViewId(typeId),
      kind: 'orphan',
      type: { id: typeId, name: typeId, fields: [] },
      label: typeId,
      orphanInstances,
      configured: false,
    });
  });
  return views;
}

/**
 * Target for legacy left-sidebar selection value `'cloud'` (old single cloud entry): the first "configured" type's
 * cloud view id; if no instance is configured, falls back to the first type in the cloud group. Known types always exist, so return value is guaranteed.
 */
export function resolveLegacyCloudView(
  providers?: AsrProvider[],
  types: AsrProviderType[] = ASR_PROVIDER_TYPES,
): string {
  const views = buildCloudViews(providers, types);
  const configured = views.find((v) => v.configured);
  return (configured ?? views[0]).viewId;
}

/**
 * Parse an instance's selectable model list: `models` supports a string (lenient delimiters: half/full-width comma, ideographic comma, semicolon, newline)
 * or an array, trimmed and deduplicated. Returns [] if empty (callers treat this as "no models configured").
 * UI now uses tag/checkbox input (writing back normalized half-width commas); lenient delimiters are kept solely for legacy manual input.
 */
export function parseAsrModels(
  provider: (Partial<AsrProvider> & { models?: unknown }) | undefined,
): string[] {
  const raw = provider?.models;
  let list: string[] = [];
  if (Array.isArray(raw)) {
    list = raw.map((m) => String(m).trim());
  } else if (typeof raw === 'string') {
    list = raw.split(/[,\uff0c\u3001;\uff1b\n]/).map((m) => m.trim());
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of list) {
    if (m && !seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

/**
 * Readiness check: an instance is considered configured if all "required fields" are non-empty (including at least one model).
 * Aligned with translation provider isProviderConfigured, reused by UI grouping and pre-transcription guards.
 */
export function isAsrProviderConfigured(
  provider: AsrProvider | undefined,
  type?: AsrProviderType,
): boolean {
  if (!provider) return false;
  const def = type ?? getAsrProviderType(provider.type);
  if (!def) return false;
  return def.fields
    .filter((f) => f.required)
    .every((f) => {
      if (f.key === 'models') return parseAsrModels(provider).length > 0;
      const v = provider[f.key];
      return v !== undefined && v !== null && String(v).trim() !== '';
    });
}
