/**
 * Automatic Simplified/Traditional Chinese normalization: when the source language is Chinese,
 * normalize transcribed subtitles into the desired Chinese script.
 *
 * Background: Whisper's `zh` does not distinguish Simplified vs. Traditional Chinese; the output
 * script depends on model decoding tendencies (tiny/base strongly favor Traditional), and
 * `initial_prompt` cannot reliably suppress it. Here we use pure-JS `opencc-js` (phrase-level,
 * no native dependencies) for deterministic post-processing. Conversion is only applied when the
 * opposite script is detected (the converted output differs from the input), avoiding unnecessary rewrites.
 */
import { Converter } from 'opencc-js';

export type ChineseScript = 'simplified' | 'traditional';

type ConvertFn = (text: string) => string;

let t2sConverter: ConvertFn | null = null;
let s2tConverter: ConvertFn | null = null;

/** Traditional (OpenCC standard) -> Simplified (Mainland China). Lazily initialized and cached. */
function getT2S(): ConvertFn {
  if (!t2sConverter) t2sConverter = Converter({ from: 't', to: 'cn' });
  return t2sConverter;
}

/** Simplified (Mainland China) -> Traditional (OpenCC standard). Lazily initialized and cached. */
function getS2T(): ConvertFn {
  if (!s2tConverter) s2tConverter = Converter({ from: 'cn', to: 't' });
  return s2tConverter;
}

/**
 * Infer the desired Chinese script from a source language code:
 * - `zh` / `zh-CN` / `zh-Hans` -> 'simplified'
 * - `zh-Hant` / `zh-TW` / `zh-HK` -> 'traditional'
 * - Others (including `auto`, `yue` Cantonese, non-Chinese) -> null (no automatic conversion)
 */
export function getDesiredChineseScript(lang?: string): ChineseScript | null {
  if (!lang) return null;
  const c = lang.toLowerCase();
  if (!c.startsWith('zh')) return null;
  if (c.includes('hant') || c.includes('tw') || c.includes('hk')) {
    return 'traditional';
  }
  return 'simplified';
}

/**
 * Convert text according to the desired script; mark `converted` only when the output differs
 * from the input (i.e. the opposite script was detected).
 * Safe for full SRT text: sequence numbers, timecodes, and `-->` are ASCII and untouched by OpenCC.
 */
export function convertChineseText(
  text: string,
  desired: ChineseScript,
): { text: string; converted: boolean } {
  if (!text) return { text, converted: false };
  const convert = desired === 'simplified' ? getT2S() : getS2T();
  const out = convert(text);
  return { text: out, converted: out !== text };
}

/**
 * Set of Chinese/fullwidth punctuation characters to replace with spaces (issue #330).
 *
 * Includes only CJK/fullwidth punctuation and intentionally excludes ASCII commas/periods to avoid
 * breaking numbers (1,000 / 3.14), abbreviations, and mixed English text. Covers commas, periods,
 * enumeration commas, question marks, exclamation marks, semicolons, colons, ellipses, middle dots,
 * quotation marks, brackets, book title marks, dashes, tildes, etc., cleaning paired marks together.
 */
const CJK_PUNCTUATION_CHARS = [
  '\u3000', // Ideographic space
  '\u3001', // Ideographic comma
  '\u3002', // Ideographic full stop
  '\u3003', // Ditto mark
  '\u3008',
  '\u3009', // Left/Right angle brackets
  '\u300A',
  '\u300B', // Left/Right double angle brackets
  '\u300C',
  '\u300D', // Left/Right corner brackets
  '\u300E',
  '\u300F', // Left/Right white corner brackets
  '\u3010',
  '\u3011', // Left/Right black lenticular brackets
  '\u3014',
  '\u3015', // Left/Right tortoise shell brackets
  '\u3016',
  '\u3017', // Left/Right white lenticular brackets
  '\u3018',
  '\u3019', // Left/Right white tortoise shell brackets
  '\u301A',
  '\u301B', // Left/Right white square brackets
  '\u301C', // Wave dash
  '\u301D',
  '\u301E',
  '\u301F', // Double prime quotation marks
  '\u3030', // Wavy dash
  '\uFF01', // Fullwidth exclamation mark
  '\uFF02', // Fullwidth quotation mark
  '\uFF03', // Fullwidth number sign
  '\uFF05', // Fullwidth percent sign
  '\uFF06', // Fullwidth ampersand
  '\uFF07', // Fullwidth apostrophe
  '\uFF08',
  '\uFF09', // Fullwidth parentheses
  '\uFF0A', // Fullwidth asterisk
  '\uFF0C', // Fullwidth comma
  '\uFF0E', // Fullwidth full stop
  '\uFF0F', // Fullwidth solidus
  '\uFF1A', // Fullwidth colon
  '\uFF1B', // Fullwidth semicolon
  '\uFF1F', // Fullwidth question mark
  '\uFF20', // Fullwidth commercial at
  '\uFF3B',
  '\uFF3C',
  '\uFF3D', // Fullwidth square brackets and reverse solidus
  '\uFF3E', // Fullwidth circumflex accent
  '\uFF40', // Fullwidth grave accent
  '\uFF5B',
  '\uFF5C',
  '\uFF5D',
  '\uFF5E', // Fullwidth braces, vertical line, tilde
  '\uFF5F',
  '\uFF60', // Fullwidth white parentheses
  '\uFF62',
  '\uFF63', // Halfwidth corner brackets
  '\uFF64', // Halfwidth ideographic comma
  '\uFF65', // Halfwidth katakana middle dot
  '\u00B7', // Middle dot
  '\u2010',
  '\u2011',
  '\u2012',
  '\u2013',
  '\u2014',
  '\u2015', // Various hyphens and dashes
  '\u2018',
  '\u2019', // Single curly quotation marks
  '\u201C',
  '\u201D', // Double curly quotation marks
  '\u2026', // Horizontal ellipsis
  '\u2027', // Hyphenation point
  '\u2022', // Bullet
  '\u2236', // Ratio (often used as a colon)
  '\uFE10',
  '\uFE11',
  '\uFE12',
  '\uFE13',
  '\uFE14',
  '\uFE15',
  '\uFE16',
  '\uFE17',
  '\uFE18',
  '\uFE19', // Vertical presentation punctuation
  '\uFE30',
  '\uFE31',
  '\uFE32',
  '\uFE33', // Vertical presentation dashes/connectors
  '\uFE4F', // Wavy low line
].join('');

const CJK_PUNCTUATION_REGEX = new RegExp(`[${CJK_PUNCTUATION_CHARS}]`, 'g');
// Collapse consecutive inline whitespace (excluding newlines) left after punctuation replacement, and trim line edges
const INLINE_SPACE_RUN_REGEX = /[^\S\r\n]{2,}/g;
const LINE_EDGE_SPACE_REGEX = /^[^\S\r\n]+|[^\S\r\n]+$/g;

/**
 * Replace Chinese/fullwidth punctuation with spaces and clean up the resulting extra whitespace (issue #330).
 *
 * Line-by-line processing: punctuation -> space -> collapse consecutive spaces (preserving newlines) -> trim line edges.
 * Applies only to the passed text (callers should pass subtitle content only, without sequence numbers or timecodes).
 */
export function removeChineseSubtitlePunctuation(text: string): string {
  if (!text) return text;
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(CJK_PUNCTUATION_REGEX, ' ')
        .replace(INLINE_SPACE_RUN_REGEX, ' ')
        .replace(LINE_EDGE_SPACE_REGEX, ''),
    )
    .join('\n');
}
