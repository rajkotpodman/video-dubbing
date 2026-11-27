import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import type { AsrProvider } from '../../../types/asrProvider';
import {
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../../helpers/taskContext';
import { logMessage } from '../../helpers/storeManager';
import type { AsrTranscribeInput, AsrTranscribeResult } from './types';
import { toPositiveNumber } from './openaiCompatUtils';
import {
  VOLC_FLASH_PATH,
  buildVolcHeaders,
  buildVolcRequestBody,
  classifyVolcStatus,
  extractVolcResult,
  normalizeVolcBaseURL,
} from './volcengineUtils';

const DEFAULT_TIMEOUT_SEC = 120;
const DEFAULT_MAX_RETRIES = 2;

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
async function postFlashOnce(
  url: string,
  headers: Record<string, string>,
  body: string,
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
      const e = new Error(`Volcengine request timed out after ${timeoutMs}ms`);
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

/**
 * Volcengine Doubao "LLM Audio File Recognition - Flash" transcription.
 *
 * Auth: new speech console API Key (single `X-Api-Key`).
 * Direct base64 upload (`audio.data`, no URL — audio never leaves local storage), synchronous single-request response;
 * enabling `show_utterances` natively returns sentence segments + word-level timestamps (ms) -> word-level feeds the built-in sentence segmentation pipeline,
 * with punctuation re-attached from the full text by engine-side `realignPunctuation`.
 * Success/failure is determined by response header `X-Api-Status-Code` (HTTP status may always be 200): silent audio succeeds with an empty result;
 * parameter/auth errors are not retried; overload/internal service errors/429/5xx/network/timeout use bounded exponential backoff retries.
 */
export async function transcribeWithVolcengine(
  provider: AsrProvider,
  input: AsrTranscribeInput,
): Promise<AsrTranscribeResult> {
  const apiKey = String(provider?.apiKey ?? '').trim();
  if (!apiKey) {
    throw new Error('Volcengine ASR: API Key is required');
  }
  if (!fs.existsSync(input.audioPath)) {
    throw new Error(`Volcengine ASR: audio file not found: ${input.audioPath}`);
  }

  const baseURL = normalizeVolcBaseURL(provider.apiUrl);
  const url = `${baseURL}${VOLC_FLASH_PATH}`;
  const timeoutMs =
    toPositiveNumber(provider.requestTimeoutSec, DEFAULT_TIMEOUT_SEC) * 1000;
  const maxRetries = Math.max(
    0,
    Math.floor(toPositiveNumber(provider.maxRetries, DEFAULT_MAX_RETRIES)),
  );

  let attempt = 0;
  for (;;) {
    throwIfSignalCancelled(input.signal);
    try {
      const base64 = fs.readFileSync(input.audioPath).toString('base64');
      const body = JSON.stringify(buildVolcRequestBody(base64, input.model));
      const res = await postFlashOnce(
        url,
        buildVolcHeaders(apiKey, uuidv4()),
        body,
        timeoutMs,
        input.signal,
      );
      const statusCode = res.headers.get('X-Api-Status-Code');
      const statusMessage = res.headers.get('X-Api-Message') ?? '';
      const cls = classifyVolcStatus(res.status, statusCode);

      if (cls === 'success') {
        const data = await res.json();
        const { text, words, segments } = extractVolcResult(data);
        return {
          text,
          segments,
          words,
          hasWordTimestamps: words.length > 0,
        };
      }
      if (cls === 'empty') {
        // Silent audio (20000003): treat as empty success, consistent with local engines (no speech -> empty subtitles).
        logMessage(
          `Volcengine ASR: silent audio (code ${statusCode}), returning empty result`,
          'warning',
        );
        return { text: '', segments: [], words: [], hasWordTimestamps: false };
      }
      if (cls === 'retriable' && attempt < maxRetries) {
        attempt += 1;
        logMessage(
          `Volcengine ASR: HTTP ${res.status} code ${statusCode ?? '(none)'}, retry ${attempt}/${maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), input.signal);
        continue;
      }
      const bodyText = await res.text().catch(() => '');
      const reason = statusMessage || bodyText.slice(0, 300);
      if (cls === 'auth') {
        throw new Error(
          `Volcengine ASR auth failed: HTTP ${res.status} ${reason}`.trim(),
        );
      }
      throw new Error(
        `Volcengine ASR failed: HTTP ${res.status} code ${statusCode ?? '(none)'} ${reason}`.trim(),
      );
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      if (input.signal?.aborted) throw new TaskCancelledError();
      const retriable = (error as { retriable?: boolean })?.retriable === true;
      if (retriable && attempt < maxRetries) {
        attempt += 1;
        logMessage(
          `Volcengine ASR: request error, retry ${attempt}/${maxRetries}`,
          'warning',
        );
        await sleep(500 * 2 ** (attempt - 1), input.signal);
        continue;
      }
      throw error;
    }
  }
}
