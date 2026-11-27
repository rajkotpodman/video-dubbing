/**
 * Client-side rate limiter (main-process in-memory, keyed by providerId).
 *
 * Free translation sources do not have official quotas; the real constraint is
 * IP-based soft rate limiting (429). This provides:
 * - Minimum interval (minIntervalMs): guarantees at least the specified ms between adjacent requests
 * - Sliding window (windowMs + maxInWindow): allows at most maxInWindow requests within the window
 *
 * Uses a per-key async mutex chain to serialize requests and prevent concurrent tasks from bypassing the limit.
 */

import {
  throwIfSignalCancelled,
  waitForTaskDelay,
} from '../../helpers/taskContext';

export interface RateLimitConfig {
  /** Minimum interval between adjacent requests (ms); <= 0 means no limit */
  minIntervalMs?: number;
  /** Sliding window length (ms); takes effect only when > 0 alongside maxInWindow */
  windowMs?: number;
  /** Maximum number of requests allowed within the sliding window */
  maxInWindow?: number;
}

const lastCallAt: Record<string, number> = {};
const windowHits: Record<string, number[]> = {};
/** Per-key mutex chain ensuring acquire calls for the same key execute sequentially */
const locks: Record<string, Promise<void>> = {};

/**
 * Acquires a dispatch slot, awaiting until the time when a request may be sent.
 * Callers should await this function right before issuing the actual network request.
 */
export async function acquire(
  key: string,
  cfg: RateLimitConfig = {},
  signal?: AbortSignal,
): Promise<void> {
  throwIfSignalCancelled(signal);
  const prev = locks[key] ?? Promise.resolve();
  let release!: () => void;
  locks[key] = new Promise<void>((resolve) => {
    release = resolve;
  });

  // Wait for the previous queued request with the same key
  await prev;

  try {
    throwIfSignalCancelled(signal);
    const { minIntervalMs = 0, windowMs = 0, maxInWindow = 0 } = cfg;

    // 1) Minimum interval
    if (minIntervalMs > 0) {
      const wait = (lastCallAt[key] ?? 0) + minIntervalMs - Date.now();
      if (wait > 0) await waitForTaskDelay(wait, signal);
    }

    // 2) Sliding window
    if (windowMs > 0 && maxInWindow > 0) {
      let hits = windowHits[key] ?? [];
      hits = hits.filter((t) => t > Date.now() - windowMs);
      while (hits.length >= maxInWindow) {
        const waitFor = hits[0] + windowMs - Date.now();
        if (waitFor > 0) await waitForTaskDelay(waitFor, signal);
        hits = hits.filter((t) => t > Date.now() - windowMs);
      }
      hits.push(Date.now());
      windowHits[key] = hits;
    }

    lastCallAt[key] = Date.now();
  } finally {
    release();
  }
}

/** Wraps fn execution inside the rate limiter */
export async function withRateLimit<T>(
  key: string,
  cfg: RateLimitConfig,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  await acquire(key, cfg, signal);
  return fn();
}

/**
 * Resolves rate-limit parameters from provider configuration:
 * - requestInterval (seconds) -> minIntervalMs
 * - windowMaxRequests (requests per 60s) -> sliding window
 */
export function resolveRateLimitConfig(proof: any): RateLimitConfig {
  const minIntervalMs = Math.round(
    (Number(proof?.requestInterval) || 0) * 1000,
  );
  const maxInWindow = Number(proof?.windowMaxRequests) || 0;
  return {
    minIntervalMs,
    windowMs: maxInWindow > 0 ? 60_000 : 0,
    maxInWindow,
  };
}
