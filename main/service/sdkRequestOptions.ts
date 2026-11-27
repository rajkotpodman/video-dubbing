import type { TranslationRequestOptions } from '../translate/types';

/**
 * Converts caller request options into single-request options for the OpenAI SDK (shared by OpenAI / Azure OpenAI).
 *
 * By default, the SDK waits up to 10 minutes per attempt and retries twice on timeout: a single stuck
 * request can block the caller for 30 minutes (#507). Callers can tighten this with timeoutMs / maxRetries;
 * when unset or meaningless, keep the SDK defaults so existing call paths preserve their behavior.
 */
export function toSdkRequestOptions(options?: TranslationRequestOptions): {
  signal: AbortSignal | undefined;
  timeout?: number;
  maxRetries?: number;
} {
  const timeout = options?.timeoutMs;
  const maxRetries = options?.maxRetries;
  return {
    signal: options?.signal,
    ...(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? { timeout }
      : {}),
    ...(typeof maxRetries === 'number' &&
    Number.isInteger(maxRetries) &&
    maxRetries >= 0
      ? { maxRetries }
      : {}),
  };
}
