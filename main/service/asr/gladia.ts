import fs from 'fs';
import path from 'path';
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
  GLADIA_PRERECORDED_PATH,
  GLADIA_UPLOAD_PATH,
  buildGladiaInitBody,
  classifyGladiaStatus,
  extractGladiaResult,
  isGladiaJobGone,
  normalizeGladiaBaseURL,
  normalizeGladiaModel,
  resolveGladiaLanguage,
} from './gladiaUtils';

const DEFAULT_TIMEOUT_SEC = 300;
const DEFAULT_MAX_RETRIES = 2;

/** Polling interval schedule: Gladia processes quickly (~60s per hour of audio), denser at first and sparser later (ms). */
const POLL_INTERVALS_MS: Array<{ intervalMs: number; times: number }> = [
  { intervalMs: 2_000, times: 10 },
  { intervalMs: 5_000, times: 24 },
  { intervalMs: 15_000, times: Number.POSITIVE_INFINITY },
];
/** Total polling wait limit (measured from polling start); if reached, keep the persisted record so rerunning the task resumes polling. */
const POLL_MAX_WAIT_MS = 30 * 60 * 1000;
/** Mark as failed when single poll failures (network/timeout/retriable status) reach this consecutive count. */
const POLL_MAX_CONSECUTIVE_FAILURES = 5;

/** Cross-session resume record TTL: aligned with xfyun at 72h (Gladia retains results much longer, so a conservative value suffices). */
const PENDING_JOB_TTL_MS = 72 * 60 * 60 * 1000;
const PENDING_JOBS_KEY = 'gladiaPendingJobs';

interface GladiaPendingJob {
  id: string;
  createdAt: number;
}

/** Read the full table and lazily clean up expired records (writes back only if anything changed). */
function readPendingJobs(): Record<string, GladiaPendingJob> {
  const raw = store.get(PENDING_JOBS_KEY) as
    | Record<string, GladiaPendingJob>
    | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const now = Date.now();
  const alive: Record<string, GladiaPendingJob> = {};
  let dropped = 0;
  for (const [key, rec] of Object.entries(raw)) {
    if (
      rec &&
      typeof rec.id === 'string' &&
      Number.isFinite(rec.createdAt) &&
      now - rec.createdAt < PENDING_JOB_TTL_MS
    ) {
      alive[key] = rec;
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) store.set(PENDING_JOBS_KEY, alive);
  return alive;
}

function savePendingJob(key: string, record: GladiaPendingJob): void {
  const all = readPendingJobs();
  all[key] = record;
  store.set(PENDING_JOBS_KEY, all);
}

function deletePendingJob(key: string): void {
  const all = readPendingJobs();
  if (key in all) {
    delete all[key];
    store.set(PENDING_JOBS_KEY, all);
  }
}

/** Resume fingerprint: compressed audio content hash + provider instance + model + language (temp file paths change on every rerun and cannot be used). */
function pendingJobKey(
  audio: Buffer,
  providerId: string,
  model: string,
  language: string,
): string {
  const hash = crypto.createHash('sha1').update(audio).digest('hex');
  return `${hash}:${providerId}:${model}:${language}`;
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

/** Single request: combine external abort + timeout into one controller; distinguish cancellation from timeout (retriable). */
async function fetchGladiaOnce(
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: BodyInit },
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
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (externalSignal?.aborted) throw new TaskCancelledError();
    if (timedOut) {
      const e = new Error(`Gladia ASR request timed out after ${timeoutMs}ms`);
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

/** Extract message / validation_errors from an error response body (Gladia error payload shape). */
function readGladiaError(bodyText: string): string {
  try {
    const j = JSON.parse(bodyText) as {
      message?: unknown;
      validation_errors?: unknown;
    };
    const parts: string[] = [];
    if (j?.message) parts.push(String(j.message));
    if (Array.isArray(j?.validation_errors) && j.validation_errors.length) {
      parts.push(j.validation_errors.map(String).join('; '));
    }
    if (parts.length) return parts.join(' — ');
  } catch {
    /* Non-JSON: fall back to truncated text */
  }
  return bodyText.slice(0, 300);
}

interface GladiaRequestContext {
  base: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  signal?: AbortSignal;
}

/**
 * Request wrapper with retries: exponential backoff retry on network error/timeout/408/429/5xx;
 * throw auth error on 401/403; throw fatally on other 4xx errors (carrying server message).
 */
async function requestWithRetry(
  ctx: GladiaRequestContext,
  label: string,
  makeInit: () => {
    url: string;
    method?: string;
    headers: Record<string, string>;
    body?: BodyInit;
  },
): Promise<{ status: number; bodyText: string }> {
  let attempt = 0;
  for (;;) {
    throwIfSignalCancelled(ctx.signal);
    try {
      const { url, method, headers, body } = makeInit();
      const res = await fetchGladiaOnce(
        url,
        { method: method ?? 'POST', headers, body },
        ctx.timeoutMs,
        ctx.signal,
      );
      const bodyText = await res.text().catch(() => '');
      if (res.ok) return { status: res.status, bodyText };
      const cls = classifyGladiaStatus(res.status);
      if (cls === 'retriable' && attempt < ctx.maxRetries) {
        attempt += 1;
        logMessage(
          `Gladia ASR ${label}: HTTP ${res.status}, retry ${attempt}/${ctx.maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), ctx.signal);
        continue;
      }
      if (cls === 'auth') {
        throw new Error(
          `Gladia ASR auth failed (HTTP ${res.status}): ${readGladiaError(bodyText)} — check the API key`,
        );
      }
      throw new Error(
        `Gladia ASR ${label} failed: HTTP ${res.status} ${readGladiaError(bodyText)}`,
      );
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      if (ctx.signal?.aborted) throw new TaskCancelledError();
      const retriable = (error as { retriable?: boolean })?.retriable === true;
      if (retriable && attempt < ctx.maxRetries) {
        attempt += 1;
        logMessage(
          `Gladia ASR ${label}: request error, retry ${attempt}/${ctx.maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), ctx.signal);
        continue;
      }
      throw error;
    }
  }
}

/** Upload audio (multipart) -> temporary server audio_url (valid for creating a job within its TTL). */
async function uploadAudio(
  ctx: GladiaRequestContext,
  audio: Buffer,
  audioPath: string,
): Promise<string> {
  const { bodyText } = await requestWithRetry(ctx, 'upload', () => {
    const form = new FormData();
    form.append(
      'audio',
      new Blob([audio as unknown as ArrayBuffer]),
      path.basename(audioPath) || 'audio.wav',
    );
    return {
      url: `${ctx.base}${GLADIA_UPLOAD_PATH}`,
      headers: { 'x-gladia-key': ctx.apiKey },
      body: form,
    };
  });
  let audioUrl = '';
  try {
    audioUrl = String(
      (JSON.parse(bodyText) as { audio_url?: unknown })?.audio_url ?? '',
    ).trim();
  } catch {
    /* Fall through to the guard below to throw */
  }
  if (!audioUrl) {
    throw new Error('Gladia ASR upload succeeded but no audio_url returned');
  }
  return audioUrl;
}

/** Create transcription job -> job id. */
async function initJob(
  ctx: GladiaRequestContext,
  audioUrl: string,
  model: string,
  language?: string,
): Promise<string> {
  const { bodyText } = await requestWithRetry(ctx, 'init', () => ({
    url: `${ctx.base}${GLADIA_PRERECORDED_PATH}`,
    headers: {
      'x-gladia-key': ctx.apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildGladiaInitBody({ audioUrl, model, language })),
  }));
  let id = '';
  try {
    id = String((JSON.parse(bodyText) as { id?: unknown })?.id ?? '').trim();
  } catch {
    /* Fall through to the guard below to throw */
  }
  if (!id) {
    throw new Error('Gladia ASR init succeeded but no job id returned');
  }
  return id;
}

type GladiaPollOutcome =
  | { kind: 'done'; result: AsrTranscribeResult }
  | { kind: 'job-gone' };

/** Get the next polling wait duration based on the stepped schedule. */
function pollIntervalMs(queryIndex: number): number {
  let remaining = queryIndex;
  for (const { intervalMs, times } of POLL_INTERVALS_MS) {
    if (remaining < times) return intervalMs;
    remaining -= times;
  }
  return POLL_INTERVALS_MS[POLL_INTERVALS_MS.length - 1].intervalMs;
}

/**
 * Poll the job until done/error/gone/timeout.
 * Single poll failures do not abort the job (fails after POLL_MAX_CONSECUTIVE_FAILURES consecutive failures);
 * 401/403 throws immediately (preserving the resume record so fixing the key and rerunning can resume); 404 returns job-gone for the caller to handle semantically;
 * status=error is a deterministic job completion (marks jobFinal so the caller clears the persisted record).
 */
async function pollJob(
  ctx: GladiaRequestContext,
  jobId: string,
): Promise<GladiaPollOutcome> {
  const startedAt = Date.now();
  let consecutiveFailures = 0;

  for (let query = 0; ; query += 1) {
    throwIfSignalCancelled(ctx.signal);
    if (Date.now() - startedAt > POLL_MAX_WAIT_MS) break;

    try {
      const res = await fetchGladiaOnce(
        `${ctx.base}${GLADIA_PRERECORDED_PATH}/${jobId}`,
        { method: 'GET', headers: { 'x-gladia-key': ctx.apiKey } },
        ctx.timeoutMs,
        ctx.signal,
      );
      const bodyText = await res.text().catch(() => '');
      if (isGladiaJobGone(res.status)) return { kind: 'job-gone' };
      if (!res.ok) {
        const cls = classifyGladiaStatus(res.status);
        if (cls === 'auth') {
          throw new Error(
            `Gladia ASR auth failed (HTTP ${res.status}): ${readGladiaError(bodyText)} — check the API key`,
          );
        }
        if (cls === 'fatal') {
          const fatalErr = new Error(
            `Gladia ASR poll failed: HTTP ${res.status} ${readGladiaError(bodyText)}`,
          );
          (fatalErr as { jobFinal?: boolean }).jobFinal = true;
          throw fatalErr;
        }
        consecutiveFailures += 1;
        logMessage(
          `Gladia ASR poll: HTTP ${res.status}, consecutive failures ${consecutiveFailures}/${POLL_MAX_CONSECUTIVE_FAILURES}`,
          'warning',
        );
        if (consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES) {
          throw new Error(
            `Gladia ASR poll failed ${POLL_MAX_CONSECUTIVE_FAILURES} times in a row (last: HTTP ${res.status})`,
          );
        }
      } else {
        consecutiveFailures = 0;
        let data: Record<string, unknown> | undefined;
        try {
          data = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          data = undefined;
        }
        const status = String(data?.status ?? '').toLowerCase();
        if (status === 'done') {
          return { kind: 'done', result: assembleResult(data) };
        }
        if (status === 'error') {
          // Deterministic job completion (transcription failed): mark jobFinal so the caller clears the persisted record.
          const code = data?.error_code;
          const failErr = new Error(
            `Gladia ASR job failed (error_code ${code ?? 'unknown'})`,
          );
          (failErr as { jobFinal?: boolean }).jobFinal = true;
          throw failErr;
        }
        // queued / processing: continue polling.
      }
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      if (ctx.signal?.aborted) throw new TaskCancelledError();
      if ((error as { retriable?: boolean })?.retriable === true) {
        consecutiveFailures += 1;
        logMessage(
          `Gladia ASR poll: request error, consecutive failures ${consecutiveFailures}/${POLL_MAX_CONSECUTIVE_FAILURES}`,
          'warning',
        );
        if (consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES) throw error;
      } else {
        throw error;
      }
    }

    await sleep(pollIntervalMs(query), ctx.signal);
  }

  // Time budget exceeded: the job is likely still processing on the server; keep the persisted record for resuming on rerun.
  throw new Error(
    'Gladia ASR: job still processing after polling budget exhausted; rerun the task later to resume polling this job (no re-upload, no extra billing)',
  );
}

/** Assemble transcription result; done + empty text (e.g., no speech) succeeds as an empty result. */
function assembleResult(data: unknown): AsrTranscribeResult {
  const { text, words, segments, language, duration } =
    extractGladiaResult(data);
  if (!text.trim()) {
    logMessage(
      'Gladia ASR: empty transcription (silent audio?), returning empty result',
      'warning',
    );
    return { text: '', segments: [], words: [], hasWordTimestamps: false };
  }
  return {
    text,
    segments,
    words,
    language,
    duration,
    hasWordTimestamps: words.length > 0,
  };
}

/**
 * Gladia v2 pre-recorded transcription (async job model, `x-gladia-key` header auth, unsigned).
 *
 * Flow: multipart upload -> JSON job init (audio_url + model [+ language_config]) ->
 * stepped polling GET /v2/pre-recorded/{id} until done/error ->
 * utterances[].words word-level timestamps (punctuation inline) fed into the built-in segmentation pipeline.
 * `input.model` is solaria-1 (all-language default) / solaria-3 (European-language verbatim specialization);
 * language 'auto'/empty -> server auto-detection; explicit languages first pass the supported-list guard (unsupported errors out immediately to avoid wasted billing).
 * Cross-session resume (aligned with xfyun design D10): once init succeeds, persist the job id keyed by
 * "audio content hash + instance + model + language" so rerunning the same task after an app restart skips upload and resumes polling;
 * clear the record when the job finishes, keep it if polling exceeds the wait limit, and clear and fall back to a fresh upload if the job expires (404).
 */
export async function transcribeWithGladia(
  provider: AsrProvider,
  input: AsrTranscribeInput,
): Promise<AsrTranscribeResult> {
  const apiKey = String(provider?.apiKey ?? '').trim();
  if (!apiKey) {
    throw new Error('Gladia ASR: API key is required');
  }
  if (!fs.existsSync(input.audioPath)) {
    throw new Error(`Gladia ASR: audio file not found: ${input.audioPath}`);
  }

  const model = normalizeGladiaModel(input.model);
  const lang = resolveGladiaLanguage(input.language);
  if (lang.kind === 'unsupported') {
    throw new Error(
      `Gladia ASR: source language "${input.language}" is not supported by Gladia transcription. Set the task source language to auto to let the server detect it`,
    );
  }
  const language = lang.kind === 'ok' ? lang.code : undefined;

  const ctx: GladiaRequestContext = {
    base: normalizeGladiaBaseURL(provider.apiUrl),
    apiKey,
    timeoutMs:
      toPositiveNumber(provider.requestTimeoutSec, DEFAULT_TIMEOUT_SEC) * 1000,
    maxRetries: Math.max(
      0,
      Math.floor(toPositiveNumber(provider.maxRetries, DEFAULT_MAX_RETRIES)),
    ),
    signal: input.signal,
  };

  const audio = fs.readFileSync(input.audioPath);
  const jobKey = pendingJobKey(
    audio,
    String(provider.id ?? ''),
    model,
    language ?? 'auto',
  );
  let resumed: GladiaPendingJob | undefined = readPendingJobs()[jobKey];

  for (;;) {
    throwIfSignalCancelled(input.signal);
    let jobId: string;

    if (resumed) {
      jobId = resumed.id;
      logMessage(
        `Gladia ASR: resuming existing job ${jobId} (created ${Math.round((Date.now() - resumed.createdAt) / 60000)}min ago)`,
        'info',
      );
    } else {
      const audioUrl = await uploadAudio(ctx, audio, input.audioPath);
      jobId = await initJob(ctx, audioUrl, model, language);
      savePendingJob(jobKey, { id: jobId, createdAt: Date.now() });
      logMessage(
        `Gladia ASR: job ${jobId} created (model ${model}, lang ${language ?? 'auto'})`,
        'info',
      );
    }

    try {
      const outcome = await pollJob(ctx, jobId);
      if (outcome.kind === 'job-gone') {
        if (resumed) {
          // Persisted job has expired/been deleted: clear record and fall back to a fresh upload.
          logMessage(
            `Gladia ASR: resumed job ${jobId} no longer exists, falling back to a fresh upload`,
            'warning',
          );
          deletePendingJob(jobKey);
          resumed = undefined;
          continue;
        }
        deletePendingJob(jobKey);
        throw new Error(
          `Gladia ASR: job ${jobId} not found right after creation`,
        );
      }
      deletePendingJob(jobKey);
      return outcome.result;
    } catch (error) {
      // Only clear the record on deterministic job completion (status=error or fatal poll failure);
      // keep it on cancellation / poll budget exhausted / consecutive network failures / auth failure -- the job is still running on the server,
      // so rerunning resumes polling (without duplicate billing), while expiration is handled by job-gone fallback and the 72h TTL.
      if ((error as { jobFinal?: boolean })?.jobFinal === true) {
        deletePendingJob(jobKey);
      }
      throw error;
    }
  }
}
