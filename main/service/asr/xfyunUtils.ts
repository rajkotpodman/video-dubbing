/**
 * Pure utilities (no network / fs / electron; `node:crypto` only for local signing) for iFlytek (Xfyun)
 * "Audio File Transcription LLM" (`office-api-ist-dx.iflyaisol.com/v2`), suitable for `test:engines` unit tests.
 *
 * Auth: sort non-empty params by ASCII key name, encode values with Java `URLEncoder`-compatible encoding to build `baseString` ->
 * HMAC-SHA1(`APISecret`) -> base64, placed in the `signature` request header. `baseString` is identical to the final request
 * query string (zero encoding ambiguity, aligned with `tencentUtils`).
 * Credential mapping (verified in testing): console `APPID` -> `appId`, `APIKey` -> `accessKeyId`, `APISecret` -> `accessKeySecret`.
 */
import crypto from 'crypto';
import type { AsrSegment, AsrWord } from './types';

export const XFYUN_API_HOST = 'office-api-ist-dx.iflyaisol.com';
export const XFYUN_UPLOAD_PATH = '/v2/upload';
export const XFYUN_GET_RESULT_PATH = '/v2/getResult';

/** Language tier (carried via `models`): `autodialect` = Chinese/English + 202 dialects; `autominor` = 37 languages (requires manual activation). */
export type XfyunTier = 'autodialect' | 'autominor';

/** Normalize tier: only `'autominor'` maps to the multi-language tier; everything else (including empty/legacy values) defaults to `'autodialect'`. */
export function normalizeXfyunTier(model: string | undefined): XfyunTier {
  return String(model ?? '')
    .trim()
    .toLowerCase() === 'autominor'
    ? 'autominor'
    : 'autodialect';
}

/** Source languages supported by `autodialect` tier (Chinese/English + 202 dialects switch-free; Cantonese is included in the dialect list). */
const XFYUN_DIALECT_LANGS = new Set(['auto', 'zh', 'zh-hant', 'yue', 'en']);

/**
 * Source languages supported by `autominor` tier: official 37 languages (Chinese, English, Japanese, Korean, Russian, French, Spanish, Arabic, German,
 * Thai, Vietnamese, Hindi, Portuguese, Italian, Malay, Indonesian, Filipino, Turkish, Greek, Czech, Urdu, Bengali, Tamil,
 * Ukrainian, Kazakh, Uzbek, Polish, Mongolian, Swahili, Hausa, Persian, Dutch, Swedish, Romanian,
 * Bulgarian, Uyghur, Tibetan) mapped to ISO-639-1 (`fil`/`tl` both map to Filipino; `zh-hant` maps via Chinese).
 */
const XFYUN_MINOR_LANGS = new Set([
  'auto',
  'zh',
  'zh-hant',
  'en',
  'ja',
  'ko',
  'ru',
  'fr',
  'es',
  'ar',
  'de',
  'th',
  'vi',
  'hi',
  'pt',
  'it',
  'ms',
  'id',
  'fil',
  'tl',
  'tr',
  'el',
  'cs',
  'ur',
  'bn',
  'ta',
  'uk',
  'kk',
  'uz',
  'pl',
  'mn',
  'sw',
  'ha',
  'fa',
  'nl',
  'sv',
  'ro',
  'bg',
  'ug',
  'bo',
]);

export type XfyunLanguageSupport = 'ok' | 'switch-tier' | 'unsupported';

/**
 * Pre-upload guard for "tier x task source language" (language recognition is switch-free/automatic; source language is not sent upstream):
 * - `ok`: allowed;
 * - `switch-tier`: unsupported by the current tier, supported by the other tier (bidirectional: e.g. `ja` needs `autominor`, `yue` needs `autodialect`),
 *   prompt user to switch tiers (with activation notice when switching to `autominor`);
 * - `unsupported`: unsupported by both Xfyun tiers (continuing to upload would produce garbled output while still billing).
 * `auto` is valid for both tiers — each tier natively performs switch-free auto-recognition.
 */
export function resolveXfyunLanguageSupport(
  model: string | undefined,
  language: string | undefined,
): XfyunLanguageSupport {
  const tier = normalizeXfyunTier(model);
  const lang =
    String(language ?? '')
      .trim()
      .toLowerCase() || 'auto';
  const allowed =
    tier === 'autominor' ? XFYUN_MINOR_LANGS : XFYUN_DIALECT_LANGS;
  const other = tier === 'autominor' ? XFYUN_DIALECT_LANGS : XFYUN_MINOR_LANGS;
  if (allowed.has(lang)) return 'ok';
  if (other.has(lang)) return 'switch-tier';
  return 'unsupported';
}

/**
 * `dateTime` parameter: local timezone `yyyy-MM-dd'T'HH:mm:ss±HHmm` (e.g. `2026-07-02T22:30:32+0800`).
 * Server validates request freshness (code 100008); callers must regenerate and re-sign on every request (including retries and every poll).
 */
export function buildXfyunDateTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const tzMin = -date.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const tzAbs = Math.abs(tzMin);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(tzAbs / 60))}${pad(tzAbs % 60)}`
  );
}

const RANDOM_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * `signatureRandom`: 16-character alphanumeric random string (mixed case). An `upload` and all subsequent
 * `getResult` calls for the same order must reuse the same value (official requirement to ensure request correlation; verified in testing).
 */
export function buildXfyunRandom(length = 16): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += RANDOM_CHARS[crypto.randomInt(RANDOM_CHARS.length)];
  }
  return out;
}

/**
 * Java `URLEncoder.encode`-compatible encoding (official signing example uses Java `TreeMap` + `URLEncoder`):
 * space -> `+`, keep `A-Za-z0-9 . - * _`, percent-encode the rest — extends `encodeURIComponent`
 * by escaping the remaining `! ' ( ) ~` differences.
 */
export function javaUrlEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/!/g, '%21')
    .replace(/~/g, '%7E')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/**
 * Filter empty values -> sort by parameter name in ASCII order (equivalent to Java `TreeMap` natural order) -> join `k=encoded(v)` with `&`.
 * The output serves as both the signing `baseString` and the final request query string.
 */
export function buildXfyunQuery(
  params: Record<string, string | undefined>,
): string {
  return Object.keys(params)
    .filter((key) => {
      const v = params[key];
      return v !== undefined && v !== null && String(v) !== '';
    })
    .sort()
    .map((key) => `${key}=${javaUrlEncode(String(params[key]))}`)
    .join('&');
}

/** `signature = Base64(HmacSHA1(baseString, APISecret))`, placed in the `signature` request header. */
export function signXfyunRequest(apiSecret: string, query: string): string {
  return crypto
    .createHmac('sha1', Buffer.from(apiSecret, 'utf8'))
    .update(Buffer.from(query, 'utf8'))
    .digest('base64');
}

/**
 * Upload filename: `audio.<real-extension>` — the extension must be preserved because it determines server format detection;
 * discard the original filename (Chinese/special characters expand URL-encoding ambiguity). Fallback to `wav` if unknown/missing.
 */
export function xfyunFileNameFromPath(filePath: string): string {
  const ext = String(filePath ?? '')
    .split('.')
    .pop()
    ?.toLowerCase()
    ?.trim();
  if (!ext || /[\\/]/.test(ext)) return 'audio.wav';
  return `audio.${ext}`;
}

/**
 * Response code classification (`code` is a string such as `'000000'`; HTTP-layer failures may have no `code`):
 * - `success`: `'000000'`
 * - `auth`: `'000002'` APIKey missing/disabled, `'100009'` signature error (`APISecret`),
 *   `'100008'` request timestamp expired (system clock skew), `'100007'` permission error (service not enabled/unauthorized) -> no retry
 * - `retriable`: `'100012'` rate limit exceeded, `'999999'` unknown error, HTTP 429/5xx
 * - `fatal`: all others (parameter/order/quota errors) -> no retry, explicit error
 * In-progress order (`'100013'` order incomplete) and missing/gone order (`'100001'`/`'100037'`/`'100039'`)
 * are handled separately in the polling loop and do not enter this classifier.
 */
export type XfyunCodeClass = 'success' | 'auth' | 'retriable' | 'fatal';

const XFYUN_AUTH_CODES = new Set(['000002', '100007', '100008', '100009']);
const XFYUN_RETRIABLE_CODES = new Set(['100012', '999999']);

export function classifyXfyunCode(
  httpStatus: number,
  code?: string | number | null,
): XfyunCodeClass {
  const c = String(code ?? '').trim();
  if (c) {
    if (c === '000000') return 'success';
    if (XFYUN_AUTH_CODES.has(c)) return 'auth';
    if (XFYUN_RETRIABLE_CODES.has(c)) return 'retriable';
    return 'fatal';
  }
  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
    return 'retriable';
  }
  return 'fatal';
}

/** Treat these codes during polling as "order not found / invalid": resume flow clears persisted record and falls back to fresh upload. */
const XFYUN_ORDER_GONE_CODES = new Set(['100001', '100037', '100039']);

export function isXfyunOrderGone(code?: string | number | null): boolean {
  return XFYUN_ORDER_GONE_CODES.has(String(code ?? '').trim());
}

/**
 * Order `failType` -> actionable error description; returns `null` if no error.
 * `failType=6` (silent audio) is not handled here — callers return empty subtitles as empty success.
 */
export function mapXfyunFailType(failType: unknown): string | null {
  const n = Number(failType);
  if (!Number.isFinite(n) || n === 0) return null;
  switch (n) {
    case 1:
      return 'audio upload failed (failType 1)';
    case 2:
      return 'audio transcode failed, check the file is not corrupted or encrypted (failType 2)';
    case 3:
      return 'audio recognition failed (failType 3)';
    case 4:
      return 'audio duration exceeds the 5-hour limit (failType 4)';
    case 5:
      return 'audio duration check failed (failType 5)';
    default:
      return `transcription failed (failType ${n})`;
  }
}

/** Token attribute: `n` = normal word, `s` = smoothed/filler word, `p` = punctuation, `g` = segment marker. */
interface XfyunToken {
  w: string;
  wp: string;
}

/**
 * Extract `{ text, words, segments }` from `getResult`'s `orderResult` (JSON string or parsed object):
 * - Uses `lattice` (smoothed result, always present; `lattice2` requires extra permission so we do not depend on it);
 * - `json_1best` supports both string (observed in production, needs second `JSON.parse`) and object (docs example format);
 * - Sentence level: `st.bg/ed` (ms) -> `AsrSegment` (sec); sentence text concatenates `wp in {n, p}` in order (skipping `s`/`g`);
 * - Word level: `wp=n` -> `AsrWord`, time = `(bg + wb * 10) / 1000` sec (`wb`/`we` are 10ms frames relative to sentence start);
 *   `wp=p` punctuation is appended inline to the previous word (Xfyun punctuation includes position, more accurate than full-text re-alignment; orphan leading punctuation only goes into sentence text);
 * - Defensive: if any layer has an unexpected shape, skip that element (no misplacement, no crash), degrading to an empty result if all fail.
 */
export function extractXfyunResult(orderResult: unknown): {
  text: string;
  words: AsrWord[];
  segments: AsrSegment[];
} {
  const words: AsrWord[] = [];
  const segments: AsrSegment[] = [];

  let parsed: unknown = orderResult;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { text: '', words, segments };
    }
  }
  const lattice = (parsed as { lattice?: unknown })?.lattice;
  if (!Array.isArray(lattice)) return { text: '', words, segments };

  for (const item of lattice) {
    let best: unknown = (item as { json_1best?: unknown })?.json_1best;
    if (typeof best === 'string') {
      try {
        best = JSON.parse(best);
      } catch {
        continue;
      }
    }
    const st = (best as { st?: unknown })?.st as
      | {
          bg?: unknown;
          ed?: unknown;
          rt?: unknown;
        }
      | undefined;
    if (!st) continue;
    const bgMs = Number(st.bg);
    const edMs = Number(st.ed);
    if (!Number.isFinite(bgMs) || !Number.isFinite(edMs)) continue;

    let sentence = '';
    // Insert spaces between Latin words (English/French/German, common in `autominor` tier):
    // insert a space when both the previous char and the current token's first char are visible ASCII; do not insert around CJK (matches observed mixed Chinese-English output).
    const appendToken = (token: string) => {
      if (
        sentence &&
        /[\x21-\x7e]$/.test(sentence) &&
        /^[A-Za-z0-9]/.test(token)
      ) {
        sentence += ' ';
      }
      sentence += token;
    };
    const rt = Array.isArray(st.rt) ? st.rt : [];
    for (const r of rt) {
      const ws = (r as { ws?: unknown })?.ws;
      if (!Array.isArray(ws)) continue;
      for (const w of ws) {
        const cw = (w as { cw?: unknown })?.cw;
        const first = (Array.isArray(cw) ? cw[0] : undefined) as
          | XfyunToken
          | undefined;
        const token = String(first?.w ?? '');
        const wp = String(first?.wp ?? '');
        if (wp === 's' || wp === 'g' || !token) continue;
        if (wp === 'p') {
          sentence += token;
          // Append punctuation inline to the previous word (Xfyun punctuation always follows the preceding word in the sentence; orphan punctuation only goes into sentence text).
          if (words.length > 0) {
            words[words.length - 1].word += token;
          }
          continue;
        }
        // wp=n normal word
        appendToken(token);
        const wb = Number((w as { wb?: unknown })?.wb);
        const we = Number((w as { we?: unknown })?.we);
        if (Number.isFinite(wb) && Number.isFinite(we)) {
          words.push({
            word: token,
            start: (bgMs + wb * 10) / 1000,
            end: (bgMs + we * 10) / 1000,
          });
        }
      }
    }
    const sText = sentence.trim();
    if (sText) {
      segments.push({ start: bgMs / 1000, end: edMs / 1000, text: sText });
    }
  }

  const text = segments.map((s) => s.text).join(' ');
  return { text, words, segments };
}
