/**
 * Pure functions for the Google Free Translate chrome lane (translate_a/t, client=dict-chrome-ex):
 * query string construction, chunking, response parsing, and unusual-traffic page detection.
 * Performs no I/O and writes no logs.
 *
 * Protocol facts come from local live testing and public discussions, without referencing any third-party code;
 * see openspec/changes/add-google-chrome-client-lane/design.md for evidence and trade-offs.
 */

export const CHROME_ENDPOINT = 'https://translate.googleapis.com/translate_a/t';
export const CHROME_CLIENT = 'dict-chrome-ex';
/** Max character length per text before sending (consistent with the gtx lane). */
export const MAX_TEXT_LENGTH = 5000;
/** Max query string length per request (including client, sl, tl); 16 KB GET requests succeeded in testing, so ~1/3 is used here. */
export const MAX_QUERY_BYTES = 6000;
/** Max number of q parameters carried in a single request. */
export const MAX_ITEMS_PER_REQUEST = 50;

// Without the u flag: matches by UTF-16 code units in order to find lone surrogates.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ABUSE_MARKERS = ['unusual traffic', 'automated queries', '/sorry/'];
const MAX_BODY_SCAN = 100_000;

/**
 * Prepare text before sending: truncate to MAX_TEXT_LENGTH without splitting an emoji in half;
 * replace lone surrogates (which can appear in corrupted subtitle files) with U+FFFD so encoding does not throw URIError.
 */
export function prepareText(text: string): string {
  let cut = text;
  if (text.length > MAX_TEXT_LENGTH) {
    cut = text.slice(0, MAX_TEXT_LENGTH);
    const last = cut.charCodeAt(cut.length - 1);
    const next = text.charCodeAt(MAX_TEXT_LENGTH);
    const splitsPair =
      last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    if (splitsPair) cut = cut.slice(0, -1);
  }
  return cut.replace(LONE_SURROGATE, '\uFFFD');
}

/**
 * `client=dict-chrome-ex&sl=…&tl=…&q=…&q=…` (without leading `?`).
 * axios serializes arrays as `q[]=`, which the server rejects, so the query string is built manually here.
 */
export function buildChromeQuery(
  texts: string[],
  sl: string,
  tl: string,
): string {
  const params = new URLSearchParams();
  params.append('client', CHROME_CLIENT);
  params.append('sl', sl);
  params.append('tl', tl);
  for (const text of texts) params.append('q', prepareText(text));
  return params.toString();
}

export interface ChromeChunk {
  /** Positions of these texts in the original list, preserving original order. */
  indexes: number[];
  /** Actual texts sent (truncated, with lone surrogates handled). */
  texts: string[];
}

/** Byte size occupied by `&q=<encoded text>`; after query encoding everything is ASCII, so char count equals byte count. */
function queryCost(text: string): number {
  return 1 + new URLSearchParams([['q', text]]).toString().length;
}

/**
 * Split a batch of texts into multiple requests: each chunk has at most MAX_ITEMS_PER_REQUEST q items and at most
 * MAX_QUERY_BYTES bytes in the query string; a single item that exceeds the budget on its own forms a dedicated chunk
 * without being split. Empty and whitespace-only strings are omitted from requests and restored in-place by the caller.
 */
export function planChromeChunks(
  list: string[],
  sl: string,
  tl: string,
): ChromeChunk[] {
  const base = buildChromeQuery([], sl, tl).length;
  const chunks: ChromeChunk[] = [];
  let current: ChromeChunk | undefined;
  let size = 0; // only meaningful while `current` exists

  list.forEach((raw, index) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const text = prepareText(raw);
    const cost = queryCost(text);
    if (
      current &&
      (current.texts.length >= MAX_ITEMS_PER_REQUEST ||
        size + cost > MAX_QUERY_BYTES)
    ) {
      chunks.push(current);
      current = undefined;
    }
    if (!current) {
      current = { indexes: [], texts: [] };
      size = base;
    }
    current.indexes.push(index);
    current.texts.push(text);
    size += cost;
  });
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Each member declares the other's fields as `undefined`: the repo compiles with `strict: false`, so `ok` cannot narrow
 * the union type, meaning both `reason` and `translations` must be readable on either branch.
 */
export type ChromeParseResult =
  | {
      ok: true;
      translations: string[];
      reason?: undefined;
      emptyItems?: undefined;
    }
  | {
      ok: false;
      reason: string;
      emptyItems: number;
      translations?: undefined;
    };

/**
 * A valid response is an array whose length equals the number of q parameters, with elements either strings
 * (explicit sl) or arrays whose first item is a string ([translatedText, detectedLanguage] when sl=auto).
 * Mismatched counts, unexpected shapes, or any empty translation item are protocol errors, and partial results
 * are never returned. Failure reasons contain counts only, never response content.
 *
 * Every item in the response corresponds to a non-blank input (blank entries are not sent), and the service
 * returns the original text for untranslatable lines (♪, ..., {\an8}), so an empty translation is a degraded
 * answer rather than a valid result: during the 2026-10-15 live smoke test, a 20-item batch returned 8 empty
 * strings while the other 12 items were normal.
 *
 * When rejected, `emptyItems` is the number of empty translations: only this rejection category (> 0) represents
 * an occasional degraded answer worth retrying once with the same request; count, shape, and non-array rejections
 * are structural, with `emptyItems` set to 0.
 */
export function parseChromeResponse(
  data: unknown,
  expected: number,
): ChromeParseResult {
  if (!Array.isArray(data)) {
    return { ok: false, reason: 'unexpected response', emptyItems: 0 };
  }
  if (data.length !== expected) {
    return {
      ok: false,
      reason: `expected ${expected} translations, got ${data.length}`,
      emptyItems: 0,
    };
  }
  const translations: string[] = [];
  for (const item of data) {
    if (typeof item === 'string') {
      translations.push(item);
    } else if (Array.isArray(item) && typeof item[0] === 'string') {
      translations.push(item[0]);
    } else {
      return { ok: false, reason: 'unexpected item shape', emptyItems: 0 };
    }
  }
  const empty = translations.filter((translation) => !translation.trim());
  if (empty.length > 0) {
    return {
      ok: false,
      reason: `${empty.length} of ${expected} translations are empty`,
      emptyItems: empty.length,
    };
  }
  return { ok: true, translations };
}

/**
 * Checks whether the response is Google's "unusual traffic" block page: HTTP 429 or 403, and the response body
 * contains one of the markers (case-insensitive; body may be a string or already parsed into an object by axios).
 * All other cases are treated as ordinary failures.
 */
export function isAbusePage(
  status: number | undefined,
  body: unknown,
): boolean {
  if (status !== 429 && status !== 403) return false;
  let text: string;
  if (typeof body === 'string') {
    text = body;
  } else if (body === undefined || body === null) {
    return false;
  } else if (Buffer.isBuffer(body)) {
    text = body.toString('utf8');
  } else {
    try {
      text = JSON.stringify(body) ?? '';
    } catch {
      return false;
    }
  }
  const lower = text.slice(0, MAX_BODY_SCAN).toLowerCase();
  return ABUSE_MARKERS.some((marker) => lower.includes(marker));
}
