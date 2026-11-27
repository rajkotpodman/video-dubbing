import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import {
  DEFAULT_DOWNLOAD_ENDPOINTS,
  type DownloadEndpointConfig,
} from '../../types/downloadConfig';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export interface ModelInfo {
  name: string;
  size: string;
  needsCoreML: boolean;
  isQuantized?: boolean;
  isEnglishOnly?: boolean;
}

export interface ModelCategory {
  id: string;
  speed: number;
  quality: number;
  minRAM: number;
  models: ModelInfo[];
}

export const modelCategories: ModelCategory[] = [
  {
    id: 'tiny',
    speed: 5,
    quality: 2,
    minRAM: 2,
    models: [
      { name: 'tiny', size: '75 MB', needsCoreML: true },
      {
        name: 'tiny-q5_1',
        size: '32.2 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'tiny-q8_0',
        size: '43.5 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'tiny.en',
        size: '77.7 MB',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'tiny.en-q5_1',
        size: '32.2 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'tiny.en-q8_0',
        size: '43.6 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'base',
    speed: 4,
    quality: 3,
    minRAM: 4,
    models: [
      { name: 'base', size: '148 MB', needsCoreML: true },
      {
        name: 'base-q5_1',
        size: '59.7 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'base-q8_0',
        size: '81.8 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'base.en',
        size: '148 MB',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'base.en-q5_1',
        size: '59.7 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'base.en-q8_0',
        size: '81.8 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'small',
    speed: 3,
    quality: 4,
    minRAM: 6,
    models: [
      { name: 'small', size: '488 MB', needsCoreML: true },
      {
        name: 'small-q5_1',
        size: '190 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'small-q8_0',
        size: '264 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'small.en',
        size: '488 MB',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'small.en-q5_1',
        size: '190 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'small.en-q8_0',
        size: '264 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'medium',
    speed: 2,
    quality: 5,
    minRAM: 10,
    models: [
      { name: 'medium', size: '1.53 GB', needsCoreML: true },
      {
        name: 'medium-q5_0',
        size: '539 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'medium-q8_0',
        size: '823 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'medium.en',
        size: '1.53 GB',
        needsCoreML: true,
        isEnglishOnly: true,
      },
      {
        name: 'medium.en-q5_0',
        size: '539 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
      {
        name: 'medium.en-q8_0',
        size: '823 MB',
        needsCoreML: false,
        isQuantized: true,
        isEnglishOnly: true,
      },
    ],
  },
  {
    id: 'largeTurbo',
    speed: 3,
    quality: 5,
    minRAM: 10,
    models: [
      { name: 'large-v3-turbo', size: '1.62 GB', needsCoreML: true },
      {
        name: 'large-v3-turbo-q5_0',
        size: '574 MB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'large-v3-turbo-q8_0',
        size: '874 MB',
        needsCoreML: false,
        isQuantized: true,
      },
    ],
  },
  {
    id: 'large',
    speed: 1,
    quality: 5,
    minRAM: 16,
    models: [
      { name: 'large-v3', size: '3.1 GB', needsCoreML: true },
      {
        name: 'large-v3-q5_0',
        size: '1.08 GB',
        needsCoreML: false,
        isQuantized: true,
      },
      { name: 'large-v2', size: '3.09 GB', needsCoreML: true },
      {
        name: 'large-v2-q5_0',
        size: '1.08 GB',
        needsCoreML: false,
        isQuantized: true,
      },
      {
        name: 'large-v2-q8_0',
        size: '1.66 GB',
        needsCoreML: false,
        isQuantized: true,
      },
      { name: 'large-v1', size: '3.09 GB', needsCoreML: true },
    ],
  },
];

export const models = modelCategories.flatMap((cat) => cat.models);

export function getRecommendedCategory(totalMemoryGB: number): string {
  if (totalMemoryGB >= 16) return 'largeTurbo';
  if (totalMemoryGB >= 10) return 'small';
  if (totalMemoryGB >= 6) return 'small';
  if (totalMemoryGB >= 4) return 'base';
  return 'tiny';
}

export const needsCoreML = (model: string) => {
  const modelInfo = models.find((m) => m.name === model);
  return modelInfo ? modelInfo.needsCoreML : false;
};

/**
 * Supported language list (frontend use)
 * Structure: uses `value` as the default language code for each platform;
 * only defines a platform key when its code differs from `value`, or sets it to `null` if unsupported
 */
export const supportedLanguage = [
  // most commonly used languages
  { name: 'Chinese', value: 'zh' },
  { name: 'English', value: 'en' },
  { name: 'Japanese', value: 'ja', baidu: 'jp' },
  { name: 'Korean', value: 'ko', baidu: 'kor' },
  { name: 'French', value: 'fr', baidu: 'fra' },
  { name: 'german', value: 'de' },
  { name: 'spanish', value: 'es', baidu: 'spa' },
  { name: 'Russian', value: 'ru' },
  { name: 'portuguese', value: 'pt' },
  { name: 'Italian', value: 'it' },

  // Other European languages
  { name: 'Dutch', value: 'nl' },
  { name: 'Polish', value: 'pl' },
  { name: 'turkish', value: 'tr', baidu: null },
  { name: 'Swedish', value: 'sv', baidu: 'swe' },
  { name: 'Czech', value: 'cs' },
  { name: 'danish', value: 'da', baidu: 'dan' },
  { name: 'Finnish', value: 'fi', baidu: 'fin' },
  { name: 'greek', value: 'el' },
  { name: 'hungarian', value: 'hu' },
  { name: 'norwegian', value: 'no', baidu: null },
  { name: 'Romanian', value: 'ro', baidu: 'rom' },
  { name: 'Slovak', value: 'sk', baidu: null },
  { name: 'Croatian', value: 'hr', baidu: null },
  { name: 'Serbian', value: 'sr', baidu: null },
  { name: 'slovenian', value: 'sl', baidu: 'slo' },
  { name: 'Bulgarian', value: 'bg', baidu: 'bul' },
  { name: 'Ukrainian', value: 'uk', baidu: null },
  { name: 'estonian', value: 'et', baidu: 'est' },
  { name: 'Latvian', value: 'lv', baidu: null },
  { name: 'Lithuanian', value: 'lt', baidu: null },

  // asian languages
  { name: 'hindi', value: 'hi', baidu: null },
  { name: 'Thai', value: 'th' },
  { name: 'Vietnamese', value: 'vi', baidu: 'vie' },
  { name: 'Indonesian', value: 'id', baidu: null },
  { name: 'Malay', value: 'ms', baidu: null },
  { name: 'tamil', value: 'ta', baidu: null },
  { name: 'Urdu', value: 'ur', baidu: null },
  { name: 'marathi', value: 'mr', baidu: null },

  // middle eastern languages
  { name: 'arabic', value: 'ar', baidu: 'ara' },
  { name: 'hebrew', value: 'he', baidu: null },
  { name: 'Persian', value: 'fa', baidu: null },

  // other languages
  { name: 'Afrikaner', value: 'af', baidu: null },
  { name: 'Catalan', value: 'ca', baidu: null },
  { name: 'galician', value: 'gl', baidu: null },
  { name: 'Tagalog', value: 'tl', baidu: null },
  { name: 'Swahili', value: 'sw', baidu: null },
  { name: 'Welsh', value: 'cy', baidu: null },
  { name: 'Mongolian', value: 'mn', baidu: null, volc: null },
  {
    name: 'Traditional Chinese',
    value: 'zh-Hant',
    baidu: 'cht',
    aliyun: 'zh-tw',
    google: 'zh-TW',
  },
  // Cantonese: mainly used as a Whisper speech recognition source language; Google does not support translating into Cantonese, so mark as unsupported
  { name: 'Cantonese', value: 'yue', google: null },
];

// Translation platform type
type TranslateProvider = 'baidu' | 'volc' | 'aliyun' | 'google' | 'doubao';

/**
 * Language code conversion helper
 * Logic: if the target platform has an explicit mapping, use it (including `null` for unsupported); otherwise fall back to `value`
 */
export const convertLanguageCode = (
  code: string,
  target: TranslateProvider,
): string | null => {
  const lang = supportedLanguage.find((lang) => lang.value === code);
  if (!lang) return code;

  // Check if there is an explicit mapping defined for the platform (including null)
  if (target in lang) {
    return lang[target] as string | null;
  }

  // Not explicitly defined; use value as default
  return lang.value;
};

export const openUrl = (url) => {
  window?.ipc?.send('openUrl', url);
};

export const gitCloneSteps = {
  'Compressing objects': 'Package file',
  'Receiving objects': 'Download file',
  'Resolving deltas': 'Unzip the file',
  'Updating workdir': 'update file',
};

export const isSubtitleFile = (filePath) => {
  return (
    filePath?.endsWith('.srt') ||
    filePath?.endsWith('.ass') ||
    filePath?.endsWith('.ssa') ||
    filePath?.endsWith('.vtt') ||
    filePath?.endsWith('.lrc') ||
    filePath?.endsWith('.txt')
  );
};

// Audio-only extensions: the proofreading UI renders a compact audio player accordingly to avoid an empty black video frame taking up space
const AUDIO_FILE_EXTENSIONS = [
  'mp3',
  'wav',
  'ogg',
  'aac',
  'wma',
  'flac',
  'm4a',
  'aiff',
  'ape',
  'opus',
  'ac3',
  'amr',
  'au',
];

export const isAudioPath = (filePath?: string): boolean => {
  if (!filePath) return false;
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return AUDIO_FILE_EXTENSIONS.includes(ext);
};

export const getModelDownloadUrl = (
  modelName: string,
  source: 'hf-mirror' | 'huggingface',
  endpoints: Pick<
    DownloadEndpointConfig,
    'huggingFaceMirror' | 'huggingFaceOfficial'
  > = DEFAULT_DOWNLOAD_ENDPOINTS,
) => {
  // `base` includes the protocol (e.g., https://hf-mirror.com), matching the mirror configured by the user on the settings page.
  const base =
    source === 'hf-mirror'
      ? endpoints.huggingFaceMirror
      : endpoints.huggingFaceOfficial;
  return `${base}/ggerganov/whisper.cpp/resolve/main/ggml-${modelName.toLowerCase()}.bin?download=true`;
};

// Add supported file extension constants
export const SUPPORTED_FILE_EXTENSIONS = [
  // video format
  'mp4',
  'avi',
  'mov',
  'mkv',
  'flv',
  'wmv',
  'webm',
  // audio format
  'mp3',
  'wav',
  'ogg',
  'aac',
  'wma',
  'flac',
  'm4a',
  'aiff',
  'ape',
  'opus',
  'ac3',
  'amr',
  'au',
  'mid',
  // Other common formats
  '3gp',
  'asf',
  'rm',
  'rmvb',
  'vob',
  'ts',
  'mts',
  'm2ts',
  // subtitle format
  'srt',
  'vtt',
  'ass',
  'ssa',
  'lrc',
  'txt',
] as const;

// Add file filtering method
export const filterSupportedFiles = (files: File[]) => {
  return Array.from(files).filter((file) => {
    const ext = file.name.toLowerCase().split('.').pop();
    return SUPPORTED_FILE_EXTENSIONS.includes(
      ext as (typeof SUPPORTED_FILE_EXTENSIONS)[number],
    );
  });
};
