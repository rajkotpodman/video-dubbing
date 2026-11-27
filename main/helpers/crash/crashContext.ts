/**
 * Records "what the app is doing right now" (engine, backend, model, phase).
 *
 * Crash events and in-flight marks attach this context: knowing only that "some utilityProcess crashed" isn't enough;
 * we also need to know which engine, model, and backend were running at the time.
 *
 * Pure in-memory, no electron dependency. Concurrent tasks each hold an entry removed upon completion, so snapshots are arrays rather than a single object.
 */

export interface CrashContextEntry {
  /** e.g., whisper-builtin, whisper-reference, sherpa-tts, sherpa-funasr, speaker-diarization */
  engine: string;
  /** e.g., vulkan, cpu, metal, coreml, cuda 12.4.0, custom */
  backend?: string;
  /** Model name only, never a path (paths may contain usernames) */
  model?: string;
  /** e.g., transcribe, voice-clone-reference, synthesize */
  phase?: string;
  startedAt: number;
}

export type CrashContextInput = Omit<CrashContextEntry, 'startedAt'>;

const MAX_ENTRIES = 32;

const active = new Map<number, CrashContextEntry>();
let sequence = 0;

/** Strip directory components and keep only the file name (compatible with both Windows and POSIX separators). */
function toLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const last = value.split(/[\\/]/).pop();
  return last || undefined;
}

/**
 * Register a context entry and return a function to remove it (idempotent if called multiple times).
 * Drops the oldest entry when exceeding the cap to prevent unbounded growth if a caller forgets to remove it.
 */
export function beginCrashContext(
  input: CrashContextInput,
  now: number = Date.now(),
): () => void {
  const id = ++sequence;
  active.set(id, {
    engine: input.engine,
    ...(input.backend ? { backend: input.backend } : {}),
    ...(input.model ? { model: toLabel(input.model) } : {}),
    ...(input.phase ? { phase: input.phase } : {}),
    startedAt: now,
  });
  while (active.size > MAX_ENTRIES) {
    const oldest = active.keys().next().value;
    if (oldest === undefined) break;
    active.delete(oldest);
  }
  return () => {
    active.delete(id);
  };
}

/** Register context for the duration of execution; always removes it on resolve, reject, or synchronous throw. */
export async function withCrashContext<T>(
  input: CrashContextInput,
  run: () => Promise<T> | T,
): Promise<T> {
  const end = beginCrashContext(input);
  try {
    return await run();
  } finally {
    end();
  }
}

/** All currently active contexts (ordered ascending by start time). */
export function snapshotCrashContext(): CrashContextEntry[] {
  return [...active.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/** For testing only. */
export function resetCrashContextForTest(): void {
  active.clear();
  sequence = 0;
}
