/**
 * Language Code Detector
 * Automatically detects language codes from filenames
 */

import path from 'path';
import { LanguageDetectionResult } from '../../types/proofread';

// ISO 639-1 language code mapping table
const LANGUAGE_MAP: Record<string, string> = {
  // Common languages
  zh: 'Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
  pt: 'Portuguese',
  it: 'Italian',

  // Other European languages
  nl: 'Dutch',
  pl: 'Polish',
  tr: 'Turkish',
  sv: 'Swedish',
  cs: 'Czech',
  da: 'Danish',
  fi: 'Finnish',
  el: 'Greek',
  hu: 'Hungarian',
  no: 'Norwegian',
  ro: 'Romanian',
  sk: 'Slovak',
  hr: 'Croatian',
  sr: 'Serbian',
  sl: 'Slovenian',
  bg: 'Bulgarian',
  uk: 'Ukrainian',
  et: 'Estonian',
  lv: 'Latvian',
  lt: 'Lithuanian',

  // Asian languages
  hi: 'Hindi',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
  ms: 'Malay',
  ta: 'Tamil',
  ur: 'Urdu',
  mr: 'Marathi',

  // Middle Eastern languages
  ar: 'Arabic',
  he: 'Hebrew',
  fa: 'Persian',

  // Other languages
  af: 'Afrikaans',
  ca: 'Catalan',
  gl: 'Galician',
  tl: 'Tagalog',
  sw: 'Swahili',
  cy: 'Welsh',
  mn: 'Mongolian',
};

// Language code alias mapping (common variants)
const LANGUAGE_ALIASES: Record<string, string> = {
  // Chinese variants
  'zh-cn': 'zh',
  'zh-tw': 'zh',
  'zh-hk': 'zh',
  'zh-hans': 'zh',
  'zh-hant': 'zh',
  chs: 'zh',
  cht: 'zh',
  chi: 'zh',
  chinese: 'zh',
  cn: 'zh',

  // English variants
  'en-us': 'en',
  'en-gb': 'en',
  'en-au': 'en',
  eng: 'en',
  english: 'en',

  // Japanese variants
  jpn: 'ja',
  jap: 'ja',
  japanese: 'ja',
  jp: 'ja',

  // Korean variants
  kor: 'ko',
  korean: 'ko',
  kr: 'ko',

  // French variants
  fra: 'fr',
  fre: 'fr',
  french: 'fr',

  // German variants
  ger: 'de',
  deu: 'de',
  german: 'de',

  // Spanish variants
  spa: 'es',
  spanish: 'es',

  // Russian variants
  rus: 'ru',
  russian: 'ru',

  // Portuguese variants
  por: 'pt',
  'pt-br': 'pt',
  portuguese: 'pt',

  // Italian variants
  ita: 'it',
  italian: 'it',
};

// Common language tag patterns in filenames
const LANGUAGE_PATTERNS = [
  // Standard suffix format: video.en.srt, video.zh-CN.srt
  /\.([a-z]{2}(?:-[a-z]{2,4})?)\.(?:srt|vtt|ass|ssa|lrc)$/i,
  // Underscore format: video_en.srt, video_chinese.srt
  /_([a-z]{2,10})\.(?:srt|vtt|ass|ssa|lrc)$/i,
  // Square bracket format: video[en].srt, video[chinese].srt
  /\[([a-z]{2,10})\]\.(?:srt|vtt|ass|ssa|lrc)$/i,
  // Parenthesis format: video(en).srt, video(chinese).srt
  /\(([a-z]{2,10})\)\.(?:srt|vtt|ass|ssa|lrc)$/i,
  // Dot-separated before extension: video.english.srt
  /\.([a-z]{2,10})\.(?:srt|vtt|ass|ssa|lrc)$/i,
];

/**
 * Detect language from filename
 */
export function detectLanguageFromFilename(
  filePath: string,
): LanguageDetectionResult | null {
  const fileName = path.basename(filePath).toLowerCase();

  for (const pattern of LANGUAGE_PATTERNS) {
    const match = fileName.match(pattern);
    if (match) {
      const detected = match[1].toLowerCase();
      const normalized = normalizeLanguageCode(detected);

      if (normalized && LANGUAGE_MAP[normalized]) {
        return {
          code: normalized,
          name: LANGUAGE_MAP[normalized],
          confidence: 90,
        };
      }
    }
  }

  return null;
}

/**
 * Normalize language code
 */
export function normalizeLanguageCode(code: string): string | null {
  const lower = code.toLowerCase();

  // Direct match for ISO 639-1 code
  if (LANGUAGE_MAP[lower]) {
    return lower;
  }

  // Check aliases
  if (LANGUAGE_ALIASES[lower]) {
    return LANGUAGE_ALIASES[lower];
  }

  // Handle regional codes (e.g., zh-CN -> zh)
  const baseLang = lower.split('-')[0];
  if (LANGUAGE_MAP[baseLang]) {
    return baseLang;
  }

  return null;
}

/**
 * Get language name
 */
export function getLanguageName(code: string): string {
  const normalized = normalizeLanguageCode(code);
  return normalized ? LANGUAGE_MAP[normalized] || code : code;
}

/**
 * Get list of all supported languages
 */
export function getSupportedLanguages(): Array<{ code: string; name: string }> {
  return Object.entries(LANGUAGE_MAP).map(([code, name]) => ({
    code,
    name,
  }));
}

/**
 * Detect language pair from multiple subtitle files
 * @param userSourceLanguage User task source language (optional; 'auto' is treated as unspecified)
 * @param userTargetLanguage User task target language (optional)
 */
export function detectLanguagePair(
  subtitleFiles: string[],
  userSourceLanguage?: string,
  userTargetLanguage?: string,
): {
  source?: string;
  target?: string;
} {
  const languages: Array<{ file: string; lang: LanguageDetectionResult }> = [];

  for (const file of subtitleFiles) {
    const detected = detectLanguageFromFilename(file);
    if (detected) {
      languages.push({ file, lang: detected });
    }
  }

  // If two or more languages are detected, try to determine source and target languages
  if (languages.length >= 2) {
    // Prefer matching the user task language direction when both source and target are in the detected results
    const hasUserSource =
      userSourceLanguage &&
      userSourceLanguage !== 'auto' &&
      languages.some((l) => l.lang.code === userSourceLanguage);
    const hasUserTarget =
      userTargetLanguage &&
      languages.some((l) => l.lang.code === userTargetLanguage);

    if (hasUserSource && hasUserTarget) {
      return {
        source: userSourceLanguage,
        target: userTargetLanguage,
      };
    }

    // Fallback heuristic: English as source language, Chinese as target language
    const enIndex = languages.findIndex((l) => l.lang.code === 'en');
    const zhIndex = languages.findIndex((l) => l.lang.code === 'zh');

    if (enIndex >= 0 && zhIndex >= 0) {
      return {
        source: 'en',
        target: 'zh',
      };
    }

    // Otherwise, use the first detected language as the source language
    return {
      source: languages[0].lang.code,
      target: languages[1].lang.code,
    };
  }

  if (languages.length === 1) {
    return {
      source: languages[0].lang.code,
    };
  }

  return {};
}

/**
 * Validate whether a language code is valid
 */
export function isValidLanguageCode(code: string): boolean {
  return normalizeLanguageCode(code) !== null;
}
