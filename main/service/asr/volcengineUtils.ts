/**
 * Pure utilities (no network / fs / electron) for Volcengine Doubao "LLM Audio File Recognition - Flash"
 * (`/api/v3/auc/bigmodel/recognize/flash`), suitable for `test:engines` unit tests.
 *
 * Volcengine uses its own status code system (response header `X-Api-Status-Code`, HTTP status may always be 200);
 * success/retry classification must read the header status code, unlike the three existing providers that classify by HTTP status.
 */
import type { AsrSegment, AsrWord } from './types';

const VOLC_DEFAULT_BASE = 'https://openspeech.bytedance.com';
export const VOLC_FLASH_PATH = '/api/v3/auc/bigmodel/recognize/flash';
/** Fixed resource ID for Flash edition (official docs: requires `volc.bigasr.auc_turbo` permission). */
export const VOLC_RESOURCE_ID = 'volc.bigasr.auc_turbo';

/**
 * Normalize Base URL: empty/invalid -> official default; strip accidentally pasted flash path suffix; strip trailing slash.
 * `apiUrl` is optional and falls back to the official endpoint when omitted.
 */
export function normalizeVolcBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) return VOLC_DEFAULT_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return VOLC_DEFAULT_BASE;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return VOLC_DEFAULT_BASE;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname =
    normalizedPath.replace(
      /\/api\/v3\/auc\/bigmodel(\/recognize(\/flash)?)?$/i,
      '',
    ) || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/**
 * Build auth headers: new speech console single API Key (`X-Api-Key`).
 * Note: Volcengine Ark / LLM inference API Keys are NOT compatible with Doubao Speech (returns 401 Invalid X-Api-Key).
 */
export function buildVolcHeaders(
  apiKey: unknown,
  requestId: string,
): Record<string, string> {
  return {
    'X-Api-Key': String(apiKey ?? '').trim(),
    'X-Api-Resource-Id': VOLC_RESOURCE_ID,
    'X-Api-Request-Id': requestId,
    'X-Api-Sequence': '-1',
    'Content-Type': 'application/json',
  };
}

/**
 * Build request body: direct base64 upload (no URL mode, audio never leaves local storage).
 * Always enable sentence segmentation + word-level timestamps (`show_utterances`) and punctuation/ITN; disable DDC (`enable_ddc`) to preserve subtitle fidelity.
 * `user.uid` is a required arbitrary caller identifier; using a fixed app name is sufficient.
 */
export function buildVolcRequestBody(
  base64Data: string,
  model: string,
): Record<string, unknown> {
  return {
    user: { uid: 'video-subtitle-master' },
    audio: { data: base64Data },
    request: {
      model_name: model || 'bigmodel',
      enable_punc: true,
      enable_itn: true,
      enable_ddc: false,
      show_utterances: true,
    },
  };
}

/**
 * Status classification (official error code table):
 * - success: `20000000`
 * - empty: `20000003` silent audio -> empty success (consistent with local engines: no speech -> empty subtitles)
 * - auth: HTTP 401/403 (invalid credentials / unauthorized) -> no retry
 * - retriable: `55000031` overload, `550xxxxx` internal service error, HTTP 429/5xx
 * - fatal: `45xxxxxx` invalid params/empty audio/format error, other unknown errors -> no retry, explicit error
 */
export type VolcStatusClass =
  | 'success'
  | 'empty'
  | 'auth'
  | 'retriable'
  | 'fatal';

export function classifyVolcStatus(
  httpStatus: number,
  apiStatusCode?: string | null,
): VolcStatusClass {
  const code = String(apiStatusCode ?? '').trim();
  if (code === '20000000') return 'success';
  if (code === '20000003') return 'empty';
  if (httpStatus === 401 || httpStatus === 403) return 'auth';
  if (code === '55000031' || /^550/.test(code)) return 'retriable';
  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
    return 'retriable';
  }
  return 'fatal';
}

/**
 * Generate base64-encoded silent WAV (16-bit PCM mono) as a minimal valid audio probe for connection self-test.
 * Observed (2026-07): server-side parameter validation runs before auth — empty `audio.data` is rejected with a parameter error before auth,
 * causing even a fake key to "pass test"; the probe must carry valid audio to actually reach auth:
 * valid credentials -> 20000000/20000003 (silent empty result); invalid credentials -> HTTP 401 Invalid X-Api-Key / 403.
 */
export function buildSilentWavBase64(seconds = 1, sampleRate = 16000): string {
  const numSamples = Math.max(1, Math.round(seconds * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize); // All-zero data section = silence
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf.toString('base64');
}

/** Volcengine utterance/word timestamps are in milliseconds; convert to seconds and filter non-finite values. */
function msToSec(value: unknown): number {
  return Number(value) / 1000;
}

/**
 * Extract `{ text, words, segments }` from Flash response body:
 * - `result.text`: full punctuated text (used by the word-level path for punctuation re-alignment);
 * - `result.utterances[].words[]` (per-word/char, unpunctuated, ms) flattened -> `AsrWord` (seconds);
 * - `result.utterances[]` (sentence segments, punctuated, ms) -> `AsrSegment` (seconds), used as segment-level fallback when words are missing.
 */
export function extractVolcResult(data: unknown): {
  text: string;
  words: AsrWord[];
  segments: AsrSegment[];
} {
  const result = (data as { result?: Record<string, unknown> })?.result;
  const text = String((result as { text?: unknown })?.text ?? '');
  const utterances = (result as { utterances?: unknown })?.utterances;
  const words: AsrWord[] = [];
  const segments: AsrSegment[] = [];
  if (Array.isArray(utterances)) {
    for (const u of utterances) {
      const uStart = msToSec((u as { start_time?: unknown })?.start_time);
      const uEnd = msToSec((u as { end_time?: unknown })?.end_time);
      const uText = String((u as { text?: unknown })?.text ?? '').trim();
      if (Number.isFinite(uStart) && Number.isFinite(uEnd) && uText) {
        segments.push({ start: uStart, end: uEnd, text: uText });
      }
      const uWords = (u as { words?: unknown })?.words;
      if (!Array.isArray(uWords)) continue;
      for (const w of uWords) {
        const word = String((w as { text?: unknown })?.text ?? '').trim();
        if (!word) continue;
        const start = msToSec((w as { start_time?: unknown })?.start_time);
        const end = msToSec((w as { end_time?: unknown })?.end_time);
        if (Number.isFinite(start) && Number.isFinite(end)) {
          words.push({ word, start, end });
        }
      }
    }
  }
  return { text, words, segments };
}
