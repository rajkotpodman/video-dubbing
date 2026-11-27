import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { logMessage } from '../helpers/storeManager';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import {
  acquire,
  resolveRateLimitConfig,
  type RateLimitConfig,
} from '../translate/utils/rateLimiter';
import {
  isTaskCancelledError,
  throwIfSignalCancelled,
} from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';
import {
  CHROME_ENDPOINT,
  buildChromeQuery,
  isAbusePage,
  parseChromeResponse,
  planChromeChunks,
  type ChromeChunk,
} from './googleFreeProtocol';

/**
 * Google Free Translate, no API key required. Internally uses two lanes:
 * - chrome lane: translate_a/t?client=dict-chrome-ex, translates a batch of texts in one request;
 * - gtx lane: translate_a/single?client=gtx, translates one segment per request (legacy implementation).
 *
 * Each chunk tries the chrome lane first, falling back to gtx if chrome is unavailable (cooling down or probe slot busy) or fails on the chunk.
 * Each lane maintains in-process health state: rate-limited / blocked (429 / 403 with unusual traffic page) cools down starting at 10 minutes, doubling up to
 * 60 minutes max; other failures cool down for 120 seconds after 3 consecutive failures; once cooldown ends, only a single probe request is allowed through. State is not persisted to disk.
 * Unofficial endpoints, subject to change or rate limiting at any time; see
 * openspec/changes/add-google-chrome-client-lane/design.md for evidence and trade-offs.
 */

const GTX_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_TIMEOUT_MS = 15_000;
/** A chunk is asked at most 2 times on chrome: only chunks rejected due to empty items are retried once (see requestChrome). */
const CHROME_MAX_ASKS = 2;
const BLOCKED_BASE_COOLDOWN_MS = 10 * 60_000;
const BLOCKED_MAX_COOLDOWN_MS = 60 * 60_000;
const FAILURE_THRESHOLD = 3;
const FAILURE_COOLDOWN_MS = 120_000;
/** Includes `(network)`: messages containing 403 / 401 would otherwise be treated as configuration errors by isConfigurationError and abort the task. */
const ERROR_PREFIX = 'Google free translate failed (network)';

type LaneId = 'chrome' | 'gtx';
/** Lane order is an internal constant, not a user setting. */
const LANE_ORDER: LaneId[] = ['chrome', 'gtx'];

interface LaneState {
  /** Consecutive ordinary failure count (blocked/rate-limited failures are not counted). */
  failures: number;
  /** Consecutive blocked count, determining the next cooldown duration. */
  level: number;
  /** Cooldown expiration timestamp; 0 means healthy. Remains non-zero after cooldown expires until cleared by a successful request. */
  coolUntil: number;
  /** Whether a post-cooldown probe request is currently in flight. */
  probing: boolean;
}

const freshLane = (): LaneState => ({
  failures: 0,
  level: 0,
  coolUntil: 0,
  probing: false,
});
const lanes: Record<LaneId, LaneState> = {
  chrome: freshLane(),
  gtx: freshLane(),
};

type FailureKind = 'blocked' | 'failure';

class LaneFailure extends Error {
  readonly kind: FailureKind;

  constructor(kind: FailureKind, detail: string) {
    super(detail);
    this.kind = kind;
  }
}

interface CallContext {
  signal?: AbortSignal;
  rateKey: string;
  rateCfg: RateLimitConfig;
}

function networkError(detail: string): Error {
  return new Error(`${ERROR_PREFIX}: ${detail}`);
}

/** Error message contains only the status code or transport message, excluding response body, URL, and subtitle text. */
function toLaneFailure(error: unknown): LaneFailure {
  if (error instanceof LaneFailure) return error;
  const failure = error as any;
  const status: number | undefined = failure?.response?.status;
  if (isAbusePage(status, failure?.response?.data)) {
    return new LaneFailure('blocked', `HTTP ${status} (blocked)`);
  }
  return new LaneFailure(
    'failure',
    status
      ? `HTTP ${status}`
      : String(failure?.message || 'request error').slice(0, 200),
  );
}

// ---------------------------------------------------------------------------
// Lane health
// ---------------------------------------------------------------------------

interface LaneEntry {
  /** false: this lane cannot be used right now. */
  ok: boolean;
  /** When ok is true: this request is the post-cooldown recovery probe. */
  probe?: boolean;
  /** When ok is false: remaining wait time in ms; 0 if a probe is in progress. */
  retryAfterMs?: number;
}

/** Request access to a lane: allow immediately if healthy; allow only one probe after cooldown expires; otherwise treat as unavailable. */
function enterLane(id: LaneId): LaneEntry {
  const lane = lanes[id];
  if (lane.coolUntil === 0) return { ok: true, probe: false };
  if (lane.probing) return { ok: false, retryAfterMs: 0 };
  const remaining = lane.coolUntil - Date.now();
  if (remaining > 0) return { ok: false, retryAfterMs: remaining };
  lane.probing = true;
  return { ok: true, probe: true };
}

function coolDown(id: LaneId, ms: number, kind: FailureKind): void {
  const lane = lanes[id];
  lane.coolUntil = Date.now() + ms;
  lane.probing = false;
  logMessage(
    `googleFree: ${id} lane ${kind}, cooling down for ${Math.round(ms / 1000)} s`,
    'warning',
  );
}

function recordSuccess(id: LaneId): void {
  const lane = lanes[id];
  const recovering = lane.coolUntil !== 0;
  lane.failures = 0;
  lane.level = 0;
  lane.coolUntil = 0;
  lane.probing = false;
  if (recovering) logMessage(`googleFree: ${id} lane recovered`, 'info');
}

function recordFailure(id: LaneId, kind: FailureKind, wasProbe: boolean): void {
  const lane = lanes[id];
  // Concurrent request sent before cooldown started failed: cooldown was already triggered by the earlier failure, do not escalate again
  if (lane.coolUntil !== 0 && !wasProbe) return;
  if (kind === 'blocked') {
    lane.level += 1;
    coolDown(
      id,
      Math.min(
        BLOCKED_BASE_COOLDOWN_MS * 2 ** (lane.level - 1),
        BLOCKED_MAX_COOLDOWN_MS,
      ),
      'blocked',
    );
    return;
  }
  lane.failures += 1;
  if (wasProbe || lane.failures >= FAILURE_THRESHOLD) {
    coolDown(id, FAILURE_COOLDOWN_MS, 'failure');
  }
}

/** Remaining wait time before this lane can be used; null means available now (including when cooldown has expired and probing is allowed). */
function laneWait(id: LaneId): number | null {
  const lane = lanes[id];
  if (lane.coolUntil === 0) return null;
  if (lane.probing) return 0;
  const remaining = lane.coolUntil - Date.now();
  return remaining > 0 ? remaining : null;
}

/** For the fallback chain: skip Google when both lanes are unavailable, avoiding a guaranteed failure per batch before switching to the next provider. */
export function getGoogleFreeAvailability(): {
  available: boolean;
  retryAfterMs?: number;
} {
  const waits = LANE_ORDER.map(laneWait);
  if (waits.some((wait) => wait === null)) return { available: true };
  return {
    available: false,
    retryAfterMs: Math.min(...(waits as number[])),
  };
}

// ---------------------------------------------------------------------------
// Requests for the two lanes
// ---------------------------------------------------------------------------

/**
 * chrome lane: one request per chunk, either the whole chunk succeeds or the whole chunk is discarded.
 * Only chunks rejected due to empty items (occasional degraded responses) are retried once with the same request
 * without mixing the two responses; item-count or shape mismatches are not retried. The retry calls
 * `acquire`, respects cancellation, and writes no logs like any other request; the two attempts together
 * count at most as one failure on the lane (recorded by the caller).
 */
async function requestChrome(
  texts: string[],
  sl: string,
  tl: string,
  ctx: CallContext,
): Promise<string[]> {
  const url = `${CHROME_ENDPOINT}?${buildChromeQuery(texts, sl, tl)}`;
  for (let ask = 1; ; ask += 1) {
    await acquire(ctx.rateKey, ctx.rateCfg, ctx.signal);
    let response;
    try {
      response = await axios.get(url, {
        headers: { 'User-Agent': USER_AGENT },
        timeout: CHROME_TIMEOUT_MS,
        signal: ctx.signal,
      });
    } catch (error) {
      throwIfSignalCancelled(ctx.signal);
      throw toLaneFailure(error);
    }
    throwIfSignalCancelled(ctx.signal);

    const parsed = parseChromeResponse(response.data, texts.length);
    if (parsed.ok) return parsed.translations;
    if (parsed.emptyItems > 0 && ask < CHROME_MAX_ASKS) continue;
    throw new LaneFailure('failure', parsed.reason);
  }
}

/** gtx lane: preserves the original request behavior, one request per text; any single failure fails the whole chunk. */
async function requestGtx(
  texts: string[],
  sl: string,
  tl: string,
  ctx: CallContext,
): Promise<string[]> {
  const translations: string[] = [];
  for (const text of texts) {
    await acquire(ctx.rateKey, ctx.rateCfg, ctx.signal);
    let response;
    try {
      response = await axios.get(GTX_ENDPOINT, {
        params: { client: 'gtx', sl, tl, dt: 't', q: text },
        headers: { 'User-Agent': USER_AGENT },
        timeout: TRANSLATION_REQUEST_TIMEOUT,
        signal: ctx.signal,
      });
    } catch (error) {
      throwIfSignalCancelled(ctx.signal);
      throw toLaneFailure(error);
    }
    throwIfSignalCancelled(ctx.signal);

    const data = response.data;
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new LaneFailure('failure', 'unexpected response');
    }
    // data[0] = [[translatedSegment, originalSegment, ...], ...]
    translations.push(
      data[0]
        .map((segment: any) =>
          Array.isArray(segment) && segment[0] ? segment[0] : '',
        )
        .join(''),
    );
  }
  return translations;
}

const REQUESTERS: Record<
  LaneId,
  (
    texts: string[],
    sl: string,
    tl: string,
    ctx: CallContext,
  ) => Promise<string[]>
> = { chrome: requestChrome, gtx: requestGtx };

function describeWait(retryAfterMs: number): string {
  const seconds = Math.ceil(retryAfterMs / 1000);
  return seconds > 0 ? `retry in ${seconds} s` : 'recovery probe in progress';
}

/**
 * Single chunk: try chrome first, fall back to gtx on failure (including skipped during cooldown), switching at most once per chunk without looping.
 * Results from the two lanes are never mixed; if both fail, the entire chunk fails without returning partial results.
 */
async function translateChunk(
  chunk: ChromeChunk,
  sl: string,
  tl: string,
  ctx: CallContext,
): Promise<string[]> {
  const notes: string[] = [];
  const waits: number[] = [];
  let attempted = false;

  for (const id of LANE_ORDER) {
    const entry = enterLane(id);
    if (!entry.ok) {
      waits.push(entry.retryAfterMs);
      notes.push(
        `${id} lane: cooling down (${describeWait(entry.retryAfterMs)})`,
      );
      continue;
    }
    attempted = true;
    try {
      const translations = await REQUESTERS[id](chunk.texts, sl, tl, ctx);
      recordSuccess(id);
      return translations;
    } catch (error) {
      // Cancellation does not count as a lane failure
      if (isTaskCancelledError(error)) throw error;
      const failure = toLaneFailure(error);
      recordFailure(id, failure.kind, entry.probe);
      notes.push(`${id} lane: ${failure.message}`);
    } finally {
      // a cancelled probe must not block the next one
      if (entry.probe) lanes[id].probing = false;
    }
  }

  if (!attempted) {
    throw networkError(
      `temporarily unavailable (both lanes cooling down, ${describeWait(Math.min(...waits))})`,
    );
  }
  throw networkError(notes.join('; '));
}

export default async function googleFree(
  query: string | string[],
  proof: Record<string, any>,
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
): Promise<string | string[]> {
  throwIfSignalCancelled(options?.signal);
  const list = Array.isArray(query) ? query : [query];
  const sl = convertLanguageCode(sourceLanguage, 'google') || 'auto';
  const tl = convertLanguageCode(targetLanguage, 'google');
  if (!tl) {
    throw new Error('not supported language');
  }

  const ctx: CallContext = {
    signal: options?.signal,
    rateKey: `googleFree:${proof?.id || 'googleFree'}`,
    rateCfg: resolveRateLimitConfig(proof),
  };

  // Blank entries are not sent in requests and remain as-is in their original positions
  const results = list.map((item) => (typeof item === 'string' ? item : ''));
  try {
    for (const chunk of planChromeChunks(list, sl, tl)) {
      const translations = await translateChunk(chunk, sl, tl, ctx);
      chunk.indexes.forEach((index, position) => {
        results[index] = translations[position];
      });
    }
  } catch (error) {
    if (isTaskCancelledError(error)) throw error;
    const message = String((error as Error)?.message || 'request error');
    throw message.startsWith(ERROR_PREFIX) ? error : networkError(message);
  }

  return Array.isArray(query) ? results : results[0];
}

export const __test__ = {
  reset: () => {
    lanes.chrome = freshLane();
    lanes.gtx = freshLane();
  },
  laneState: (id: LaneId) => ({ ...lanes[id] }),
};
