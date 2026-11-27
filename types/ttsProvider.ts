import type { ProviderField } from './provider';

/**
 * TTS (dubbing) provider type definitions, aligned in structure with types/asrProvider.ts:
 * - `TtsProviderType` describes a category of TTS service (OpenAI Compatible / Edge TTS) and drives config form rendering;
 * - `TtsProvider` is a user-configured instance persisted in store.ttsProviders;
 * - During synthesis, the dispatch map (TTS_SYNTHESIZER_MAP, main/service/tts) routes by instance `type`.
 *
 * Pure types/constants (no electron / fs dependencies); directly importable by main, renderer, and test:dubbing.
 */
export type TtsProviderField = ProviderField;

/**
 * Speed control capability — the sole coupling point for alignment engine branching (finalized design):
 * - native: synthesis request natively accepts a speed/rate parameter (local sherpa / OpenAI Compatible / Edge);
 * - ssml: expressed via SSML prosody rate (Azure, v1.5);
 * - none: no pre-synthesis control; only post-processing time-stretching (atempo) is available.
 */
export type TtsSpeedControl = 'native' | 'ssml' | 'none';

/** Provider/engine capability declaration. */
export interface TtsCapabilities {
  speedControl: TtsSpeedControl;
  /** Supports voice cloning (v2 zipvoice / ElevenLabs). */
  clone?: boolean;
  /** Max characters per request; errors before sending if exceeded (v1 does not auto-split). */
  maxCharsPerRequest?: number;
  /** Cloud synthesis concurrency limit (concurrency gate); local engines run serially and omit this. */
  concurrency?: number;
}

/**
 * Unified single-segment synthesis contract: all engines (local worker / cloud provider) output
 * a 16-bit PCM wav to outWavPath for the alignment pipeline to read and measure.
 */
export interface TtsSegmentRequest {
  text: string;
  /** Resolved speech locale. Providers consume it only when supported. */
  language?: string;
  voice: string;
  /** 1.0 = normal speed; converted to engine-native parameter when speedControl='native'. */
  speed?: number;
  outWavPath: string;
  signal?: AbortSignal;
  /** Main-process-only incremental preview; regular synthesis remains file-based. */
  preview?: {
    settings?: import('./dubbing').DubbingSpeakerSettings;
    onPcm: (pcm: Uint8Array, sampleRate: number) => void;
  };
}

/** TTS provider type (schema-driven form; field definitions match ASR/translation providers). */
export type TtsProviderType = {
  id: string;
  name: string;
  /** Short brand name for narrow spaces such as the sidebar; falls back to name if omitted. */
  shortName?: string;
  fields: TtsProviderField[];
  isBuiltin?: boolean;
  icon?: string;
  iconImg?: string;
  /** Protocol-based types (OpenAI Compatible) allow multiple instances; branded types leave unset for strict singleton. */
  multiInstance?: boolean;
  capabilities: TtsCapabilities;
  /**
   * Unstable channel notice (reverse-engineered Edge TTS endpoint): UI prominently displays
   * "Free trial tier, availability not guaranteed", and outage errors guide switching to other engines.
   */
  unstable?: boolean;
  /**
   * Supports fetching the voice list online via provider API (shows "Fetch Voices" in config panel):
   * - replace: replaces list with account's actual available voices and backfills names (ElevenLabs, small account sets);
   * - label: backfills name mappings for the current list only without altering the list (Azure, 700+ voices shouldn't all be dumped in).
   */
  voiceListMode?: 'replace' | 'label';
  /** Official voice/speech library documentation URL (shows "Voice Docs" external link in config panel). */
  docsUrl?: string;
};

/** User-configured TTS provider instance. `type` references TtsProviderType.id. */
export type TtsProvider = {
  id: string;
  name: string;
  type: string;
  /** Source preset id (materialization marker for protocol-type slots; same semantics as asrProvider.presetId). */
  presetId?: string;
  [key: string]: any;
};

/** Cloud TTS provider type IDs. */
export const TTS_OPENAI_COMPATIBLE = 'openaiCompatible';
export const TTS_EDGE = 'edge';
export const TTS_AZURE_SPEECH = 'azureSpeech';
export const TTS_ELEVENLABS = 'elevenlabs';
export const TTS_VOLCENGINE = 'volcengine';
export const TTS_XIAOMI_MIMO = 'xiaomiMimo';

/** Official OpenAI /audio/speech per-request text limit (characters). */
const OPENAI_TTS_MAX_CHARS = 4096;
/** Conservative per-request limit for the reverse-engineered Edge endpoint (undocumented; tightened to 4096-byte chunks since 2025-12). */
const EDGE_TTS_MAX_CHARS = 1500;
/** Azure's true limit is 10 minutes of audio; single subtitles never approach it, so use a conservative character limit. */
const AZURE_TTS_MAX_CHARS = 3000;
/** ElevenLabs varies from 5k-40k depending on model; use the v3 lower bound conservatively. */
const ELEVENLABS_TTS_MAX_CHARS = 5000;
/**
 * Doubao docs do not state an explicit limit (error code 40402003 exists); tested in 2026-07 that
 * 10000 chars are not pre-rejected (long synthesis latency becomes the practical constraint and hits request timeout).
 * Single subtitles never approach this, so use a conservative value as a timeout guard.
 */
const VOLC_TTS_MAX_CHARS = 1000;

export const TTS_PROVIDER_TYPES: TtsProviderType[] = [
  {
    id: TTS_OPENAI_COMPATIBLE,
    name: 'OpenAI Compatible',
    isBuiltin: true,
    icon: '🔊',
    // Protocol-based: connects to OpenAI / SiliconFlow or other /audio/speech-compatible endpoints; supports multiple instances.
    multiInstance: true,
    capabilities: {
      speedControl: 'native', // tts-1(-hd) speed 0.25–4.0
      maxCharsPerRequest: OPENAI_TTS_MAX_CHARS,
      concurrency: 2,
    },
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.openai.com/v1',
        tips: 'ttsApiUrlTips',
        placeholder: 'https://api.openai.com/v1',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'ttsApiKeyTips',
        placeholder: 'phTtsApiKey',
      },
      {
        key: 'model',
        label: 'ttsModel',
        type: 'text',
        required: true,
        defaultValue: 'tts-1',
        tips: 'ttsModelTips',
      },
      {
        // Free-form voice list (voices on compatible endpoints are not enumerable): comma-separated candidate pool for the workbench voice dropdown.
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue: 'alloy, echo, fable, onyx, nova, shimmer',
        tips: 'ttsVoicesTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
    ],
  },
  {
    id: TTS_EDGE,
    name: 'Edge TTS',
    isBuiltin: true,
    icon: '🌐',
    iconImg: '/images/providers/microsoft-color.svg',
    // Reverse-engineered endpoint: free and keyless, but availability is not guaranteed (major outage in 2025-12); prominently marked as trial tier in UI.
    unstable: true,
    // Shares the same Neural voice naming convention and Microsoft voice library docs as Azure.
    docsUrl:
      'https://learn.microsoft.com/azure/ai-services/speech-service/language-support?tabs=tts',
    capabilities: {
      speedControl: 'native', // rate +/-% (converted from speed)
      maxCharsPerRequest: EDGE_TTS_MAX_CHARS,
      concurrency: 2,
    },
    fields: [
      {
        // Voice list (Microsoft Neural voice names, comma-separated); defaults to common Chinese/English voices.
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue:
          'zh-CN-XiaoxiaoNeural, zh-CN-YunxiNeural, zh-CN-YunyangNeural, zh-CN-XiaoyiNeural, en-US-AriaNeural, en-US-GuyNeural',
        tips: 'ttsVoicesEdgeTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
    ],
  },
  {
    id: TTS_AZURE_SPEECH,
    name: 'Azure Speech',
    shortName: 'Azure',
    isBuiltin: true,
    icon: '🔷',
    iconImg: '/images/providers/azure-color.svg',
    // Branded hard singleton: region + subscription key credentials, with optional endpoint override for sovereign clouds.
    voiceListMode: 'label', // voices/list returns 700+ voices; backfill labels only without replacing the list
    docsUrl:
      'https://learn.microsoft.com/azure/ai-services/speech-service/language-support?tabs=tts',
    capabilities: {
      speedControl: 'ssml', // SSML prosody rate (first implementation of the alignment engine ssml branch)
      maxCharsPerRequest: AZURE_TTS_MAX_CHARS,
      concurrency: 2, // F0 free tier has low concurrency quota; conservative default
    },
    fields: [
      {
        // Fixed enum of available Speech service regions (global cloud; use endpoint override for sovereign clouds like 21Vianet).
        key: 'region',
        label: 'Region',
        type: 'select',
        required: true,
        defaultValue: 'eastasia',
        // Sorted alphabetically (for quick lookup in searchable dropdown).
        options: [
          'australiaeast',
          'brazilsouth',
          'canadacentral',
          'centralindia',
          'centralus',
          'eastasia',
          'eastus',
          'eastus2',
          'francecentral',
          'germanywestcentral',
          'japaneast',
          'japanwest',
          'koreacentral',
          'northcentralus',
          'northeurope',
          'norwayeast',
          'qatarcentral',
          'southafricanorth',
          'southcentralus',
          'southeastasia',
          'swedencentral',
          'switzerlandnorth',
          'switzerlandwest',
          'uaenorth',
          'uksouth',
          'westcentralus',
          'westeurope',
          'westus',
          'westus2',
          'westus3',
        ],
        tips: 'ttsAzureRegionTips',
        placeholder: 'eastasia',
      },
      {
        key: 'apiKey',
        label: 'Subscription Key',
        type: 'password',
        required: true,
        tips: 'ttsAzureKeyTips',
        placeholder: 'phTtsApiKey',
      },
      {
        key: 'endpoint',
        label: 'Endpoint',
        type: 'url',
        required: false,
        tips: 'ttsAzureEndpointTips',
        placeholder: 'https://eastasia.tts.speech.microsoft.com',
      },
      {
        // Microsoft Neural voice names (same naming convention as Edge); defaults to common Chinese/English voices.
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue:
          'zh-CN-XiaoxiaoNeural, zh-CN-YunxiNeural, zh-CN-YunyangNeural, zh-CN-XiaoyiNeural, en-US-AriaNeural, en-US-GuyNeural, en-US-JennyNeural',
        tips: 'ttsVoicesAzureTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
    ],
  },
  {
    id: TTS_VOLCENGINE,
    name: 'Volcengine Doubao TTS',
    shortName: 'Doubao TTS',
    isBuiltin: true,
    icon: '🌋',
    iconImg: '/images/providers/volcengine-color.svg',
    // Branded hard singleton: single API Key from the new Doubao Speech console (same key system as Doubao ASR).
    // The voice list API belongs to the console OpenAPI (AK/SK signature), incompatible with the speech API Key -> no online fetching.
    docsUrl: 'https://www.volcengine.com/docs/6561/1257544',
    capabilities: {
      speedControl: 'native', // audio_params.speech_rate [-50, 100] <-> speed multiplier [0.5, 2.0]
      clone: true, // Voice cloning 2.0 (S_ voices + seed-icl-2.0 resource routing)
      maxCharsPerRequest: VOLC_TTS_MAX_CHARS,
      concurrency: 2, // Conservative default concurrency limit for character-billed tier
    },
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'ttsVolcKeyTips',
        placeholder: 'phTtsApiKey',
      },
      {
        // Resource version determines available voices and billing SKU (2.0 voices use seed-tts-2.0;
        // 1.0 voices (mars/moon series) use seed-tts-1.0); mismatch returns error 55000000.
        // S_ cloned voices are routed automatically to seed-icl-2.0 in synthesis and do not use this field.
        key: 'resourceId',
        label: 'ttsVolcResource',
        type: 'select',
        required: true,
        defaultValue: 'seed-tts-2.0',
        options: ['seed-tts-2.0', 'seed-tts-1.0', 'seed-tts-1.0-concurr'],
        tips: 'ttsVolcResourceTips',
      },
      {
        // 2.0 general voices (*_uranus_bigtts), prefilled with a balanced mix of Chinese/English and male/female voices.
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue:
          'zh_female_shuangkuaisisi_uranus_bigtts, zh_female_xiaohe_uranus_bigtts, zh_female_vv_uranus_bigtts, zh_male_m191_uranus_bigtts, zh_male_ruyayichen_uranus_bigtts',
        tips: 'ttsVoicesVolcTips',
      },
      {
        // Voice cloning training credentials (optional): training uses legacy dual credentials (X-Api-App-Key +
        // X-Api-Access-Key), coexisting with the single synthesis key; excluded from readiness checks.
        key: 'appId',
        label: 'ttsVolcAppId',
        type: 'text',
        required: false,
        tips: 'ttsVolcAppIdTips',
      },
      {
        key: 'accessToken',
        label: 'ttsVolcAccessToken',
        type: 'password',
        required: false,
        tips: 'ttsVolcAccessTokenTips',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
    ],
  },
  {
    id: TTS_ELEVENLABS,
    name: 'ElevenLabs',
    isBuiltin: true,
    icon: '🎙️',
    iconImg: '/images/providers/elevenlabs.svg',
    // Branded hard singleton: xi-api-key credential; requires proxy for direct access in mainland China.
    voiceListMode: 'replace', // GET /v1/voices returns few account voices; replace list and backfill labels
    docsUrl: 'https://elevenlabs.io/app/voice-library',
    capabilities: {
      speedControl: 'native', // voice_settings.speed (clamped to [0.7, 1.2] inside provider)
      clone: true,
      maxCharsPerRequest: ELEVENLABS_TTS_MAX_CHARS,
      concurrency: 2,
    },
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'ttsElevenKeyTips',
        placeholder: 'phTtsApiKey',
      },
      {
        key: 'model',
        label: 'Model ID',
        type: 'text',
        required: true,
        defaultValue: 'eleven_multilingual_v2',
        tips: 'ttsElevenModelTips',
      },
      {
        // voice_id list: prefilled with official premade general voices (Sarah/George/Adam/Daniel/
        // Charlotte, verified working on free-tier API in 2026-07; Rachel/Aria moved to library
        // voices and return 402 on free tier). Copy custom/cloned voice IDs from dashboard -> Voices.
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue:
          'EXAVITQu4vr4xnSDxMaL, JBFqnCBsd6RMkjVDRZzb, pNInz6obpgDQGcFmaJgB, onwK4e9ZLuTAKqWW03F9, cgSgspJ2msm6clMCkdW9',
        tips: 'ttsVoicesElevenTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: false,
        defaultValue: 'https://api.elevenlabs.io/v1',
        tips: 'ttsElevenApiUrlTips',
        placeholder: 'https://api.elevenlabs.io/v1',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
    ],
  },
  {
    id: TTS_XIAOMI_MIMO,
    name: 'Xiaomi MiMo TTS',
    shortName: 'MiMo TTS',
    isBuiltin: true,
    icon: '🔊',
    iconImg: '/images/providers/xiaomi-mimo.svg',
    docsUrl:
      'https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5',
    capabilities: {
      speedControl: 'none',
      concurrency: 2,
    },
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'ttsXiaomiMimoApiKeyTips',
        placeholder: 'phXiaomiMimoApiKey',
      },
      {
        key: 'model',
        label: 'ttsModel',
        type: 'select',
        options: ['mimo-v2.5-tts'],
        required: true,
        defaultValue: 'mimo-v2.5-tts',
        tips: 'ttsXiaomiMimoModelTips',
      },
      {
        key: 'voices',
        label: 'ttsVoices',
        type: 'text',
        required: true,
        defaultValue:
          '\u51b0\u7cd6, \u8309\u8389, \u82cf\u6253, \u767d\u6866, Mia, Chloe, Milo, Dean',
        tips: 'ttsXiaomiMimoVoicesTips',
      },
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.xiaomimimo.com/v1',
        tips: 'ttsXiaomiMimoApiUrlTips',
        placeholder: 'https://api.xiaomimimo.com/v1',
      },
      {
        key: 'requestTimeoutSec',
        label: 'asrRequestTimeout',
        type: 'number',
        required: false,
        defaultValue: 60,
        step: 10,
        tips: 'ttsRequestTimeoutTips',
      },
      {
        key: 'concurrency',
        label: 'asrConcurrency',
        type: 'number',
        required: false,
        defaultValue: 2,
        step: 1,
        tips: 'ttsConcurrencyTips',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        required: false,
        defaultValue: 0.7,
        step: 0.1,
        tips: 'ttsXiaomiMimoRequestIntervalTips',
      },
    ],
  },
];

/** Get provider type definition by id. */
export function getTtsProviderType(
  type: string | undefined,
): TtsProviderType | undefined {
  if (!type) return undefined;
  return TTS_PROVIDER_TYPES.find((t) => t.id === type);
}

/** Get capabilities for a provider type (unknown types fall back to safest defaults: no pre-control, serial). */
export function getTtsCapabilities(type: string | undefined): TtsCapabilities {
  return (
    getTtsProviderType(type)?.capabilities ?? {
      speedControl: 'none',
      concurrency: 1,
    }
  );
}

/** Optional provider pacing in milliseconds; legacy providers default to no delay. */
export function resolveTtsRequestIntervalMs(provider: TtsProvider): number {
  return Math.max(0, Number(provider.requestInterval) || 0) * 1000;
}

/** Named preset (mirrors ASR_PROVIDER_PRESETS): only needed for protocol-based providers. */
export interface TtsProviderPreset {
  id: string;
  name: string;
  icon?: string;
  iconImg?: string;
  values: Record<string, string>;
}

export const TTS_PROVIDER_PRESETS: Record<string, TtsProviderPreset[]> = {
  [TTS_OPENAI_COMPATIBLE]: [
    {
      id: 'openai',
      name: 'OpenAI',
      icon: '🤖',
      iconImg: '/images/providers/openai.svg',
      values: {
        apiUrl: 'https://api.openai.com/v1',
        model: 'tts-1',
        voices: 'alloy, echo, fable, onyx, nova, shimmer',
      },
    },
    {
      id: 'siliconflow',
      name: 'SiliconFlow',
      icon: '🧊',
      iconImg: '/images/providers/siliconcloud-color.svg',
      values: {
        apiUrl: 'https://api.siliconflow.cn/v1',
        model: 'FunAudioLLM/CosyVoice2-0.5B',
        voices:
          'FunAudioLLM/CosyVoice2-0.5B:alex, FunAudioLLM/CosyVoice2-0.5B:anna, FunAudioLLM/CosyVoice2-0.5B:bella, FunAudioLLM/CosyVoice2-0.5B:benjamin',
      },
    },
  ],
};

/** Get named presets for a provider type (empty array if none). */
export function getTtsPresetsForType(
  typeId: string | undefined,
): TtsProviderPreset[] {
  if (!typeId) return [];
  return TTS_PROVIDER_PRESETS[typeId] ?? [];
}

/** Build a new provider instance from type + optional preset (mirrors buildInstanceFromPreset). */
export function buildTtsInstanceFromPreset(
  type: TtsProviderType,
  preset?: TtsProviderPreset,
  idFactory: () => string = () => `tts_${Date.now()}`,
): TtsProvider {
  const instance: TtsProvider = {
    id: idFactory(),
    name: preset?.name ?? type.name,
    type: type.id,
    ...(preset ? { presetId: preset.id } : {}),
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

/**
 * Built-in premade voice id -> label map (ElevenLabs default prefill set, verified
 * available on free accounts in 2026-07): display fallback before account voices are fetched.
 */
export const ELEVENLABS_PREMADE_VOICE_LABELS: Record<string, string> = {
  EXAVITQu4vr4xnSDxMaL: 'Sarah',
  JBFqnCBsd6RMkjVDRZzb: 'George',
  pNInz6obpgDQGcFmaJgB: 'Adam',
  onwK4e9ZLuTAKqWW03F9: 'Daniel',
  cgSgspJ2msm6clMCkdW9: 'Charlotte',
};

/**
 * Doubao 2.0 voice catalog (voice_type -> display name, per official voice list):
 * No online fetch channel (voice list uses console OpenAPI signing) -> this static
 * catalog serves both "label display in tags/dropdowns" and "input autocomplete".
 * Includes only 2.0 voices (*_uranus_bigtts, matching default resource seed-tts-2.0;
 * each verified synthesizable on real devices in 2026-07); hundreds of 1.0 voices are
 * omitted and can be copied via the "Voice Docs" external link.
 */
export const VOLC_TTS_VOICE_LABELS: Record<string, string> = {
  zh_female_shuangkuaisisi_uranus_bigtts: 'Crisp Sisi 2.0',
  zh_female_xiaohe_uranus_bigtts: 'Xiaohe 2.0',
  zh_female_vv_uranus_bigtts: 'Vivi 2.0',
  zh_female_cancan_uranus_bigtts: 'Intellectual Cancan 2.0',
  zh_female_qingxinnvsheng_uranus_bigtts: 'Fresh Female 2.0',
  zh_female_linjianvhai_uranus_bigtts: 'Girl Next Door 2.0',
  zh_female_tianmeixiaoyuan_uranus_bigtts: 'Sweet Xiaoyuan 2.0',
  zh_female_tianmeitaozi_uranus_bigtts: 'Sweet Peach 2.0',
  zh_female_meilinvyou_uranus_bigtts: 'Charming Girlfriend 2.0',
  zh_female_liuchangnv_uranus_bigtts: 'Fluent Female 2.0',
  zh_female_mizai_uranus_bigtts: 'Detective Mizai 2.0',
  zh_male_m191_uranus_bigtts: 'Yunzhou 2.0',
  zh_male_ruyayichen_uranus_bigtts: 'Refined Yichen 2.0',
  zh_male_taocheng_uranus_bigtts: 'Xiaotian 2.0',
  zh_male_liufei_uranus_bigtts: 'Liu Fei 2.0',
  zh_male_shaonianzixin_uranus_bigtts: 'Young Zixin 2.0',
  zh_male_sunwukong_uranus_bigtts: 'Monkey King 2.0',
  zh_male_dayi_uranus_bigtts: 'Dayi 2.0',
  en_male_tim_uranus_bigtts: 'Tim 2.0 (English Only)',
};

/** Get built-in voice label map by provider type (display fallback when not fetched or unavailable). */
const BUILTIN_VOICE_LABELS_BY_TYPE: Record<string, Record<string, string>> = {
  [TTS_ELEVENLABS]: ELEVENLABS_PREMADE_VOICE_LABELS,
  [TTS_VOLCENGINE]: VOLC_TTS_VOICE_LABELS,
};

/** Built-in voice label map for a type (fallback source for config panel labels and input autocomplete). */
export function getBuiltinTtsVoiceLabels(
  typeId: string | undefined,
): Record<string, string> {
  return BUILTIN_VOICE_LABELS_BY_TYPE[typeId ?? ''] ?? {};
}

/**
 * Parse an instance's voice display label map (`voiceLabels`: JSON string or object, id -> name).
 * Backfilled via "Fetch Voices" for providers with opaque voice_ids like ElevenLabs; returns {} on parse failure.
 */
export function parseTtsVoiceLabels(
  provider: (Partial<TtsProvider> & { voiceLabels?: unknown }) | undefined,
): Record<string, string> {
  const raw = provider?.voiceLabels;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k && typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

/** Voice display label: instance map -> built-in map (by type) -> raw id. */
export function resolveTtsVoiceLabel(
  provider: (Partial<TtsProvider> & { voiceLabels?: unknown }) | undefined,
  voiceId: string,
): string {
  return (
    parseTtsVoiceLabels(provider)[voiceId] ??
    BUILTIN_VOICE_LABELS_BY_TYPE[provider?.type ?? '']?.[voiceId] ??
    voiceId
  );
}

/**
 * Parse an instance's voice candidate pool: split tolerantly on comma/ideographic comma/semicolon/newline, trim and deduplicate.
 * Returns [] when empty (callers treat this as "no voices configured").
 */
export function parseTtsVoices(
  provider: (Partial<TtsProvider> & { voices?: unknown }) | undefined,
): string[] {
  const raw = provider?.voices;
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
 * Readiness check: configured when all required fields are non-empty (at least one voice).
 * Edge has no credential fields and all required fields have defaults -> ready on creation (zero-config).
 */
export function isTtsProviderConfigured(
  provider: TtsProvider | undefined,
  type?: TtsProviderType,
): boolean {
  if (!provider) return false;
  const def = type ?? getTtsProviderType(provider.type);
  if (!def) return false;
  return def.fields
    .filter((f) => f.required)
    .every((f) => {
      if (f.key === 'voices') return parseTtsVoices(provider).length > 0;
      const v = provider[f.key];
      return v !== undefined && v !== null && String(v).trim() !== '';
    });
}

/** Deduplicate instance names (same semantics as asrProvider.nextInstanceName). */
export function nextTtsInstanceName(
  existing: Pick<TtsProvider, 'name'>[] | undefined,
  base: string,
): string {
  const names = new Set((existing ?? []).map((p) => p.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

// ── Left-sidebar item model for the "Dubbing Services" page (mirrors asrProvider's CloudEngineView) ──
//
// Each item = one directly editable form:
// - Branded type (Edge TTS) -> one item;
// - Protocol type (OpenAI Compatible) -> one fixed slot item per preset (OpenAI / SiliconFlow),
//   plus per-instance items created via "Add Custom" (extensible to more endpoints);
// - Orphan instances for retired types -> one fallback item per type (inspectable and removable).

export const TTS_VIEW_PREFIX = 'tts:';

export function ttsViewId(typeId: string): string {
  return `${TTS_VIEW_PREFIX}${typeId}`;
}

export function ttsPresetViewId(typeId: string, presetId: string): string {
  return `${TTS_VIEW_PREFIX}${typeId}:${presetId}`;
}

export function ttsCustomViewId(typeId: string, instanceId: string): string {
  return `${TTS_VIEW_PREFIX}${typeId}:i:${instanceId}`;
}

/** Extract type id (first segment) from any TTS provider view id; returns null if outside this scheme. */
export function ttsViewTypeId(viewId: string | undefined): string | null {
  if (!viewId || !viewId.startsWith(TTS_VIEW_PREFIX)) return null;
  const typeId = viewId.slice(TTS_VIEW_PREFIX.length).split(':')[0];
  return typeId || null;
}

export interface TtsEngineView {
  viewId: string;
  kind: 'brand' | 'preset' | 'custom' | 'orphan';
  type: TtsProviderType;
  label: string;
  icon?: string;
  iconImg?: string;
  preset?: TtsProviderPreset;
  instance?: TtsProvider;
  orphanInstances?: TtsProvider[];
  configured: boolean;
  /** Unstable channels like Edge (trial-tier badge passed to sidebar/panel). */
  unstable?: boolean;
}

/**
 * Build the "Online Services" group item list. Pure function for TtsServicesTab rendering and unit tests.
 * Slot claiming: an instance's `presetId` explicitly points to that preset (tagged when the slot is materialized).
 */
export function buildTtsViews(
  providers?: TtsProvider[],
  types: TtsProviderType[] = TTS_PROVIDER_TYPES,
  presetsByType: Record<string, TtsProviderPreset[]> = TTS_PROVIDER_PRESETS,
): TtsEngineView[] {
  const list = providers ?? [];
  const knownIds = new Set(types.map((t) => t.id));
  const views: TtsEngineView[] = [];

  for (const type of types) {
    const instances = list.filter((p) => p.type === type.id);

    if (!type.multiInstance) {
      const instance = instances[0];
      views.push({
        viewId: ttsViewId(type.id),
        kind: 'brand',
        type,
        label: type.shortName ?? type.name,
        icon: type.icon,
        iconImg: type.iconImg,
        instance,
        configured: instance ? isTtsProviderConfigured(instance, type) : false,
        unstable: type.unstable,
      });
      continue;
    }

    const presets = presetsByType[type.id] ?? [];
    const claimed = new Set<string>();
    for (const preset of presets) {
      const instance = instances.find(
        (p) => !claimed.has(p.id) && p.presetId === preset.id,
      );
      if (instance) claimed.add(instance.id);
      views.push({
        viewId: ttsPresetViewId(type.id, preset.id),
        kind: 'preset',
        type,
        label: preset.name,
        icon: preset.icon ?? type.icon,
        iconImg: preset.iconImg ?? type.iconImg,
        preset,
        instance,
        configured: instance ? isTtsProviderConfigured(instance, type) : false,
        unstable: type.unstable,
      });
    }
    for (const instance of instances) {
      if (claimed.has(instance.id)) continue;
      views.push({
        viewId: ttsCustomViewId(type.id, instance.id),
        kind: 'custom',
        type,
        label: instance.name,
        instance,
        configured: isTtsProviderConfigured(instance, type),
        unstable: type.unstable,
      });
    }
  }

  // Orphan type fallback: legacy instances whose type was removed are grouped at the end (inspectable/removable, always unconfigured).
  const orphanByType = new Map<string, TtsProvider[]>();
  for (const p of list) {
    if (knownIds.has(p.type)) continue;
    const arr = orphanByType.get(p.type);
    if (arr) arr.push(p);
    else orphanByType.set(p.type, [p]);
  }
  orphanByType.forEach((orphanInstances, typeId) => {
    views.push({
      viewId: ttsViewId(typeId),
      kind: 'orphan',
      type: {
        id: typeId,
        name: typeId,
        fields: [],
        capabilities: { speedControl: 'none' },
      },
      label: typeId,
      orphanInstances,
      configured: false,
    });
  });
  return views;
}
