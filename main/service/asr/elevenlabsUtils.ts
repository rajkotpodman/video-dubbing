/**
 * Pure utilities for the ElevenLabs Scribe ASR service (no network / fs / electron), convenient for test:engines unit tests.
 */
import type { AsrWord } from './types';

const ELEVENLABS_DEFAULT_BASE = 'https://api.elevenlabs.io/v1';

/**
 * Normalize Base URL: empty/invalid -> official default; strip accidentally appended /speech-to-text suffix; strip trailing slash.
 * Unlike the OpenAI version: `base` is optional and falls back to the official endpoint when omitted.
 */
export function normalizeElevenLabsBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) return ELEVENLABS_DEFAULT_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return ELEVENLABS_DEFAULT_BASE;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return ELEVENLABS_DEFAULT_BASE;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = normalizedPath.replace(/\/speech-to-text$/i, '') || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/** Build the Scribe transcription endpoint: `${base}/speech-to-text`. */
export function buildSpeechToTextURL(baseURL: string): string {
  return `${baseURL.replace(/\/$/, '')}/speech-to-text`;
}

/**
 * Map Scribe-returned words to word-level timestamps (in seconds).
 * `spacing` has no speech-time semantics and does not generate a standalone word; consecutive whitespace is collapsed into a leading space on the next valid word
 * to preserve word boundaries for languages like Arabic where downstream ASCII rules cannot infer spacing. `audio_event` is still discarded;
 * entries missing `type` are kept if they have text and valid timestamps.
 */
export function mapElevenLabsWords(raw: unknown): AsrWord[] {
  if (!Array.isArray(raw)) return [];
  const out: AsrWord[] = [];
  let hasPendingSpacing = false;
  for (const w of raw) {
    const type = (w as { type?: unknown })?.type;
    if (type === 'spacing') {
      const spacing = String((w as { text?: unknown })?.text ?? '');
      if (/\s/.test(spacing)) hasPendingSpacing = true;
      continue;
    }
    if (typeof type === 'string' && type !== 'word') continue;
    const word = String((w as { text?: unknown })?.text ?? '').trim();
    if (!word) continue;
    const leadingSpace = hasPendingSpacing ? ' ' : '';
    // spacing belongs to the immediately following word; if that word is discarded due to invalid timestamps, it must not leak to later words.
    hasPendingSpacing = false;
    const start = Number((w as { start?: unknown })?.start);
    const end = Number((w as { end?: unknown })?.end);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      out.push({ word: leadingSpace + word, start, end });
    }
  }
  return out;
}

/** Network-layer retriable HTTP status codes: 429 rate limit + 5xx server errors (idempotent transcription is safe to retry). */
export function isRetriableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}
