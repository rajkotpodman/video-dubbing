/**
 * Run state file `{userData}/crash-state.json`: lets the next startup know how the previous run ended.
 *
 * Contents: start/end timestamps of the current run, whether it exited cleanly, and (for the M2 breaker)
 * in-flight marks for active native calls. Has no Electron dependency (paths are supplied by the caller);
 * all writes are synchronous small-file writes (temp file + rename), because once native code crashes the
 * process has no chance to run async cleanup—while data already written to the kernel is not lost.
 *
 * Reads are tolerant of corruption, missing fields, and version mismatches: returning null (equivalent to
 * "previous run state unknown"), and never preventing the app from starting because of this file.
 */
import fs from 'fs';
import path from 'path';
import { emptyBreaker, parseBreaker, type BreakerTable } from './breaker';

export const RUN_STATE_VERSION = 1;

/** An active native call. If it remains in the file after a process crash, it serves as evidence of where the crash occurred. */
export interface InFlightMark {
  callId: string;
  /** e.g., whisper-builtin, whisper-reference, dlopen (load phase) */
  engine: string;
  backend?: string;
  /** Model name only; do not store file paths */
  model?: string;
  phase?: string;
  /** Candidate addon path: used by the breaker to fingerprint the addon file (contains user dirs; excluded from diagnostics bundle) */
  candidatePath?: string;
  /** Stable candidate key (source:backend[:variant], see breaker.candidateKey): used by the breaker to attribute crashes to a specific backend */
  candidateKey?: string;
  startedAt: number;
}

export interface RunState {
  version: typeof RUN_STATE_VERSION;
  /** Whether the previous run completed the normal exit flow */
  cleanExit: boolean;
  startedAt: number;
  endedAt?: number;
  appVersion?: string;
  inFlight: InFlightMark[];
  /** Breaker table: unrelated to the current run and persisted across runs, so markStarted carries it forward unchanged */
  breaker: BreakerTable;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseMark(value: unknown): InFlightMark | null {
  if (!isRecord(value)) return null;
  if (typeof value.callId !== 'string' || typeof value.engine !== 'string') {
    return null;
  }
  if (typeof value.startedAt !== 'number') return null;
  const mark: InFlightMark = {
    callId: value.callId,
    engine: value.engine,
    startedAt: value.startedAt,
  };
  for (const key of [
    'backend',
    'model',
    'phase',
    'candidatePath',
    'candidateKey',
  ] as const) {
    const field = value[key];
    if (typeof field === 'string' && field) mark[key] = field;
  }
  return mark;
}

/** Parses and validates run state; returns null if invalid. */
export function parseRunState(text: string): RunState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.version !== RUN_STATE_VERSION) return null;
  if (typeof raw.cleanExit !== 'boolean') return null;
  if (typeof raw.startedAt !== 'number') return null;
  const inFlight = Array.isArray(raw.inFlight)
    ? raw.inFlight
        .map(parseMark)
        .filter((mark): mark is InFlightMark => mark !== null)
    : [];
  return {
    version: RUN_STATE_VERSION,
    cleanExit: raw.cleanExit,
    startedAt: raw.startedAt,
    ...(typeof raw.endedAt === 'number' ? { endedAt: raw.endedAt } : {}),
    ...(typeof raw.appVersion === 'string'
      ? { appVersion: raw.appVersion }
      : {}),
    inFlight,
    breaker: parseBreaker(raw.breaker),
  };
}

export function readRunState(file: string): RunState | null {
  try {
    return parseRunState(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Synchronous write: writes a temp file first, then renames. Never throws; returns true on success. */
export function writeRunStateSync(file: string, state: RunState): boolean {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(state), 'utf8');
    try {
      fs.renameSync(temp, file);
    } catch {
      // On Windows, renaming may fail if the target is briefly locked by antivirus software: fall back to direct overwrite
      fs.writeFileSync(file, JSON.stringify(state), 'utf8');
      fs.rmSync(temp, { force: true });
    }
    return true;
  } catch (error) {
    console.error('[crash] failed to write run state:', error);
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Failure to remove the temp file does not affect the main flow
    }
    return false;
  }
}

export interface RunStateStore {
  /** Previous state read at startup; null if missing or corrupted */
  readonly previous: RunState | null;
  /** In-memory state of the current run (returns a copy; use update() to modify) */
  current(): RunState;
  /**
   * Starts the current run: writes cleanExit=false and clears in-flight marks.
   * The breaker table persists across runs: pass the reconciled table, or omit to keep the previous one.
   */
  markStarted(appVersion?: string, breaker?: BreakerTable): void;
  /** Completes the normal exit flow: writes cleanExit=true (any remaining in-flight calls were simply interrupted by normal exit, so marks are cleared too) */
  markCleanExit(): void;
  /** Mutates the current state and immediately persists synchronously to disk */
  update(mutator: (state: RunState) => void): void;
}

export function createRunStateStore(
  file: string,
  now: () => number = Date.now,
): RunStateStore {
  const previous = readRunState(file);
  let state: RunState = {
    version: RUN_STATE_VERSION,
    cleanExit: false,
    startedAt: now(),
    inFlight: [],
    breaker: previous?.breaker ?? emptyBreaker(),
  };
  const persist = () => {
    writeRunStateSync(file, state);
  };
  return {
    previous,
    current: () => ({
      ...state,
      inFlight: [...state.inFlight],
      breaker: {
        suppressions: [...state.breaker.suppressions],
        strikes: [...state.breaker.strikes],
      },
    }),
    markStarted(appVersion, breaker) {
      state = {
        version: RUN_STATE_VERSION,
        cleanExit: false,
        startedAt: now(),
        ...(appVersion ? { appVersion } : {}),
        inFlight: [],
        breaker: breaker ?? previous?.breaker ?? emptyBreaker(),
      };
      persist();
    },
    markCleanExit() {
      state = { ...state, cleanExit: true, endedAt: now(), inFlight: [] };
      persist();
    },
    update(mutator) {
      mutator(state);
      persist();
    },
  };
}
