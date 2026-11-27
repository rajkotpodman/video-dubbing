import { TaskCancelledError } from '../taskContext';

/**
 * Cloud ASR provider-level global gate: concurrency semaphore + request start-interval rate gate, shared per provider instance.
 *
 * Background: once task-level concurrency is enabled, actual request concurrency for the same provider = concurrent tasks * per-task chunk concurrency,
 * which can easily exceed the provider's QPS / concurrent-channel quota (429 rate limits or even bans). This gate elevates the provider settings'
 * "concurrent requests / request interval" from "per-task" semantics to "cross-task global" semantics:
 *   - Total in-flight requests for the same provider <= concurrency (for order-based providers like iFlytek, one
 *     transcriber call = one in-flight order, occupying a slot until polling completes -- conservative and compliant with concurrent-channel quotas);
 *   - Start timestamps of any two requests are spaced by >= requestInterval (queued globally across tasks).
 *
 * Waiting can be cancelled via AbortSignal (throws TaskCancelledError); reserved rate windows are not reclaimed,
 * so after cancellation other waiters wait at most one extra interval (trading for implementation simplicity while never becoming more aggressive).
 */
class CloudProviderGate {
  private limit = 1;
  private intervalMs = 0;
  private active = 0;
  private nextAllowedAt = 0;
  private waiters: Array<{
    grant: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  /** Sync the latest provider settings before each transcription (the user may edit configuration mid-run). */
  setLimits(concurrency: number, intervalMs: number): void {
    this.limit = Math.max(1, Math.floor(concurrency) || 1);
    this.intervalMs = Math.max(0, intervalMs || 0);
    this.drain();
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    await this.acquireSlot(signal);
    try {
      await this.waitRateWindow(signal);
    } catch (error) {
      this.releaseSlot();
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
  }

  private acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new TaskCancelledError());
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = {
        grant: () => {
          this.active += 1;
          resolve();
        },
        reject,
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new TaskCancelledError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      next.grant();
    }
  }

  /** Approximate rate gate: keep global request "start times" spaced by >= intervalMs. */
  private async waitRateWindow(signal?: AbortSignal): Promise<void> {
    if (this.intervalMs <= 0) return;
    const now = Date.now();
    const wait = Math.max(0, this.nextAllowedAt - now);
    this.nextAllowedAt = Math.max(now, this.nextAllowedAt) + this.intervalMs;
    if (wait <= 0) return;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new TaskCancelledError());
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, wait);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new TaskCancelledError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

const gates = new Map<string, CloudProviderGate>();

export function getCloudProviderGate(providerId: string): CloudProviderGate {
  let gate = gates.get(providerId);
  if (!gate) {
    gate = new CloudProviderGate();
    gates.set(providerId, gate);
  }
  return gate;
}
