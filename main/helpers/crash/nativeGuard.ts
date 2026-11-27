/**
 * Native call guard: marks native code that can crash the entire main process
 * (whisper addon dlopen and transcription), and tells the loader whether a
 * candidate can currently be used.
 *
 * In-flight marks are written synchronously to the run state file: if the process
 * crashes, the kernel already holds the written data, so the next startup reads
 * the remaining mark and knows what caused the crash (see breaker.ts).
 *
 * Fallback switch: VIDEO_DUBBING_DISABLE_CRASH_BREAKER=true disables the breaker
 * (no marks written, no suppression, no reconciliation). It is also the fallback
 * switch for pre-filtering CUDA packages by GPU compute capability in addonLoader
 * (partitionByCudaCompat): both pre-load guards share this master switch and revert
 * to pre-change behavior when set. Do not use it merely to retry a suppressed
 * backend; use the manual reset in Settings -> GPU (reset-suppressed-backends -> resetSuppressions).
 * State and reconciliation happen in runLifecycle.beginRun; this module only holds the bound reference.
 */
import {
  adoptGpu,
  emptyBreaker,
  findSuppression,
  pruneBreaker,
  recordSuccess,
  type BreakerEnv,
  type BreakerTable,
  type Strike,
  type Suppression,
} from './breaker';
import type { CrashLogSink } from './crashMonitor';
import type { InFlightMark, RunStateStore } from './runState';

export const DISABLE_BREAKER_ENV = 'VIDEO_DUBBING_DISABLE_CRASH_BREAKER';

interface Binding {
  store: RunStateStore;
  env: () => BreakerEnv;
  log?: CrashLogSink;
  now: () => number;
}

let binding: Binding | null = null;
let sequence = 0;

/** Fallback switch for the breaker; addonLoader also uses it to disable CUDA compute-capability pre-filtering (see file header). */
export function isBreakerDisabledByEnv(): boolean {
  return process.env[DISABLE_BREAKER_ENV] === 'true';
}

/** Called by runLifecycle.beginRun: binds the guard to the current run's state file. */
export function bindNativeGuard(
  store: RunStateStore,
  env: () => BreakerEnv,
  log?: CrashLogSink,
  now: () => number = Date.now,
): void {
  binding = { store, env, log, now };
}

export function unbindNativeGuard(): void {
  binding = null;
  sequence = 0;
}

function active(): Binding | null {
  return binding && !isBreakerDisabledByEnv() ? binding : null;
}

export type NativeCallInfo = Omit<InFlightMark, 'callId' | 'startedAt'>;

/**
 * Records an in-flight mark before a native call starts, and returns a cleanup
 * function to call when it finishes (repeated calls take effect only once).
 * No-op when unbound (second instance, unit tests) or disabled.
 */
export function beginNativeCall(info: NativeCallInfo): () => void {
  const bound = active();
  if (!bound) return () => {};
  const callId = `${process.pid}-${++sequence}`;
  bound.store.update((state) => {
    state.inFlight.push({ ...info, callId, startedAt: bound.now() });
  });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    bound.store.update((state) => {
      state.inFlight = state.inFlight.filter((mark) => mark.callId !== callId);
    });
  };
}

function save(bound: Binding, table: BreakerTable): void {
  bound.store.update((state) => {
    state.breaker = table;
  });
}

/**
 * Returns whether this candidate is currently suppressed.
 * Also prunes records whose fingerprint no longer holds and fills in the GPU
 * fingerprint unknown at startup (gpu is supplied by the caller during loading).
 */
export function lookupSuppression(
  key: string,
  gpu?: string,
): Suppression | null {
  const bound = active();
  if (!bound) return null;
  const env = { ...bound.env(), ...(gpu ? { gpu } : {}) };
  let table = bound.store.current().breaker;
  let changed = false;
  if (gpu) {
    const adopted = adoptGpu(table, gpu);
    if (adopted !== table) {
      table = adopted;
      changed = true;
    }
  }
  const pruned = pruneBreaker(table, env);
  if (pruned.dropped.length > 0) {
    table = pruned.table;
    changed = true;
    for (const dropped of pruned.dropped) {
      bound.log?.(
        `Crash breaker: ${dropped.kind} for ${dropped.key} cleared because the environment changed`,
        'info',
      );
    }
  }
  if (changed) save(bound, table);
  return findSuppression(table, key, env);
}

/** Native transcription succeeded once: clears the weak-evidence strike count for this candidate. */
export function recordNativeSuccess(key: string): void {
  const bound = active();
  if (!bound) return;
  const table = bound.store.current().breaker;
  const next = recordSuccess(table, key);
  if (next !== table) save(bound, next);
}

/** Manual reset: clears all suppressions and strike counts, returning the number of cleared entries. */
export function resetSuppressions(): number {
  if (!binding) return 0;
  const table = binding.store.current().breaker;
  const count = table.suppressions.length + table.strikes.length;
  if (count > 0) save(binding, emptyBreaker());
  return count;
}

export interface BreakerSnapshot {
  enabled: boolean;
  suppressions: Suppression[];
  strikes: Strike[];
}

/** Snapshot of the current breaker table (for the UI and diagnostics bundle). */
export function snapshotBreaker(): BreakerSnapshot {
  const enabled = !!active();
  if (!binding) return { enabled, suppressions: [], strikes: [] };
  const { suppressions, strikes } = binding.store.current().breaker;
  return { enabled, suppressions, strikes };
}
