import fs from 'fs';
import crypto from 'crypto';
import type { AsrProvider } from '../../../types/asrProvider';
import {
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../../helpers/taskContext';
import { logMessage, store } from '../../helpers/storeManager';
import type { AsrTranscribeInput, AsrTranscribeResult } from './types';
import { toPositiveNumber } from './openaiCompatUtils';
import {
  XFYUN_API_HOST,
  XFYUN_GET_RESULT_PATH,
  XFYUN_UPLOAD_PATH,
  buildXfyunDateTime,
  buildXfyunQuery,
  buildXfyunRandom,
  classifyXfyunCode,
  extractXfyunResult,
  isXfyunOrderGone,
  mapXfyunFailType,
  normalizeXfyunTier,
  resolveXfyunLanguageSupport,
  signXfyunRequest,
  xfyunFileNameFromPath,
} from './xfyunUtils';

const DEFAULT_TIMEOUT_SEC = 300;
const DEFAULT_MAX_RETRIES = 2;

/** Polling interval schedule: dense at first, then sparse (ms). */
const POLL_INTERVALS_MS: Array<{ intervalMs: number; times: number }> = [
  { intervalMs: 5_000, times: 6 },
  { intervalMs: 10_000, times: 12 },
  { intervalMs: 45_000, times: Number.POSITIVE_INFINITY },
];
/** Official `getResult` limit is <= 100 queries per order; leave headroom. */
const POLL_MAX_QUERIES = 96;
/** Max total wait time for polling (from start of polling); when reached, keep persisted record so rerunning resumes polling. */
const POLL_MAX_WAIT_MS = 62 * 60 * 1000;
/** Number of consecutive single-query failures (network/timeout/retriable code) before aborting. */
const POLL_MAX_CONSECUTIVE_FAILURES = 5;

/** TTL for cross-session resume records: conservative vs. server retention (observed `expireTime` ≈ created + 5 days). */
const PENDING_ORDER_TTL_MS = 72 * 60 * 60 * 1000;
const PENDING_ORDERS_KEY = 'xfyunPendingOrders';

interface XfyunPendingOrder {
  orderId: string;
  /** `getResult` must reuse the same random string as `upload` (official requirement, verified in testing), so persist it with the order. */
  signatureRandom: string;
  createdAt: number;
}

/** Read full table and lazily purge expired records (write back only when changed). */
function readPendingOrders(): Record<string, XfyunPendingOrder> {
  const raw = store.get(PENDING_ORDERS_KEY) as
    | Record<string, XfyunPendingOrder>
    | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const now = Date.now();
  const alive: Record<string, XfyunPendingOrder> = {};
  let dropped = 0;
  for (const [key, rec] of Object.entries(raw)) {
    if (
      rec &&
      typeof rec.orderId === 'string' &&
      typeof rec.signatureRandom === 'string' &&
      Number.isFinite(rec.createdAt) &&
      now - rec.createdAt < PENDING_ORDER_TTL_MS
    ) {
      alive[key] = rec;
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) store.set(PENDING_ORDERS_KEY, alive);
  return alive;
}

function savePendingOrder(key: string, record: XfyunPendingOrder): void {
  const all = readPendingOrders();
  all[key] = record;
  store.set(PENDING_ORDERS_KEY, all);
}

function deletePendingOrder(key: string): void {
  const all = readPendingOrders();
  if (key in all) {
    delete all[key];
    store.set(PENDING_ORDERS_KEY, all);
  }
}

/** Resume fingerprint: compressed audio content hash + provider instance + tier (temp file paths change on each rerun and cannot be used). */
function pendingOrderKey(
  audio: Buffer,
  providerId: string,
  tier: string,
): string {
  const hash = crypto.createHash('sha1').update(audio).digest('hex');
  return `${hash}:${providerId}:${tier}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TaskCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TaskCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Single request: combine external cancellation and timeout into one controller; distinguish cancellation from timeout (retriable). */
async function postXfyunOnce(
  url: string,
  headers: Record<string, string>,
  body: Buffer | string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
  } catch (error) {
    if (externalSignal?.aborted) throw new TaskCancelledError();
    if (timedOut) {
      const e = new Error(`Xfyun ASR request timed out after ${timeoutMs}ms`);
      (e as { retriable?: boolean }).retriable = true;
      throw e;
    }
    (error as { retriable?: boolean }).retriable = true;
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

interface XfyunCredentials {
  appid: string;
  apiKey: string;
  apiSecret: string;
}

/** Sign fresh on every call (`dateTime` has a validity window, code 100008); returns full URL and `signature` header. */
function buildSignedUrl(
  path: string,
  creds: XfyunCredentials,
  extraParams: Record<string, string | undefined>,
): { url: string; signature: string } {
  const query = buildXfyunQuery({
    appId: creds.appid,
    accessKeyId: creds.apiKey,
    dateTime: buildXfyunDateTime(),
    ...extraParams,
  });
  return {
    url: `https://${XFYUN_API_HOST}${path}?${query}`,
    signature: signXfyunRequest(creds.apiSecret, query),
  };
}

interface XfyunUploadOutcome {
  orderId: string;
  taskEstimateTimeMs: number;
}

/** Upload and create order (bounded exponential backoff retries; regenerate `dateTime` and re-sign on each attempt). */
async function uploadOrder(options: {
  creds: XfyunCredentials;
  audio: Buffer;
  audioPath: string;
  tier: string;
  signatureRandom: string;
  timeoutMs: number;
  maxRetries: number;
  signal?: AbortSignal;
}): Promise<XfyunUploadOutcome> {
  const {
    creds,
    audio,
    audioPath,
    tier,
    signatureRandom,
    timeoutMs,
    maxRetries,
    signal,
  } = options;
  let attempt = 0;
  for (;;) {
    throwIfSignalCancelled(signal);
    try {
      const { url, signature } = buildSignedUrl(XFYUN_UPLOAD_PATH, creds, {
        signatureRandom,
        fileName: xfyunFileNameFromPath(audioPath),
        fileSize: String(audio.length),
        // Disable server-side duration check: avoids ffprobe duration dependency and eliminates the entire `failType=5` error class.
        durationCheckDisable: 'true',
        language: tier,
      });
      const res = await postXfyunOnce(
        url,
        { 'Content-Type': 'application/octet-stream', signature },
        audio,
        timeoutMs,
        signal,
      );
      const bodyText = await res.text().catch(() => '');
      let data: { code?: unknown; descInfo?: unknown; content?: unknown };
      try {
        data = JSON.parse(bodyText);
      } catch {
        data = {};
      }
      const code = data?.code as string | number | undefined;
      const cls = classifyXfyunCode(res.status, code ?? null);
      if (cls === 'success') {
        const content = data?.content as
          | { orderId?: unknown; taskEstimateTime?: unknown }
          | undefined;
        const orderId = String(content?.orderId ?? '').trim();
        if (!orderId) {
          throw new Error('Xfyun ASR upload succeeded but no orderId returned');
        }
        return {
          orderId,
          taskEstimateTimeMs: Number(content?.taskEstimateTime) || 0,
        };
      }
      const reason = String(data?.descInfo ?? '') || bodyText.slice(0, 300);
      if (cls === 'retriable' && attempt < maxRetries) {
        attempt += 1;
        logMessage(
          `Xfyun ASR upload: HTTP ${res.status} code ${code ?? '(none)'} ${reason}, retry ${attempt}/${maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), signal);
        continue;
      }
      if (cls === 'auth') {
        throw new Error(
          `Xfyun ASR auth failed (code ${code}): ${reason} — check APPID / APIKey / APISecret and system clock`.trim(),
        );
      }
      throw new Error(
        `Xfyun ASR upload failed: HTTP ${res.status} code ${code ?? '(none)'} ${reason}`.trim(),
      );
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      if (signal?.aborted) throw new TaskCancelledError();
      const retriable = (error as { retriable?: boolean })?.retriable === true;
      if (retriable && attempt < maxRetries) {
        attempt += 1;
        logMessage(
          `Xfyun ASR upload: request error, retry ${attempt}/${maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), signal);
        continue;
      }
      throw error;
    }
  }
}

type XfyunPollOutcome =
  | { kind: 'done'; result: AsrTranscribeResult }
  | { kind: 'order-gone' };

/** Get next polling wait duration based on the stepped schedule. */
function pollIntervalMs(queryIndex: number): number {
  let remaining = queryIndex;
  for (const { intervalMs, times } of POLL_INTERVALS_MS) {
    if (remaining < times) return intervalMs;
    remaining -= times;
  }
  return POLL_INTERVALS_MS[POLL_INTERVALS_MS.length - 1].intervalMs;
}

/**
 * Poll order until completed, failed, expired/gone, or budget exhausted.
 * Single-query failures do not abort the order (aborts after `POLL_MAX_CONSECUTIVE_FAILURES` consecutive failures);
 * `auth`/`fatal` codes throw immediately; missing/invalid order returns `order-gone` for caller handling.
 */
async function pollOrder(options: {
  creds: XfyunCredentials;
  orderId: string;
  signatureRandom: string;
  firstDelayMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<XfyunPollOutcome> {
  const { creds, orderId, signatureRandom, firstDelayMs, timeoutMs, signal } =
    options;
  const startedAt = Date.now();
  let consecutiveFailures = 0;

  await sleep(firstDelayMs, signal);
  for (let query = 0; query < POLL_MAX_QUERIES; query += 1) {
    throwIfSignalCancelled(signal);
    if (Date.now() - startedAt > POLL_MAX_WAIT_MS) break;

    let handled = false;
    try {
      const { url, signature } = buildSignedUrl(XFYUN_GET_RESULT_PATH, creds, {
        signatureRandom,
        orderId,
        resultType: 'transfer',
      });
      const res = await postXfyunOnce(
        url,
        { 'Content-Type': 'application/json', signature },
        '{}',
        timeoutMs,
        signal,
      );
      const bodyText = await res.text().catch(() => '');
      let data:
        | {
            code?: unknown;
            descInfo?: unknown;
            content?: {
              orderInfo?: { status?: unknown; failType?: unknown };
              orderResult?: unknown;
            };
          }
        | undefined;
      try {
        data = JSON.parse(bodyText);
      } catch {
        data = undefined;
      }
      const code = data?.code as string | number | undefined;

      if (isXfyunOrderGone(code)) return { kind: 'order-gone' };
      if (String(code ?? '').trim() === '100013') {
        // Order not finished yet: continue polling.
        consecutiveFailures = 0;
        handled = true;
      } else {
        const cls = classifyXfyunCode(res.status, code ?? null);
        if (cls === 'success') {
          consecutiveFailures = 0;
          const info = data?.content?.orderInfo;
          const status = Number(info?.status);
          if (status === 4 || status === -1) {
            const failType = Number(info?.failType);
            if (
              status === 4 &&
              (!Number.isFinite(failType) || failType === 0)
            ) {
              return {
                kind: 'done',
                result: assembleResult(data?.content?.orderResult),
              };
            }
            if (failType === 6) {
              // Silent audio: treat as empty success (consistent with local engines: no speech -> empty subtitles).
              logMessage(
                'Xfyun ASR: silent audio (failType 6), returning empty result',
                'warning',
              );
              return {
                kind: 'done',
                result: {
                  text: '',
                  segments: [],
                  words: [],
                  hasWordTimestamps: false,
                },
              };
            }
            // Order definitively terminated (failed state): mark `orderFinal` so caller clears persisted record.
            const failErr = new Error(
              `Xfyun ASR order failed: ${mapXfyunFailType(failType) ?? `status ${status}`}`,
            );
            (failErr as { orderFinal?: boolean }).orderFinal = true;
            throw failErr;
          }
          // status 0/3: processing.
          handled = true;
        } else if (cls === 'auth') {
          // Auth failed: keep persisted record (rerunning after fixing credentials can still resume the original order).
          const reason = String(data?.descInfo ?? '') || bodyText.slice(0, 300);
          throw new Error(
            `Xfyun ASR auth failed (code ${code}): ${reason}`.trim(),
          );
        } else if (cls === 'fatal') {
          // Business failure (parameter error, etc.): mark `orderFinal` to clear record and avoid hitting the same poisoned order on rerun.
          const reason = String(data?.descInfo ?? '') || bodyText.slice(0, 300);
          const fatalErr = new Error(
            `Xfyun ASR getResult failed: HTTP ${res.status} code ${code ?? '(none)'} ${reason}`.trim(),
          );
          (fatalErr as { orderFinal?: boolean }).orderFinal = true;
          throw fatalErr;
        } else {
          // retriable: count toward consecutive failures.
          consecutiveFailures += 1;
          logMessage(
            `Xfyun ASR poll: HTTP ${res.status} code ${code ?? '(none)'}, consecutive failures ${consecutiveFailures}/${POLL_MAX_CONSECUTIVE_FAILURES}`,
            'warning',
          );
          if (consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES) {
            throw new Error(
              `Xfyun ASR poll failed ${POLL_MAX_CONSECUTIVE_FAILURES} times in a row (last: HTTP ${res.status} code ${code ?? '(none)'})`,
            );
          }
          handled = true;
        }
      }
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      if (signal?.aborted) throw new TaskCancelledError();
      if ((error as { retriable?: boolean })?.retriable === true) {
        consecutiveFailures += 1;
        logMessage(
          `Xfyun ASR poll: request error, consecutive failures ${consecutiveFailures}/${POLL_MAX_CONSECUTIVE_FAILURES}`,
          'warning',
        );
        if (consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES) throw error;
        handled = true;
      } else {
        throw error;
      }
    }

    if (handled) {
      await sleep(pollIntervalMs(query), signal);
    }
  }

  // Query/time budget exceeded: order is likely still processing on the server; keep persisted record for resume on rerun.
  throw new Error(
    'Xfyun ASR: order still processing after polling budget exhausted; rerun the task later to resume polling this order (no re-upload, no extra billing)',
  );
}

/** Assemble transcription result; code 0 + empty text (no speech, etc.) is treated as empty success. */
function assembleResult(orderResult: unknown): AsrTranscribeResult {
  const { text, words, segments } = extractXfyunResult(orderResult);
  if (!text.trim()) {
    logMessage(
      'Xfyun ASR: empty transcription (silent audio?), returning empty result',
      'warning',
    );
    return { text: '', segments: [], words: [], hasWordTimestamps: false };
  }
  return { text, segments, words, hasWordTimestamps: words.length > 0 };
}

/**
 * iFlytek (Xfyun) "Audio File Transcription LLM" service (first async order-based cloud ASR service).
 *
 * Auth: APPID/APIKey/APISecret (mapped to `appId`/`accessKeyId`/`accessKeySecret`),
 * sorted parameters signed with HmacSHA1 into the `signature` header, with `dateTime` regenerated and re-signed on every request.
 * Flow: direct `octet-stream` `upload` to create order -> stepped polling `getResult` (<= 96 queries and <= 62 min) ->
 * parse `lattice` into sentence/word-level timestamps (word-level feeds the built-in sentence segmentation pipeline, with inline punctuation).
 * `input.model` selects the language tier (`autodialect`/`autominor`) with automatic switch-free language recognition;
 * if the tier does not support the task's source language, fail before uploading (uploading would only produce garbled output while still billing).
 * Cross-session resume (design D10): persist `orderId` by "audio content hash + provider instance + tier" right after upload succeeds,
 * so rerunning the same task after app restart skips upload and resumes polling directly; delete record on order completion,
 * keep record on polling budget exhaustion, and clear record & fall back to fresh upload if the order is gone.
 */
export async function transcribeWithXfyun(
  provider: AsrProvider,
  input: AsrTranscribeInput,
): Promise<AsrTranscribeResult> {
  const appid = String(provider?.appid ?? '').trim();
  const apiKey = String(provider?.apiKey ?? '').trim();
  const apiSecret = String(provider?.apiSecret ?? '').trim();
  if (!appid || !apiKey || !apiSecret) {
    throw new Error('Xfyun ASR: APPID / APIKey / APISecret are required');
  }
  if (!fs.existsSync(input.audioPath)) {
    throw new Error(`Xfyun ASR: audio file not found: ${input.audioPath}`);
  }

  const tier = normalizeXfyunTier(input.model);
  const support = resolveXfyunLanguageSupport(tier, input.language);
  if (support === 'switch-tier') {
    throw new Error(
      tier === 'autodialect'
        ? `Xfyun ASR: source language "${input.language}" is not covered by the autodialect tier (Chinese/English/dialects). Switch the model to autominor (37 languages, requires activation with iFlytek support)`
        : `Xfyun ASR: source language "${input.language}" is not covered by the autominor tier (37 languages). Switch the model to autodialect (Chinese/English/dialects)`,
    );
  }
  if (support === 'unsupported') {
    throw new Error(
      `Xfyun ASR: source language "${input.language}" is not supported by Xfyun transcription`,
    );
  }

  const creds: XfyunCredentials = { appid, apiKey, apiSecret };
  const timeoutMs =
    toPositiveNumber(provider.requestTimeoutSec, DEFAULT_TIMEOUT_SEC) * 1000;
  const maxRetries = Math.max(
    0,
    Math.floor(toPositiveNumber(provider.maxRetries, DEFAULT_MAX_RETRIES)),
  );

  const audio = fs.readFileSync(input.audioPath);
  const orderKey = pendingOrderKey(audio, String(provider.id ?? ''), tier);
  let resumed: XfyunPendingOrder | undefined = readPendingOrders()[orderKey];

  for (;;) {
    throwIfSignalCancelled(input.signal);
    let orderId: string;
    let signatureRandom: string;
    let firstDelayMs: number;

    if (resumed) {
      orderId = resumed.orderId;
      signatureRandom = resumed.signatureRandom;
      firstDelayMs = 0;
      logMessage(
        `Xfyun ASR: resuming existing order ${orderId} (created ${Math.round((Date.now() - resumed.createdAt) / 60000)}min ago)`,
        'info',
      );
    } else {
      signatureRandom = buildXfyunRandom();
      const uploaded = await uploadOrder({
        creds,
        audio,
        audioPath: input.audioPath,
        tier,
        signatureRandom,
        timeoutMs,
        maxRetries,
        signal: input.signal,
      });
      orderId = uploaded.orderId;
      savePendingOrder(orderKey, {
        orderId,
        signatureRandom,
        createdAt: Date.now(),
      });
      // Initial poll delay references server estimate (observed to be pessimistic, so halved) clamped to 3-30s; fallback to 5s if missing.
      firstDelayMs =
        uploaded.taskEstimateTimeMs > 0
          ? Math.min(Math.max(uploaded.taskEstimateTimeMs / 2, 3_000), 30_000)
          : 5_000;
      logMessage(
        `Xfyun ASR: order ${orderId} created (estimate ${Math.round(uploaded.taskEstimateTimeMs / 1000)}s, tier ${tier})`,
        'info',
      );
    }

    try {
      const outcome = await pollOrder({
        creds,
        orderId,
        signatureRandom,
        firstDelayMs,
        timeoutMs,
        signal: input.signal,
      });
      if (outcome.kind === 'order-gone') {
        if (resumed) {
          // Persisted order is no longer valid (expired/deleted): clear record and fall back to a fresh upload.
          logMessage(
            `Xfyun ASR: resumed order ${orderId} no longer exists, falling back to a fresh upload`,
            'warning',
          );
          deletePendingOrder(orderKey);
          resumed = undefined;
          continue;
        }
        deletePendingOrder(orderKey);
        throw new Error(
          `Xfyun ASR: order ${orderId} not found right after creation`,
        );
      }
      deletePendingOrder(orderKey);
      return outcome.result;
    } catch (error) {
      // Clear record only when the order is definitively finished/poisoned (status=-1, getResult business failure);
      // always keep it on cancellation, polling exhaustion, consecutive network failures, or auth failure — the order is still running on the server,
      // so rerunning resumes polling without duplicate billing, with `order-gone` fallback and 72h TTL as safety nets.
      if ((error as { orderFinal?: boolean })?.orderFinal === true) {
        deletePendingOrder(orderKey);
      }
      throw error;
    }
  }
}
