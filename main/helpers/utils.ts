import path from 'path';
import { app } from 'electron';
import os from 'os';
import { spawn } from 'child_process';
import { renderTemplate } from './template';
import { DEFAULT_TRANSLATE_CONTENT } from '../../types/translateContent';

export { renderTemplate } from './template';

/**
 * List of sensitive field names (lowercase, for case-insensitive matching)
 * Includes field names for API keys, passwords, tokens, and other sensitive data
 */
const SENSITIVE_FIELDS = [
  'apikey',
  'apisecret',
  'secret',
  'secretkey',
  'password',
  'token',
  'accesstoken',
  'accesskey',
  'accesskeysecret',
  'authorization',
  'bearer',
  'credential',
  'credentials',
  'privatekey',
  'private_key',
  'api_key',
  'api_secret',
  'secret_key',
  'access_token',
  'access_key',
];

/**
 * Check whether a field name is sensitive
 */
function isSensitiveField(fieldName: string): boolean {
  const lowerFieldName = fieldName.toLowerCase();
  return SENSITIVE_FIELDS.some(
    (sensitive) =>
      lowerFieldName === sensitive || lowerFieldName.includes(sensitive),
  );
}

/**
 * Mask sensitive values
 * Keeps the first 2 and last 2 characters, replacing the middle with ****
 */
function maskValue(value: string): string {
  if (!value || typeof value !== 'string') {
    return value;
  }

  const length = value.length;
  if (length <= 4) {
    return '****';
  }

  const visibleChars = Math.min(2, Math.floor(length / 4));
  const prefix = value.substring(0, visibleChars);
  const suffix = value.substring(length - visibleChars);
  return `${prefix}****${suffix}`;
}

/**
 * Recursively traverse an object and mask sensitive fields
 * @param obj Target object to sanitize
 * @param maxDepth Maximum recursion depth to guard against circular references
 */
export function sanitizeObject(obj: any, maxDepth: number = 10): any {
  if (maxDepth <= 0) {
    return '[Max depth exceeded]';
  }

  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj !== 'object') {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObject(item, maxDepth - 1));
  }

  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isSensitiveField(key)) {
      // Mask sensitive field
      sanitized[key] =
        typeof value === 'string' ? maskValue(value) : '[REDACTED]';
    } else if (typeof value === 'object' && value !== null) {
      // Recursively sanitize nested object
      sanitized[key] = sanitizeObject(value, maxDepth - 1);
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

/**
 * Sanitize log messages by masking sensitive values
 * Supports JSON objects embedded in strings and common sensitive key-value patterns
 */
export function sanitizeLogMessage(message: string): string {
  if (!message || typeof message !== 'string') {
    return message;
  }

  let sanitized = message;

  // Try to detect and sanitize JSON objects
  const jsonPattern = /\{[\s\S]*\}/g;
  const jsonMatches = message.match(jsonPattern);

  if (jsonMatches) {
    for (const jsonStr of jsonMatches) {
      try {
        const parsed = JSON.parse(jsonStr);
        const sanitizedObj = sanitizeObject(parsed);
        sanitized = sanitized.replace(
          jsonStr,
          JSON.stringify(sanitizedObj, null, 2),
        );
      } catch {
        // Not valid JSON, continue to next match
      }
    }
  }

  // Handle common sensitive patterns (e.g. apiKey: "xxx", "apiKey": "xxx")
  const sensitivePatterns = SENSITIVE_FIELDS.map((field) => {
    // Match patterns like key: "value", key: 'value', or "key": "value"
    const pattern = new RegExp(
      `(["']?${field}["']?\\s*[:=]\\s*)["']([^"']+)["']`,
      'gi',
    );
    return { field, pattern };
  });

  for (const { pattern } of sensitivePatterns) {
    sanitized = sanitized.replace(pattern, (match, prefix, value) => {
      return `${prefix}"${maskValue(value)}"`;
    });
  }

  return sanitized;
}

export const isDarwin = () => os.platform() === 'darwin';

export const isWin32 = () => os.platform() === 'win32';

export const isAppleSilicon = () => {
  return os.platform() === 'darwin' && os.arch() === 'arm64';
};

export const getExtraResourcesPath = () => {
  // A production renderer can also run from `nextron build --no-pack`.
  // Only packaged apps have resources copied into Electron's Resources folder.
  return app.isPackaged
    ? path.join(process.resourcesPath, 'extraResources')
    : path.join(app.getAppPath(), 'extraResources');
};

export function runCommand(command, args, onProcess = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    const sendProgress = throttle((data) => {
      onProcess && onProcess(data?.toString());
    }, 300);
    child.stdout.on('data', (data) => {
      // console.log(`${data} \n`);
      sendProgress(data);
    });

    child.stderr.on('data', (data) => {
      // console.error(`${data} \n`);
      sendProgress(data);
    });

    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${command} ${args.join(' ')} process error ${code}`));
      } else {
        resolve(true);
      }
    });
  });
}

function throttle(func, limit) {
  let lastFunc;
  let lastRan;
  return function (...args) {
    const context = this;
    if (!lastRan) {
      func.apply(context, args);
      lastRan = Date.now();
    } else {
      clearTimeout(lastFunc);
      lastFunc = setTimeout(
        function () {
          if (Date.now() - lastRan >= limit) {
            func.apply(context, args);
            lastRan = Date.now();
          }
        },
        limit - (Date.now() - lastRan),
      );
    }
  };
}

// Removed processFile function

export const defaultUserConfig = {
  sourceLanguage: 'en',
  targetLanguage: 'zh',
  customTargetSrtFileName: '${fileName}.${targetLanguage}',
  customSourceSrtFileName: '${fileName}.${sourceLanguage}',
  // Per-task engine: task carries its engine and backend resolves/runs it (defaults to builtin; task page refines based on "last used")
  transcriptionEngine: 'builtin',
  model: 'tiny',
  // Prefer extracting embedded text subtitles directly by default; users can disable per task to force ASR.
  useEmbeddedSubtitles: true,
  translateProvider: 'autoFree',
  // Factory default outputs translation only (3.8 behavior); bilingual layout is explicitly chosen and remembered by the user, not forced by task type.
  translateContent: DEFAULT_TRANSLATE_CONTENT,
  maxConcurrentTasks: 1,
  sourceSrtSaveOption: 'noSave',
  targetSrtSaveOption: 'fileNameWithLang',
  subtitleOutputFormat: 'srt',
  maxSubtitleChars: 0,
  removeChinesePunctuation: false,
  speakerDiarization: false,
  speakerDiarizationCount: 0,
  speakerDiarizationEmbedInSubtitle: false,
};

export function getSrtFileName(
  option: string,
  fileName: string,
  language: string,
  customFileName: string,
  templateData: { [key: string]: string },
): string {
  switch (option) {
    case 'noSave':
      return `${fileName}_temp`;
    case 'fileName':
      return fileName;
    case 'fileNameWithLang':
      return `${fileName}.${language}`;
    case 'custom':
      return renderTemplate(customFileName, templateData);
    default:
      return `${fileName}_temp`;
  }
}

/**
 * Supported languages list
 * Optimized structure: defaults to `value` as the language code for each platform
 * Explicit overrides are defined only when a platform code differs from `value`; `null` means unsupported
 *
 * Youdao web API only supports 17 languages: tested on 2026-10-13 for every language code as both source and target;
 * any code returning code 40 in both directions is marked `null`; Youdao's Simplified/Traditional Chinese codes are zh-CHS / zh-CHT.
 * Mapped languages are not guaranteed to support arbitrary pairs; unsupported pairs return server code 21 / 40 at runtime.
 */
export const supportedLanguage = [
  // Most common languages
  // Xunfei MT uses cn (not zh) for Simplified Chinese; Niutrans/Tencent use zh; Bing uses zh-Hans
  {
    name: 'Chinese',
    value: 'zh',
    xunfei: 'cn',
    bing: 'zh-Hans',
    youdao: 'zh-CHS',
    qwenMt: 'Chinese',
  },
  { name: 'English', value: 'en', qwenMt: 'English' },
  { name: 'Japanese', value: 'ja', baidu: 'jp', qwenMt: 'Japanese' },
  { name: 'Korean', value: 'ko', baidu: 'kor', qwenMt: 'Korean' },
  { name: 'French', value: 'fr', baidu: 'fra', qwenMt: 'French' },
  { name: 'German', value: 'de', qwenMt: 'German' },
  { name: 'Spanish', value: 'es', baidu: 'spa', qwenMt: 'Spanish' },
  { name: 'Russian', value: 'ru', qwenMt: 'Russian' },
  { name: 'Portuguese', value: 'pt', qwenMt: 'Portuguese' },
  { name: 'Italian', value: 'it', qwenMt: 'Italian' },

  // Other European languages
  { name: 'Dutch', value: 'nl', qwenMt: 'Dutch' },
  { name: 'Polish', value: 'pl', youdao: null, qwenMt: 'Polish' },
  {
    name: 'Turkish',
    value: 'tr',
    youdao: null,
    baidu: null,
    qwenMt: 'Turkish',
  },
  {
    name: 'Swedish',
    value: 'sv',
    youdao: null,
    baidu: 'swe',
    qwenMt: 'Swedish',
  },
  { name: 'Czech', value: 'cs', youdao: null, qwenMt: 'Czech' },
  { name: 'Danish', value: 'da', youdao: null, baidu: 'dan', qwenMt: 'Danish' },
  {
    name: 'Finnish',
    value: 'fi',
    youdao: null,
    baidu: 'fin',
    qwenMt: 'Finnish',
  },
  { name: 'Greek', value: 'el', youdao: null, doubao: null, qwenMt: 'Greek' },
  { name: 'Hungarian', value: 'hu', youdao: null, qwenMt: 'Hungarian' },
  {
    name: 'Norwegian',
    value: 'no',
    youdao: null,
    baidu: null,
    doubao: 'nb',
    bing: 'nb',
    qwenMt: 'Norwegian Bokmål',
  },
  {
    name: 'Romanian',
    value: 'ro',
    youdao: null,
    baidu: 'rom',
    qwenMt: 'Romanian',
  },
  {
    name: 'Slovak',
    value: 'sk',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Slovak',
  },
  {
    name: 'Croatian',
    value: 'hr',
    youdao: null,
    baidu: null,
    qwenMt: 'Croatian',
  },
  {
    name: 'Serbian',
    value: 'sr',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Serbian',
  },
  {
    name: 'Slovenian',
    value: 'sl',
    youdao: null,
    baidu: 'slo',
    doubao: null,
    qwenMt: 'Slovenian',
  },
  {
    name: 'Bulgarian',
    value: 'bg',
    youdao: null,
    baidu: 'bul',
    doubao: null,
    qwenMt: 'Bulgarian',
  },
  {
    name: 'Ukrainian',
    value: 'uk',
    youdao: null,
    baidu: null,
    qwenMt: 'Ukrainian',
  },
  {
    name: 'Estonian',
    value: 'et',
    youdao: null,
    baidu: 'est',
    doubao: null,
    qwenMt: 'Estonian',
  },
  {
    name: 'Latvian',
    value: 'lv',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Latvian',
  },
  {
    name: 'Lithuanian',
    value: 'lt',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Lithuanian',
  },

  // Asian languages
  { name: 'Hindi', value: 'hi', baidu: null, doubao: null, qwenMt: 'Hindi' },
  { name: 'Thai', value: 'th', qwenMt: 'Thai' },
  { name: 'Vietnamese', value: 'vi', baidu: 'vie', qwenMt: 'Vietnamese' },
  { name: 'Indonesian', value: 'id', baidu: null, qwenMt: 'Indonesian' },
  { name: 'Malay', value: 'ms', youdao: null, baidu: null, qwenMt: 'Malay' },
  {
    name: 'Tamil',
    value: 'ta',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Tamil',
  },
  {
    name: 'Urdu',
    value: 'ur',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Urdu',
  },
  {
    name: 'Marathi',
    value: 'mr',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Marathi',
  },

  // Middle Eastern languages
  { name: 'Arabic', value: 'ar', baidu: 'ara', qwenMt: 'Arabic' },
  {
    name: 'Hebrew',
    value: 'he',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Hebrew',
  },
  {
    name: 'Persian',
    value: 'fa',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Western Persian',
  },

  // Other languages
  {
    name: 'Afrikaans',
    value: 'af',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Afrikaans',
  },
  {
    name: 'Catalan',
    value: 'ca',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Catalan',
  },
  {
    name: 'Galician',
    value: 'gl',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Galician',
  },
  {
    name: 'Tagalog',
    value: 'tl',
    youdao: null,
    baidu: null,
    doubao: null,
    bing: 'fil',
    qwenMt: 'Tagalog',
  },
  {
    name: 'Swahili',
    value: 'sw',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Swahili',
  },
  {
    name: 'Welsh',
    value: 'cy',
    youdao: null,
    baidu: null,
    doubao: null,
    qwenMt: 'Welsh',
  },
  {
    name: 'Mongolian',
    value: 'mn',
    youdao: null,
    baidu: null,
    volc: null,
    doubao: null,
    qwenMt: null,
  },
  {
    name: 'Traditional Chinese',
    value: 'zh-Hant',
    youdao: 'zh-CHT',
    baidu: 'cht',
    aliyun: 'zh-tw',
    google: 'zh-TW',
    niutrans: 'cht',
    tencent: 'zh-TW',
    xunfei: 'cht',
    qwenMt: 'Traditional Chinese',
  },
  // Cantonese: primarily used as Whisper ASR source language; Google Translate does not support Cantonese, so mark as unsupported
  {
    name: 'Cantonese',
    value: 'yue',
    youdao: null,
    google: null,
    qwenMt: 'Cantonese',
  },
];

// Translation provider type
type TranslateProvider =
  | 'baidu'
  | 'volc'
  | 'aliyun'
  | 'google'
  | 'bing'
  | 'doubao'
  | 'niutrans'
  | 'tencent'
  | 'xunfei'
  | 'qwenMt'
  | 'youdao';

/**
 * Language code converter
 * Uses the platform's explicit mapping if defined (including `null` for unsupported), otherwise falls back to `value`
 */
export const convertLanguageCode = (
  code: string,
  target: TranslateProvider,
): string | null => {
  const lang = supportedLanguage.find((lang) => lang.value === code);
  if (!lang) return code;

  // Check if this platform has an explicit mapping (including null)
  if (target in lang) {
    return lang[target] as string | null;
  }

  // No explicit mapping; fall back to value as default
  return lang.value;
};
