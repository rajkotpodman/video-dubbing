/**
 * Pure utilities for the Deepgram (`/v1/listen`) ASR service (no network / fs / electron), convenient for test:engines unit tests.
 */
import type { AsrWord } from './types';

const DEEPGRAM_DEFAULT_BASE = 'https://api.deepgram.com/v1';

/**
 * Deepgram's Japanese punctuated_word occasionally places the closing punctuation of the previous sentence
 * before the next word, e.g., the plain word is "next" (U+6B21) while punctuated_word is "\u3002\u6B21".
 * The sentence segmenter only attaches pure-punctuation tokens back to the previous segment, so we split
 * "closing punctuation + text" here and return the punctuation to the previous word.
 *
 * Left opening quotes (U+300C, U+300E, U+201C) are excluded from the set to avoid mistakenly moving
 * the opening quote of a new sentence back to the previous sentence.
 */
const LEADING_CLOSING_PUNCTUATION =
  /^((?:[\u3002\uFF0E!\uFF01?\uFF1F\u2026\uFF0C,\u3001:\uFF1A;\uFF1B]+["'\u300D\u300F\u201D\u2019\uFF09)\]\u3011\u300B\u3009\u3015\uFF3D}]*|[\u300D\u300F\u201D\u2019\uFF09)\]\u3011\u300B\u3009\u3015\uFF3D}]+))(.+)$/u;

function reattachLeadingClosingPunctuation(
  word: string,
  previous?: AsrWord,
): string {
  if (!previous) return word;
  let remaining = word;
  let matched = remaining.match(LEADING_CLOSING_PUNCTUATION);
  while (matched) {
    previous.word = `${previous.word}${matched[1]}`;
    remaining = matched[2];
    matched = remaining.match(LEADING_CLOSING_PUNCTUATION);
  }
  return remaining;
}

/**
 * Normalize Base URL: empty/invalid -> official default; strip accidentally appended /listen suffix; strip trailing slash.
 * `base` is optional and falls back to the official endpoint when omitted.
 */
export function normalizeDeepgramBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) return DEEPGRAM_DEFAULT_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return DEEPGRAM_DEFAULT_BASE;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return DEEPGRAM_DEFAULT_BASE;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = normalizedPath.replace(/\/listen$/i, '') || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/**
 * Build `/listen` endpoint + query string:
 * - enable smart_format/punctuate (to obtain punctuated_word and better sentence segmentation);
 * - pass `language` when specified, otherwise set detect_language=true (auto-detection).
 */
export function buildListenURL(
  baseURL: string,
  opts: { model: string; language?: string },
): string {
  const params = new URLSearchParams();
  params.set('model', opts.model);
  params.set('smart_format', 'true');
  params.set('punctuate', 'true');
  if (opts.language) params.set('language', opts.language);
  else params.set('detect_language', 'true');
  return `${baseURL.replace(/\/$/, '')}/listen?${params.toString()}`;
}

/** Deepgram word mapping: prefer punctuated_word (includes punctuation/casing), fall back to word; in seconds, filtering non-finite times. */
export function mapDeepgramWords(raw: unknown): AsrWord[] {
  if (!Array.isArray(raw)) return [];
  const out: AsrWord[] = [];
  for (const w of raw) {
    const punctuated = (w as { punctuated_word?: unknown })?.punctuated_word;
    const plain = (w as { word?: unknown })?.word;
    const word = String(punctuated ?? plain ?? '').trim();
    if (!word) continue;
    const start = Number((w as { start?: unknown })?.start);
    const end = Number((w as { end?: unknown })?.end);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      const normalizedWord = reattachLeadingClosingPunctuation(
        word,
        out[out.length - 1],
      );
      if (normalizedWord) out.push({ word: normalizedWord, start, end });
    }
  }
  return out;
}

/**
 * Extract { text, words, language } from a Deepgram response.
 * Structure: results.channels[0].alternatives[0].{transcript,words[]}; language is in channels[0].detected_language.
 */
export function extractDeepgramResult(data: unknown): {
  text: string;
  words: AsrWord[];
  language?: string;
} {
  const channel = (
    data as {
      results?: { channels?: Array<Record<string, unknown>> };
    }
  )?.results?.channels?.[0];
  const alt = (
    channel as { alternatives?: Array<Record<string, unknown>> } | undefined
  )?.alternatives?.[0];
  const text = String((alt as { transcript?: unknown })?.transcript ?? '');
  const words = mapDeepgramWords((alt as { words?: unknown })?.words);
  const detected = (channel as { detected_language?: unknown })
    ?.detected_language;
  return {
    text,
    words,
    language: typeof detected === 'string' ? detected : undefined,
  };
}

/** Network-layer retriable HTTP status codes: 429 rate limit + 5xx server errors. */
export function isRetriableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}
