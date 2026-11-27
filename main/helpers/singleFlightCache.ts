/**
 * Cached single-flight helper: on cache miss, concurrent calls share one computation instead of duplicating work.
 *
 * Why: GPU environment probing spawns external processes (PowerShell / nvidia-smi on Windows),
 * and several places call it almost simultaneously during app startup—main-process warmup (background.ts),
 * renderer IPC queries from the Layout acceleration badge / first-launch onboarding / engines & models page,
 * and addonLoader at task start...
 * Caching only the result without deduplicating in-flight probes would spawn the entire external process chain for each call.
 */
export interface SingleFlightCache<T> {
  /** Return cached value if present; join an in-flight probe if running; otherwise start a new probe. forceRefresh always re-probes. */
  get(forceRefresh?: boolean): Promise<T>;
  /** Discard cache and expire in-flight probes (their results will no longer be written to cache). */
  clear(): void;
}

export function createSingleFlightCache<T>(
  compute: () => Promise<T>,
): SingleFlightCache<T> {
  // Wrap in an object so falsy results (0, '') can also be cached
  let cached: { value: T } | null = null;
  let inflight: Promise<T> | null = null;
  // clear / forceRefresh invalidates earlier probes: callers still receive their result,
  // but it is not written to cache so a slow stale probe finishing later cannot overwrite newer data.
  let generation = 0;

  const start = (): Promise<T> => {
    const mine = ++generation;
    const tracked: Promise<T> = (async () => compute())()
      .then((value) => {
        if (mine === generation) cached = { value };
        return value;
      })
      .finally(() => {
        if (inflight === tracked) inflight = null;
      });
    inflight = tracked;
    return tracked;
  };

  return {
    get(forceRefresh = false) {
      if (!forceRefresh) {
        if (cached) return Promise.resolve(cached.value);
        if (inflight) return inflight;
      }
      return start();
    },
    clear() {
      cached = null;
      inflight = null;
      generation++;
    },
  };
}
