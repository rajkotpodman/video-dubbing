/**
 * Pure utilities for Aliyun NLS "Flash File Recognition" (`nls-gateway-cn-shanghai.aliyuncs.com/stream/v1/FlashRecognizer`)
 * (no network / fs / electron; node:crypto only for local signing), easy to unit-test with test:engines.
 *
 * Two-stage auth (design D2): recognition endpoint only accepts `appkey + token` (URL params);
 * token is fetched via CreateToken (POP/RPC style, nls-meta endpoint) signed with AccessKey —
 * params sorted lexicographically, each k/v RFC3986 percentEncoded, canonical string
 * `GET&%2F&{query}`, HMAC-SHA1(Secret+"&") -> base64.
 * Recognition language is bound to the console project (appkey), with no language param on the
 * request — multiple languages are organized as multiple instances (design D1).
 */
import crypto from 'crypto';
import type { AsrSegment, AsrWord } from './types';
import { needsSpaceBefore } from '../../helpers/engines/cloudAsrShared';

/** Recognition gateway (fixed Shanghai region; independent of signature, endpoint not customizable, design D3). */
export const ALIYUN_NLS_GATEWAY_HOST = 'nls-gateway-cn-shanghai.aliyuncs.com';
export const ALIYUN_FLASH_PATH = '/stream/v1/FlashRecognizer';
/** CreateToken issuance endpoint (POP RPC). */
export const ALIYUN_META_HOST = 'nls-meta.cn-shanghai.aliyuncs.com';

/**
 * RFC3986 percentEncode: `encodeURIComponent` already matches most rules (space->%20,
 * preserves `-_.~`), additionally encodes the five chars it leaves unencoded `!'()*`
 * (POP signing is strict on encoding; a single mismatch causes 401).
 */
export function percentEncodeRfc3986(s: string): string {
  return encodeURIComponent(s)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

/**
 * Build canonical query string for CreateToken: sort the 9 common params lexicographically
 * by key, percentEncode each k/v, and join as `k=v&`. This string is both part of the
 * string-to-sign and the final request query string.
 */
export function buildCreateTokenQuery(
  accessKeyId: string,
  nonce: string,
  timestampIso: string,
): string {
  const params: Record<string, string> = {
    AccessKeyId: accessKeyId,
    Action: 'CreateToken',
    Version: '2019-02-28',
    Format: 'JSON',
    RegionId: 'cn-shanghai',
    Timestamp: timestampIso,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: nonce,
  };
  return Object.keys(params)
    .sort()
    .map((k) => `${percentEncodeRfc3986(k)}=${percentEncodeRfc3986(params[k])}`)
    .join('&');
}

/**
 * POP signature: string-to-sign = `GET&%2F&percentEncode(sortedQuery)`, HMAC-SHA1
 * (key = AccessKeySecret + "&") then base64. Returns raw signature value — callers must
 * percentEncode it again when assembling the URL (base64 `+/=` are not URL-safe).
 */
export function signCreateToken(
  accessKeySecret: string,
  sortedQuery: string,
): string {
  const strToSign = `GET&${percentEncodeRfc3986('/')}&${percentEncodeRfc3986(sortedQuery)}`;
  return crypto
    .createHmac('sha1', `${accessKeySecret}&`)
    .update(strToSign)
    .digest('base64');
}

/**
 * Token expiration check: ExpireTime is an **absolute timestamp in seconds** (observed
 * lifetime ~36h, not a fixed duration); treat as expired `marginSec` early (default 5 min)
 * to absorb clock skew and large-file upload duration.
 */
export function isTokenExpired(
  expireTimeSec: number,
  nowMs: number,
  marginSec = 300,
): boolean {
  if (!Number.isFinite(expireTimeSec) || expireTimeSec <= 0) return true;
  return nowMs >= (expireTimeSec - marginSec) * 1000;
}

/**
 * Build FlashRecognizer query string (all param values are URL-safe, no encoding ambiguity):
 * - `enable_word_level_result=true`: word-level timestamps (words carry an independent `punc` field);
 * - `enable_inverse_text_normalization=false`: disable ITN to align with other providers (number formatting handled downstream);
 * - `first_channel_only=true`: always mono output, explicitly set to avoid multi-channel billing;
 * - `sample_rate=16000`: matches prepared audio (16kHz WAV / 32kbps mp3; server resamples as fallback).
 */
export function buildFlashQuery(options: {
  appkey: string;
  token: string;
  format: string;
}): string {
  return [
    `appkey=${options.appkey}`,
    `token=${options.token}`,
    `format=${options.format}`,
    'sample_rate=16000',
    'enable_word_level_result=true',
    'enable_inverse_text_normalization=false',
    'first_channel_only=true',
  ].join('&');
}

/** Aliyun word-level timestamps are observed as millisecond strings ("880") while sentence-level ones are numbers; convert leniently to seconds. */
function msToSec(value: unknown): number {
  return Number(value) / 1000;
}

/**
 * Extract `{ text, words, segments }` from FlashRecognizer response body:
 * - Flatten `flash_result.sentences[].words[]` -> AsrWord (seconds): **word text = trim(text) + trim(punc)** —
 *   `punc` is a separate trailing-punctuation field, so concatenating yields a naturally punctuated word sequence
 *   (more reliable than Tencent's sentence-level reattachment); in practice English `text`/`punc` may carry
 *   trailing spaces ("welcome " / ". "), which without trimming would double-space when combined with downstream
 *   Latin pre-word spacing logic (Chinese has no spaces, so trim is idempotent);
 * - `sentences[]` (segmented, punctuated, ms) -> AsrSegment (seconds), used as segment-level fallback when words are missing;
 * - `text` = joined trimmed sentence `text`s, direct concatenation for CJK and space-separated between Latin sentences (`needsSpaceBefore`).
 */
export function extractAliyunResult(data: unknown): {
  text: string;
  words: AsrWord[];
  segments: AsrSegment[];
} {
  const flashResult = (data as { flash_result?: unknown })?.flash_result;
  const sentences = (flashResult as { sentences?: unknown })?.sentences;
  const words: AsrWord[] = [];
  const segments: AsrSegment[] = [];
  const sentenceTexts: string[] = [];
  if (Array.isArray(sentences)) {
    for (const s of sentences) {
      const sStart = msToSec((s as { begin_time?: unknown })?.begin_time);
      const sEnd = msToSec((s as { end_time?: unknown })?.end_time);
      const sText = String((s as { text?: unknown })?.text ?? '').trim();
      if (sText) sentenceTexts.push(sText);
      if (Number.isFinite(sStart) && Number.isFinite(sEnd) && sText) {
        segments.push({ start: sStart, end: sEnd, text: sText });
      }
      const wordList = (s as { words?: unknown })?.words;
      if (!Array.isArray(wordList)) continue;
      for (const w of wordList) {
        const token = String((w as { text?: unknown })?.text ?? '').trim();
        const punc = String((w as { punc?: unknown })?.punc ?? '').trim();
        const word = token + punc;
        if (!word) continue;
        const start = msToSec((w as { begin_time?: unknown })?.begin_time);
        const end = msToSec((w as { end_time?: unknown })?.end_time);
        if (Number.isFinite(start) && Number.isFinite(end)) {
          words.push({ word, start, end });
        }
      }
    }
  }
  let text = '';
  for (const t of sentenceTexts) {
    text += text && needsSpaceBefore(t) ? ` ${t}` : t;
  }
  return { text, words, segments };
}

/**
 * Status classification (official error code table + empirical calibration, response body `status` field):
 * - success: `20000000`
 * - empty: `40270002` no valid speech (observed "vad silent" for silent audio) -> succeed with empty result (probe passes)
 * - auth: `40000001` token expired/invalid, HTTP/status `403` -> clear cache, force-refresh token, retry once in place
 * - retriable: `40000004` idle timeout (official docs advise retry <= 2), `40000005` concurrency limit exceeded,
 *   `50000000/50000001/52010001` transient server errors, HTTP 429/5xx
 * - fatal: `40000003` invalid params, `40000009` WAV header, `40000010` service not activated / overdue
 *   (checked before appkey validation in practice), `40010001` path, `40020105/40020106` appkey missing/mismatch,
 *   `40270001/40270003` format/decode, other unknown codes -> do not retry, throw with status+message
 */
export type AliyunStatusClass =
  | 'success'
  | 'empty'
  | 'auth'
  | 'retriable'
  | 'fatal';

const ALIYUN_RETRIABLE_STATUSES = new Set([
  40000004, 40000005, 50000000, 50000001, 52010001,
]);

export function classifyAliyunStatus(
  httpStatus: number,
  status?: number | string | null,
): AliyunStatusClass {
  const numeric = Number(String(status ?? '').trim());
  const hasStatus =
    status !== null && status !== undefined && Number.isFinite(numeric);
  if (hasStatus) {
    if (numeric === 20000000) return 'success';
    if (numeric === 40270002) return 'empty';
    if (numeric === 40000001 || numeric === 403) return 'auth';
    if (ALIYUN_RETRIABLE_STATUSES.has(numeric)) return 'retriable';
  }
  if (httpStatus === 403) return 'auth';
  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
    return 'retriable';
  }
  return 'fatal';
}
