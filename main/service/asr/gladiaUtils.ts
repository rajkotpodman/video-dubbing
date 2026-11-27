/**
 * Pure utilities for the Gladia v2 pre-recorded ASR service (no network / fs / electron), convenient for test:engines unit tests.
 *
 * API shape (verified 2026-07):
 * - Auth: `x-gladia-key` header, unsigned;
 * - Flow: POST /v2/upload (multipart) -> POST /v2/pre-recorded (JSON, audio_url)
 *   -> GET /v2/pre-recorded/{id} polling status (queued/processing/done/error);
 * - Word-level timestamps: utterances[].words[], Latin words include a leading space, punctuation is inline (e.g., "word\u3001" / " recognition,").
 */
import type { AsrSegment, AsrWord } from './types';

export const GLADIA_DEFAULT_BASE = 'https://api.gladia.io';
export const GLADIA_UPLOAD_PATH = '/v2/upload';
export const GLADIA_PRERECORDED_PATH = '/v2/pre-recorded';

/**
 * Fixed "non-existent job id" for connectivity probing: a valid key passes auth and gets 404 (job not found),
 * proving credentials work; an invalid key gets 401 ("gladia user not found"). Zero cost -- no upload, no job creation, no billing.
 */
export const GLADIA_PROBE_JOB_ID = '00000000-0000-4000-8000-000000000000';

/** Model list (server-validated enum): solaria-1 is the all-language default tier; solaria-3 is the European-language verbatim tier. */
export const GLADIA_MODELS = ['solaria-1', 'solaria-3'] as const;
export const GLADIA_DEFAULT_MODEL = 'solaria-1';

/**
 * Normalize Base URL: empty/invalid -> official default; strip accidentally appended /v2 (and subpaths) suffix; strip trailing slash.
 * `base` is optional and falls back to the official endpoint when omitted (only needed when using a reverse proxy).
 */
export function normalizeGladiaBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) return GLADIA_DEFAULT_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return GLADIA_DEFAULT_BASE;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return GLADIA_DEFAULT_BASE;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = normalizedPath.replace(/\/v2(\/.*)?$/i, '') || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/** Keep known models as-is (tolerant of casing/whitespace); unknown/omitted falls back to solaria-1 (all-language default tier). */
export function normalizeGladiaModel(model?: string): string {
  const m = String(model ?? '')
    .trim()
    .toLowerCase();
  return (GLADIA_MODELS as readonly string[]).includes(m)
    ? m
    : GLADIA_DEFAULT_MODEL;
}

/**
 * Languages supported by Gladia (server-validated enum for language_config.languages, captured 2026-07).
 * Mostly two-letter ISO-639-1 codes, plus a few three-letter codes (haw) and legacy codes (jw for Javanese).
 */
export const GLADIA_LANGUAGES = new Set([
  'af',
  'am',
  'ar',
  'as',
  'az',
  'ba',
  'be',
  'bg',
  'bn',
  'bo',
  'br',
  'bs',
  'ca',
  'cs',
  'cy',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'eu',
  'fa',
  'fi',
  'fo',
  'fr',
  'gl',
  'gu',
  'ha',
  'haw',
  'he',
  'hi',
  'hr',
  'ht',
  'hu',
  'hy',
  'id',
  'is',
  'it',
  'ja',
  'jw',
  'ka',
  'kk',
  'km',
  'kn',
  'ko',
  'la',
  'lb',
  'ln',
  'lo',
  'lt',
  'lv',
  'mg',
  'mi',
  'mk',
  'ml',
  'mn',
  'mr',
  'ms',
  'mt',
  'my',
  'ne',
  'nl',
  'nn',
  'no',
  'oc',
  'pa',
  'pl',
  'ps',
  'pt',
  'ro',
  'ru',
  'sa',
  'sd',
  'si',
  'sk',
  'sl',
  'sn',
  'so',
  'sq',
  'sr',
  'su',
  'sv',
  'sw',
  'ta',
  'te',
  'tg',
  'th',
  'tk',
  'tl',
  'tr',
  'tt',
  'uk',
  'ur',
  'uz',
  'vi',
  'yi',
  'yo',
  'zh',
]);

export type GladiaLanguageResolution =
  | { kind: 'auto' }
  | { kind: 'ok'; code: string }
  | { kind: 'unsupported'; code: string };

/**
 * Task source language -> Gladia language parameter (pre-upload guard):
 * - 'auto'/empty -> auto-detection (omit language_config);
 * - Extract primary language subtag (zh-CN -> zh) and check the supported list; pass on match (improves accuracy and skips one detection step);
 * - Unsupported (e.g. yue Cantonese) -> unsupported, caller throws an actionable error (uploading anyway would only produce garbled output while still billing).
 */
export function resolveGladiaLanguage(
  language?: string,
): GladiaLanguageResolution {
  const raw = String(language ?? '')
    .trim()
    .toLowerCase();
  if (!raw || raw === 'auto') return { kind: 'auto' };
  const primary = raw.split(/[-_]/)[0];
  if (GLADIA_LANGUAGES.has(primary)) return { kind: 'ok', code: primary };
  return { kind: 'unsupported', code: raw };
}

/**
 * Build job init request body: audio_url + model are required; for a known language, pass a single-element language_config.languages
 * (keeping server default code_switching=false); for unknown languages, omit entirely -> server auto-detection.
 */
export function buildGladiaInitBody(opts: {
  audioUrl: string;
  model: string;
  language?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    audio_url: opts.audioUrl,
    model: opts.model,
  };
  if (opts.language) {
    body.language_config = { languages: [opts.language] };
  }
  return body;
}

/** Classify HTTP status: 401/403 auth; 408/429/5xx retriable; other 4xx (including 400 bad parameters) fatal. */
export function classifyGladiaStatus(
  status: number,
): 'auth' | 'retriable' | 'fatal' {
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return 'retriable';
  }
  return 'fatal';
}

/** Polling 404 = job does not exist / has expired (falls back to fresh upload during resume). */
export function isGladiaJobGone(status: number): boolean {
  return status === 404;
}

export interface GladiaExtractedResult {
  text: string;
  words: AsrWord[];
  segments: AsrSegment[];
  language?: string;
  duration?: number;
}

/**
 * Extract { text, words, segments, language, duration } from a completed poll payload:
 * - Flatten `words` from utterances[].words (trimming the leading space included on Latin words so the built-in pipeline normalizes spacing uniformly);
 * - `utterances` itself serves as segment-level output (has start/end/text, usable as fallback when word-level data is missing);
 * - Missing/malformed fields -> safe empty values (never throws).
 */
export function extractGladiaResult(data: unknown): GladiaExtractedResult {
  const result = (data as { result?: Record<string, unknown> })?.result;
  const transcription = result?.transcription as
    | {
        full_transcript?: unknown;
        languages?: unknown;
        utterances?: unknown;
      }
    | undefined;
  const metadata = result?.metadata as { audio_duration?: unknown } | undefined;

  const text = String(transcription?.full_transcript ?? '');
  const languages = Array.isArray(transcription?.languages)
    ? (transcription?.languages as unknown[])
    : [];
  const language =
    typeof languages[0] === 'string' ? (languages[0] as string) : undefined;
  const durationRaw = Number(metadata?.audio_duration);
  const duration = Number.isFinite(durationRaw) ? durationRaw : undefined;

  const utterances = Array.isArray(transcription?.utterances)
    ? (transcription?.utterances as Array<Record<string, unknown>>)
    : [];
  const words: AsrWord[] = [];
  const segments: AsrSegment[] = [];
  for (const u of utterances) {
    const uStart = Number(u?.start);
    const uEnd = Number(u?.end);
    const uText = String(u?.text ?? '').trim();
    if (Number.isFinite(uStart) && Number.isFinite(uEnd) && uText) {
      segments.push({ start: uStart, end: uEnd, text: uText });
    }
    const rawWords = Array.isArray(u?.words)
      ? (u.words as Array<Record<string, unknown>>)
      : [];
    for (const w of rawWords) {
      const word = String(w?.word ?? '').trim();
      if (!word) continue;
      const start = Number(w?.start);
      const end = Number(w?.end);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        words.push({ word, start, end });
      }
    }
  }
  return { text, words, segments, language, duration };
}
