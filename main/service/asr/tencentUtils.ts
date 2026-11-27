/**
 * Pure utilities for Tencent Cloud "Flash Audio File Recognition" (`asr.cloud.tencent.com/asr/flash/v1`)
 * (no network / fs / electron; node:crypto only for local signing), suitable for test:engines unit tests.
 *
 * Authentication uses signature v1: all URL params sorted lexicographically and joined -> HMAC-SHA1(SecretKey) -> base64,
 * placed in the `Authorization` header (raw signature value). The signed payload binds Host, so custom endpoints are not exposed (design D1).
 */
import crypto from 'crypto';
import type { AsrSegment, AsrWord } from './types';

export const TENCENT_ASR_HOST = 'asr.cloud.tencent.com';
/** Appid is appended directly after the trailing slash: `/asr/flash/v1/{appid}?{query}`. */
export const TENCENT_FLASH_PATH = '/asr/flash/v1/';

/**
 * Mapping table from "model tier + task source language" -> engine_type (engine implies recognition language,
 * which follows the task source language; users only choose billing tier: standard / large—higher accuracy,
 * higher unit price, free concurrency capped at 5).
 * - large tier: Chinese/English/Cantonese use 16k_zh_en (Mandarin+English+Cantonese+dialect large model);
 *   other languages use 16k_multi_lang (15-language auto-detect large model; note: **excludes Chinese**);
 * - auto: standard -> 16k_zh-PY (Mandarin/English/Cantonese trilingual mix, standard billing),
 *   large -> 16k_zh_en—Tencent has no all-language auto engine, so auto is treated as Zh/En/Yue mix;
 *   other languages must be explicitly selected as source language in the task;
 * - Keys are lowercase ISO-639-1 (zh-hant Traditional Chinese uses Mandarin speech engine; tl/fil both map to Filipino).
 */
const TENCENT_LANG_ENGINE: Record<string, { standard: string; large: string }> =
  {
    auto: { standard: '16k_zh-PY', large: '16k_zh_en' },
    zh: { standard: '16k_zh', large: '16k_zh_en' },
    'zh-hant': { standard: '16k_zh', large: '16k_zh_en' },
    yue: { standard: '16k_yue', large: '16k_zh_en' },
    en: { standard: '16k_en', large: '16k_zh_en' },
    ja: { standard: '16k_ja', large: '16k_multi_lang' },
    ko: { standard: '16k_ko', large: '16k_multi_lang' },
    th: { standard: '16k_th', large: '16k_multi_lang' },
    vi: { standard: '16k_vi', large: '16k_multi_lang' },
    id: { standard: '16k_id', large: '16k_multi_lang' },
    ms: { standard: '16k_ms', large: '16k_multi_lang' },
    fil: { standard: '16k_fil', large: '16k_multi_lang' },
    tl: { standard: '16k_fil', large: '16k_multi_lang' },
    pt: { standard: '16k_pt', large: '16k_multi_lang' },
    tr: { standard: '16k_tr', large: '16k_multi_lang' },
    ar: { standard: '16k_ar', large: '16k_multi_lang' },
    es: { standard: '16k_es', large: '16k_multi_lang' },
    hi: { standard: '16k_hi', large: '16k_multi_lang' },
    fr: { standard: '16k_fr', large: '16k_multi_lang' },
    de: { standard: '16k_de', large: '16k_multi_lang' },
  };

/**
 * Resolve task's "model tier + source language" into engine_type:
 * - If model is already a raw engine_type (`16k_*`/`8k_*`, legacy or advanced usage) -> pass through as-is, ignore language;
 * - Otherwise treat model as tier ('large' for large model tier, everything else including empty defaults to 'standard') and look up by language;
 * - If language is not in the supported list -> return null; caller should fail explicitly before uploading (Tencent does not support that language,
 *   and uploading anyway would only produce gibberish while still incurring charges).
 */
export function resolveTencentEngineType(
  model: string | undefined,
  language: string | undefined,
): string | null {
  const m = String(model ?? '').trim();
  if (/^(16k|8k)_/i.test(m)) return m;
  const tier: 'standard' | 'large' =
    m.toLowerCase() === 'large' ? 'large' : 'standard';
  const lang =
    String(language ?? '')
      .trim()
      .toLowerCase() || 'auto';
  const entry = TENCENT_LANG_ENGINE[lang];
  return entry ? entry[tier] : null;
}

/**
 * Build request parameter set (fixed URL-safe values, no encoding ambiguity—params with special chars like hotwords are intentionally unsupported):
 * - `word_info=1`: word-level timestamps (words without punctuation); punctuation is re-aligned from full text by realignPunctuation in the engine layer;
 * - `filter_punc=0`: preserve punctuation in full-segment text (source for punctuation re-alignment);
 * - `convert_num_mode=1`: smart number conversion (matches existing providers' ITN behavior);
 * - `first_channel_only=1`: always mono output, declared explicitly to avoid multi-channel billing ambiguity;
 * - `speaker_diarization=0`: speaker diarization is out of scope for this phase.
 */
export function buildTencentParams(options: {
  secretId: string;
  engineType: string;
  voiceFormat: string;
  timestamp: number;
}): Record<string, string> {
  return {
    secretid: options.secretId,
    engine_type: options.engineType,
    voice_format: options.voiceFormat,
    timestamp: String(options.timestamp),
    word_info: '1',
    filter_punc: '0',
    convert_num_mode: '1',
    first_channel_only: '1',
    speaker_diarization: '0',
  };
}

/**
 * Sort params lexicographically by key and join `k=v` with `&`. All param values use URL-safe characters
 * (alphanumeric plus `_`/`-`), so the sorted string matches the final request URL with zero encoding ambiguity.
 */
export function buildTencentQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

/**
 * Signature v1: plaintext = `POST` + host + path + appid + `?` + sorted query string,
 * HMAC-SHA1(SecretKey) then base64. Server validates timestamp within ±3 minutes;
 * caller must re-fetch timestamp and re-sign on every request (including retries).
 */
export function signTencentRequest(
  secretKey: string,
  appid: string,
  sortedQuery: string,
): string {
  const signText = `POST${TENCENT_ASR_HOST}${TENCENT_FLASH_PATH}${appid}?${sortedQuery}`;
  return crypto.createHmac('sha1', secretKey).update(signText).digest('base64');
}

/**
 * Map file extension to `voice_format`. Engine-prepared artifacts are only wav (raw/chunked) or mp3 (compressed);
 * other known formats are passed through, and unknown/missing extensions fall back to wav.
 */
export function voiceFormatFromPath(filePath: string): string {
  const ext = String(filePath ?? '')
    .split('.')
    .pop()
    ?.toLowerCase()
    ?.trim();
  if (!ext || /[\\/]/.test(ext)) return 'wav';
  if (ext === 'ogg' || ext === 'opus') return 'ogg-opus';
  return ext;
}

/** Tencent sentence/word timestamps are in milliseconds; convert to seconds. */
function msToSec(value: unknown): number {
  return Number(value) / 1000;
}

/**
 * Extract { text, words, segments } from Flash response body (only uses flash_result[0], always mono):
 * - `text`: full text with punctuation (used by word-level path for punctuation re-alignment);
 * - `sentence_list[].word_list[]` (per-word, unpunctuated, ms) flattened -> AsrWord (seconds);
 * - `sentence_list[]` (sentences, punctuated, ms) -> AsrSegment (seconds), used as segment-level fallback when words are missing.
 */
export function extractTencentResult(data: unknown): {
  text: string;
  words: AsrWord[];
  segments: AsrSegment[];
} {
  const flashResult = (data as { flash_result?: unknown })?.flash_result;
  const first = Array.isArray(flashResult) ? flashResult[0] : undefined;
  const text = String((first as { text?: unknown })?.text ?? '');
  const sentences = (first as { sentence_list?: unknown })?.sentence_list;
  const words: AsrWord[] = [];
  const segments: AsrSegment[] = [];
  if (Array.isArray(sentences)) {
    for (const s of sentences) {
      const sStart = msToSec((s as { start_time?: unknown })?.start_time);
      const sEnd = msToSec((s as { end_time?: unknown })?.end_time);
      const sText = String((s as { text?: unknown })?.text ?? '').trim();
      if (Number.isFinite(sStart) && Number.isFinite(sEnd) && sText) {
        segments.push({ start: sStart, end: sEnd, text: sText });
      }
      const wordList = (s as { word_list?: unknown })?.word_list;
      if (!Array.isArray(wordList)) continue;
      for (const w of wordList) {
        const word = String((w as { word?: unknown })?.word ?? '').trim();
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

/**
 * Status classification (official error code table, response JSON `code` field; may have no code on HTTP-level failures):
 * - success: `0` (silent audio also returns 0 + empty text, treated as empty-result success by caller)
 * - auth: `4002` authentication failed (SecretID/SecretKey/signature/clock skew >3 min) -> do not retry
 * - retriable: `4006` concurrency limit exceeded, `4008` request queue timeout, `4009` internal timeout,
 *   `5001/5002/5003` transient server errors (officially documented as retriable), HTTP 429/5xx
 * - fatal: `4001` invalid param, `4003` service not activated, `4004` quota exhausted, `4005` overdue payment, `4007` decode failed,
 *   `4010-4012` invalid audio, or other unknown codes -> do not retry, report explicit error
 */
export type TencentCodeClass = 'success' | 'auth' | 'retriable' | 'fatal';

const TENCENT_RETRIABLE_CODES = new Set([4006, 4008, 4009, 5001, 5002, 5003]);

export function classifyTencentCode(
  httpStatus: number,
  code?: number | string | null,
): TencentCodeClass {
  const numeric = Number(String(code ?? '').trim());
  const hasCode =
    code !== null && code !== undefined && Number.isFinite(numeric);
  if (hasCode) {
    if (numeric === 0) return 'success';
    if (numeric === 4002) return 'auth';
    if (TENCENT_RETRIABLE_CODES.has(numeric)) return 'retriable';
  }
  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
    return 'retriable';
  }
  return 'fatal';
}
