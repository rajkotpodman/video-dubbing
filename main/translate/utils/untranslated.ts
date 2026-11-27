/**
 * Detects whether the AI returned the source text directly as the translation.
 *
 * This is a conservative heuristic: it distinguishes strong and weak evidence by language
 * direction, writing system, and content form to avoid mistakenly sending valid same-script
 * near-translations or content that does not need translation back for re-translation.
 */

import { normalizeForComparison, textSimilarity } from './similarity';

const LETTER = new RegExp('\\p{L}', 'gu');
const WORD = new RegExp('[\\p{L}\\p{M}][\\p{L}\\p{M}\\p{N}]*', 'gu');
const SUBTITLE_MARKUP = /<[^>\r\n]*>|\{\\[^}\r\n]*\}/g;
const URL_OR_EMAIL =
  /(?:https?|ftp):\/\/[^\s<]+|www\.[^\s<]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<]*)?/gi;

/** Minimum letter count required for near-copy detection; exact cross-script copies use a lower threshold. */
export const UNTRANSLATED_MIN_LETTERS = 8;
/** Even when escalating with batch evidence, require at least two letters so single-character interjections are not escalated. */
export const BATCH_COPY_MIN_LETTERS = 2;
/** Near-copies (rather than exact matches) require stronger text evidence. */
export const UNTRANSLATED_NEAR_COPY_MIN_LENGTH = 12;
export const UNTRANSLATED_SIMILARITY_THRESHOLD = 0.9;

const LANGUAGE_ALIASES: Record<string, string> = {
  cn: 'zh',
  jp: 'ja',
  kr: 'ko',
  iw: 'he',
  in: 'id',
  nb: 'no',
  nn: 'no',
};

const UNKNOWN_LANGUAGE_CODES = new Set([
  'auto',
  'automatic',
  'detect',
  'unknown',
  'und',
]);

type ScriptFamily =
  | 'latin'
  | 'han'
  | 'kana'
  | 'hangul'
  | 'cyrillic'
  | 'greek'
  | 'arabic'
  | 'hebrew'
  | 'devanagari'
  | 'thai'
  | 'tamil';

const SCRIPT_PATTERNS: Array<[ScriptFamily, RegExp]> = [
  ['latin', new RegExp('\\p{Script=Latin}', 'gu')],
  ['han', new RegExp('\\p{Script=Han}', 'gu')],
  ['kana', new RegExp('[\\p{Script=Hiragana}\\p{Script=Katakana}]', 'gu')],
  ['hangul', new RegExp('\\p{Script=Hangul}', 'gu')],
  ['cyrillic', new RegExp('\\p{Script=Cyrillic}', 'gu')],
  ['greek', new RegExp('\\p{Script=Greek}', 'gu')],
  ['arabic', new RegExp('\\p{Script=Arabic}', 'gu')],
  ['hebrew', new RegExp('\\p{Script=Hebrew}', 'gu')],
  ['devanagari', new RegExp('\\p{Script=Devanagari}', 'gu')],
  ['thai', new RegExp('\\p{Script=Thai}', 'gu')],
  ['tamil', new RegExp('\\p{Script=Tamil}', 'gu')],
];

const LATIN_LANGUAGES = new Set([
  'en',
  'fr',
  'de',
  'es',
  'pt',
  'it',
  'nl',
  'pl',
  'tr',
  'sv',
  'cs',
  'da',
  'fi',
  'hu',
  'no',
  'ro',
  'sk',
  'hr',
  'sl',
  'et',
  'lv',
  'lt',
  'vi',
  'id',
  'ms',
]);

function normalizeLanguageCode(code?: string): string | undefined {
  const normalized = (code || '').trim().toLowerCase().replace(/_/g, '-');
  if (!normalized || UNKNOWN_LANGUAGE_CODES.has(normalized)) return undefined;
  const primary = normalized.split('-')[0];
  return LANGUAGE_ALIASES[primary] || primary;
}

function expectedScripts(language?: string): ScriptFamily[] | undefined {
  const languageCode = normalizeLanguageCode(language);
  if (!languageCode) return undefined;
  if (LATIN_LANGUAGES.has(languageCode)) return ['latin'];
  if (languageCode === 'zh') return ['han'];
  if (languageCode === 'ja') return ['han', 'kana'];
  if (languageCode === 'ko') return ['hangul'];
  if (['ru', 'uk', 'bg'].includes(languageCode)) return ['cyrillic'];
  // Serbian is commonly written in both Cyrillic and Latin. Treat either as
  // target-compatible so Croatian → Serbian unchanged names/text are not hard failures.
  if (languageCode === 'sr') return ['cyrillic', 'latin'];
  if (languageCode === 'el') return ['greek'];
  if (['ar', 'fa', 'ur'].includes(languageCode)) return ['arabic'];
  if (languageCode === 'he') return ['hebrew'];
  if (['hi', 'mr'].includes(languageCode)) return ['devanagari'];
  if (languageCode === 'th') return ['thai'];
  if (languageCode === 'ta') return ['tamil'];
  return undefined;
}

function stripNonLinguisticContent(text: string): string {
  return (text || '')
    .normalize('NFKC')
    .replace(SUBTITLE_MARKUP, ' ')
    .replace(URL_OR_EMAIL, ' ')
    .trim();
}

function dominantScript(text: string): ScriptFamily | undefined {
  let dominant: ScriptFamily | undefined;
  let dominantCount = 0;
  let tied = false;

  for (const [script, pattern] of SCRIPT_PATTERNS) {
    const count = (text.match(pattern) || []).length;
    if (count > dominantCount) {
      dominant = script;
      dominantCount = count;
      tied = false;
    } else if (count > 0 && count === dominantCount) {
      tied = true;
    }
  }

  return dominantCount > 0 && !tied ? dominant : undefined;
}

function sourceScriptDiffersFromTarget(
  source: string,
  targetLanguage?: string,
): boolean {
  const sourceScript = dominantScript(source);
  const targetScripts = expectedScripts(targetLanguage);
  return Boolean(
    sourceScript && targetScripts && !targetScripts.includes(sourceScript),
  );
}

function isCasedLetter(character: string): boolean {
  return character.toLowerCase() !== character.toUpperCase();
}

function isUppercaseLetter(character: string): boolean {
  return isCasedLetter(character) && character === character.toUpperCase();
}

/**
 * Identifies text that is likely a proper name or title-cased phrase (e.g., OpenAI, Harry Potter, NASA Apollo).
 * Here it is only downgraded from "single-item strong evidence" to weak batch evidence; it can still
 * be escalated when batch copy evidence is sufficient, preventing title-cased or all-caps ordinary
 * sentences from being permanently exempted.
 */
function looksLikeProperName(text: string): boolean {
  const words: string[] = text.match(WORD) || [];
  if (words.length === 0 || words.length > 5) return false;

  return words.every((word) => {
    const casedLetters = Array.from(word).filter(isCasedLetter);
    if (casedLetters.length === 0) return false;

    const firstIsUppercase = isUppercaseLetter(casedLetters[0]);
    const hasUppercase = casedLetters.some(isUppercaseLetter);
    const hasLowercase = casedLetters.some(
      (character) => !isUppercaseLetter(character),
    );

    return (
      firstIsUppercase ||
      (hasUppercase && hasLowercase) ||
      casedLetters.every(isUppercaseLetter)
    );
  });
}

function hasDifferentKnownLanguageDirection(
  sourceLanguage?: string,
  targetLanguage?: string,
): boolean {
  const targetCode = normalizeLanguageCode(targetLanguage);
  if (!targetCode) return false;
  const sourceCode = normalizeLanguageCode(sourceLanguage);
  return !sourceCode || sourceCode !== targetCode;
}

export type UntranslatedEvidenceStrength = 'none' | 'weak' | 'strong';

interface PreparedComparison {
  source: string;
  normalizedSource: string;
  normalizedTranslation: string;
  sourceLetterCount: number;
  crossScript: boolean;
}

function prepareComparison(
  sourceText: string,
  translatedText: string,
  sourceLanguage?: string,
  targetLanguage?: string,
): PreparedComparison | undefined {
  if (!hasDifferentKnownLanguageDirection(sourceLanguage, targetLanguage)) {
    return undefined;
  }

  const source = stripNonLinguisticContent(sourceText);
  const translated = stripNonLinguisticContent(translatedText);
  if (!source || !translated) return undefined;

  const normalizedSource = normalizeForComparison(source);
  const normalizedTranslation = normalizeForComparison(translated);
  if (!normalizedSource || !normalizedTranslation) return undefined;

  return {
    source,
    normalizedSource,
    normalizedTranslation,
    sourceLetterCount: (source.match(LETTER) || []).length,
    crossScript: sourceScriptDiffersFromTarget(source, targetLanguage),
  };
}

/**
 * Provides tiered evidence that "the translation still looks like the source text":
 * - strong: the dominant script of the source text is incompatible with the target language, and it is an exact copy or long near-copy;
 * - weak: an exact/near match in the same script, or short title-cased / suspected proper-name text;
 * - none: ambiguous target language, identical source/target language, non-linguistic content, single character, or insufficient similarity.
 *
 * Only `strong` may be sent for single-item repair. `weak` is only for batch-level aggregation;
 * same-script `weak` evidence must not alone trigger a hard failure after re-translation attempts are exhausted.
 */
export function classifyUntranslatedEvidence(
  sourceText: string,
  translatedText: string,
  sourceLanguage?: string,
  targetLanguage?: string,
): UntranslatedEvidenceStrength {
  const comparison = prepareComparison(
    sourceText,
    translatedText,
    sourceLanguage,
    targetLanguage,
  );
  if (!comparison) return 'none';

  const {
    source,
    normalizedSource,
    normalizedTranslation,
    sourceLetterCount,
    crossScript,
  } = comparison;
  const titleOrNameLike = looksLikeProperName(source);

  if (normalizedSource === normalizedTranslation) {
    if (sourceLetterCount < BATCH_COPY_MIN_LETTERS) return 'none';
    return crossScript && !titleOrNameLike ? 'strong' : 'weak';
  }

  if (
    sourceLetterCount < UNTRANSLATED_MIN_LETTERS ||
    Math.min(normalizedSource.length, normalizedTranslation.length) <
      UNTRANSLATED_NEAR_COPY_MIN_LENGTH ||
    textSimilarity(normalizedSource, normalizedTranslation) <
      UNTRANSLATED_SIMILARITY_THRESHOLD
  ) {
    return 'none';
  }

  return crossScript && !titleOrNameLike ? 'strong' : 'weak';
}

/**
 * "Exact copy" candidates eligible for escalation once batch evidence is established.
 *
 * Unlike `isLikelyUntranslated`, this also keeps title-cased, all-caps, or suspected proper-name
 * items as weak candidates to be escalated by other strong evidence in the same batch; it still
 * excludes single characters, pure numbers, URLs/emails, and valid retained content already using
 * the target script. This function must not be used as a standalone failure determination.
 */
export function isExactSourceCopyCandidate(
  sourceText: string,
  translatedText: string,
  sourceLanguage?: string,
  targetLanguage?: string,
): boolean {
  const comparison = prepareComparison(
    sourceText,
    translatedText,
    sourceLanguage,
    targetLanguage,
  );
  if (!comparison) return false;

  return Boolean(
    comparison.crossScript &&
      comparison.sourceLetterCount >= BATCH_COPY_MIN_LETTERS &&
      comparison.normalizedSource === comparison.normalizedTranslation,
  );
}

/**
 * Determines whether the translation is likely just an echo of the source text.
 *
 * Returns false when the target language is missing or source and target language codes match,
 * avoiding false positives in same-language polishing, Simplified/Traditional Chinese conversion, etc.
 * When the source language is auto-detected/unknown, detection can still rely on the source script
 * and known target language.
 */
export function isLikelyUntranslated(
  sourceText: string,
  translatedText: string,
  sourceLanguage?: string,
  targetLanguage?: string,
): boolean {
  return (
    classifyUntranslatedEvidence(
      sourceText,
      translatedText,
      sourceLanguage,
      targetLanguage,
    ) === 'strong'
  );
}
