import type { TranscriptionEngine } from '../../../types/engine';
import { TaskCancelledError } from '../taskContext';

/**
 * Transcription-stage mutex gate (core of the staged pipeline).
 *
 * Background: faster-whisper shares a single Python sidecar, and all local sherpa ASR engines share a single
 * worker (singleton recognizer/VAD; two interleaved transcriptions corrupt shared state), so the "transcription stage"
 * for these engines must be serialized. The previous implementation clamped effective task-queue concurrency in the
 * scheduler to 1, forcing queued files to wait idly during stages like audio extraction and translation that could run in parallel.
 *
 * Now: tasks still dispatch concurrently up to maxConcurrentTasks, and queue (FIFO) by "executor group" only upon
 * entering the transcription stage. Within the same group, only one transcription runs at a time, while extraction and
 * translation overlap naturally with another task's transcription. builtin/localCli/cloud have no shared executor and do not queue.
 *
 * Note: sidecar and sherpa worker are two independent executors, so faster-whisper and funasr-family tasks can run
 * in parallel with each other; hence two separate groups rather than one global lock.
 */
type ExecutorGroup = 'pySidecar' | 'sherpaWorker';

function executorGroupOf(engine: TranscriptionEngine): ExecutorGroup | null {
  if (engine === 'fasterWhisper') return 'pySidecar';
  if (
    engine === 'funasr' ||
    engine === 'qwen' ||
    engine === 'fireRedAsr' ||
    engine === 'parakeet'
  ) {
    return 'sherpaWorker';
  }
  return null;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Generic group mutex (FIFO, wait cancellable via AbortSignal); reused by the dubbing-stage gate, etc. */
export class GroupMutex {
  private locked = false;
  private waiters: Waiter[] = [];

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new TaskCancelledError());
    }
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(this.buildRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => resolve(this.buildRelease()),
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

  private buildRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener('abort', next.onAbort);
        }
        // Keep locked=true and hand off the lock directly to the next waiter
        next.resolve();
      } else {
        this.locked = false;
      }
    };
  }
}

const groupMutexes = new Map<ExecutorGroup, GroupMutex>();

function mutexOf(group: ExecutorGroup): GroupMutex {
  let mutex = groupMutexes.get(group);
  if (!mutex) {
    mutex = new GroupMutex();
    groupMutexes.set(group, mutex);
  }
  return mutex;
}

const NOOP_RELEASE = () => {};

/**
 * Acquire an execution slot before entering the transcription stage. Constrained engines queue by group
 * (waiting can be cancelled by AbortSignal, throwing TaskCancelledError); other engines proceed immediately.
 * Returns a release callback that must be invoked after transcription finishes.
 */
export function acquireTranscribeSlot(
  engine: TranscriptionEngine,
  signal?: AbortSignal,
): Promise<() => void> {
  const group = executorGroupOf(engine);
  if (!group) return Promise.resolve(NOOP_RELEASE);
  return mutexOf(group).acquire(signal);
}
