import path from 'path';
import { logMessage } from '../storeManager';
import { getExtraResourcesPath } from '../utils';
import { getSherpaLibDir, isSherpaLibInstalled } from './sherpaLibPaths';
import { spawnAppUtilityHost } from '../crash/appUtilityHost';
import { beginCrashContext } from '../crash/crashContext';
import {
  buildSherpaWorkerEnv,
  describeHostExit,
  type UtilityHost,
} from '../crash/utilityHost';

/**
 * TTS model load request: absolute file paths are assembled by the catalog / caller.
 * Isomorphic with TtsModelRequest in extraResources/sherpa/worker/tts-config.js
 * (config building happens only on the worker side via tts-config.js; main process does not duplicate this logic).
 */
export interface TtsModelRequest {
  modelType: 'kokoro' | 'vits' | 'zipvoice';
  /** kokoro / vits ONNX model. */
  model?: string;
  tokens: string;
  voices?: string;
  lexicon?: string;
  dataDir?: string;
  dictDir?: string;
  ruleFsts?: string;
  /** zipvoice three artifacts. */
  encoder?: string;
  decoder?: string;
  vocoder?: string;
  numThreads?: number;
  provider?: string;
}

/** Zero-shot cloning synthesis params (zipvoice): reference audio path is read and cached on the worker side. */
export interface TtsGenerationConfig {
  refWavPath: string;
  refText: string;
  referenceLanguage?: string;
  /** Generation quality/speed tradeoff (default 4). */
  numSteps?: number;
}

export interface TtsSynthesisResult {
  sampleRate: number;
  numSamples: number;
  durationMs: number;
}

function workerPath(): string {
  return path.join(
    getExtraResourcesPath(),
    'sherpa',
    'worker',
    'tts-worker.js',
  );
}

/** Pool cap (one model stays resident per process; zipvoice measured ~1.5GB peak per process). */
export const TTS_POOL_MAX = 3;

interface TtsWorkerHandle {
  proc: UtilityHost;
  /** In-flight request count (dispatch picks the least busy worker). */
  busy: number;
  alive: boolean;
}

/**
 * Main-process local TTS runtime: independent worker **process pool** (Electron utilityProcess,
 * cap 3, default 1, scales on demand). Separate process from the ASR worker; each worker dlopens
 * the native library and caches OfflineTts instances by params. A native crash only kills the
 * affected child process—its in-flight requests reject and it is removed from the pool, leaving
 * other workers and the main process unaffected (in the worker_threads era, SIGTRAP crashed
 * the entire app, 2026-07-09 device incident). Call shrinkTo(1) after a batch finishes to
 * reclaim idle processes and avoid keeping multiple model copies resident in memory.
 * Provides prewarm / synthesize / cancel / setPoolSize / shrinkTo / dispose.
 */
class SherpaTtsRuntime {
  private pool: TtsWorkerHandle[] = [];
  private poolSize = 1;
  private seq = 0;
  private pending = new Map<
    string,
    {
      resolve: (r: TtsSynthesisResult) => void;
      reject: (e: Error) => void;
      handle: TtsWorkerHandle;
    }
  >();

  /** Target pool size (1..TTS_POOL_MAX); expands on demand, shrinks via shrinkTo. */
  setPoolSize(n: number): void {
    const size = Math.max(1, Math.min(TTS_POOL_MAX, Math.floor(n) || 1));
    this.poolSize = size;
  }

  /** Shrink pool to n: only reclaims idle workers (in-flight ones are reclaimed on next shrink after finishing). */
  shrinkTo(n: number): void {
    const target = Math.max(1, Math.min(TTS_POOL_MAX, Math.floor(n) || 1));
    this.poolSize = target;
    let toRemove = this.pool.length - target;
    if (toRemove <= 0) return;
    let removed = 0;
    this.pool = this.pool.filter((h) => {
      if (toRemove <= 0 || h.busy > 0) return true;
      h.alive = false;
      try {
        h.proc.postMessage({ type: 'dispose' });
        h.proc.kill();
      } catch {
        /* ignore */
      }
      toRemove -= 1;
      removed += 1;
      return false;
    });
    if (removed > 0) {
      logMessage(`tts pool shrunk by ${removed} (target ${target})`, 'info');
    }
  }

  private spawnWorker(): TtsWorkerHandle {
    if (!isSherpaLibInstalled()) {
      throw new Error('sherpa native lib not installed');
    }
    // fork / stderr logging / exit classification / Linux core limit are handled by shared base (crash/utilityHost.ts)
    const proc = spawnAppUtilityHost({
      workerFile: workerPath(),
      serviceName: 'video-dubbing-tts-worker',
      logLabel: 'tts worker',
      env: buildSherpaWorkerEnv(getSherpaLibDir()),
    });
    const handle: TtsWorkerHandle = { proc, busy: 0, alive: true };
    proc.onMessage((msg: any) => this.onMessage(handle, msg));
    proc.onExit((info) => {
      // shrinkTo/dispose sets alive=false before killing: a non-zero exit code here is a garbage
      // signal-termination value (such as 0x6B0E7680), which is an expected stop, not an error.
      const expected = !handle.alive;
      handle.alive = false;
      this.pool = this.pool.filter((h) => h !== handle);
      if (expected) {
        this.failOwn(
          handle,
          new Error('Local TTS engine was released (model switch/reclaim), please retry'),
        );
        return;
      }
      if (info.code !== 0) {
        this.failOwn(
          handle,
          new Error(
            `Local TTS engine exited abnormally (code ${info.code}), automatically reset, please retry`,
          ),
        );
        logMessage(
          `tts worker exited abnormally (${describeHostExit(info)})`,
          'error',
        );
      }
    });
    this.pool.push(handle);
    return handle;
  }

  /** Dispatch target: alive worker with fewest in-flight requests; spawns a new one if pool is below target size. */
  private pickWorker(): TtsWorkerHandle {
    if (this.pool.length < this.poolSize) return this.spawnWorker();
    if (this.pool.length === 0) return this.spawnWorker();
    let best = this.pool[0];
    for (const h of this.pool) {
      if (h.busy < best.busy) best = h;
    }
    return best;
  }

  private onMessage(handle: TtsWorkerHandle, msg: any): void {
    if (msg.type === 'ready') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    entry.handle.busy = Math.max(0, entry.handle.busy - 1);
    if (msg.type === 'done') {
      entry.resolve({
        sampleRate: msg.sampleRate,
        numSamples: msg.numSamples,
        durationMs: msg.durationMs,
      });
    } else if (msg.type === 'error') {
      const err = new Error(msg.message) as Error & { code?: string };
      if (msg.code) err.code = msg.code;
      entry.reject(err);
    }
  }

  /** Reject only in-flight requests belonging to a specific process (other pool members are unaffected). */
  private failOwn(handle: TtsWorkerHandle, e: Error): void {
    const own: string[] = [];
    this.pending.forEach((entry, id) => {
      if (entry.handle === handle) own.push(id);
    });
    for (const id of own) {
      const entry = this.pending.get(id);
      this.pending.delete(id);
      entry?.reject(e);
    }
  }

  /** Prewarm: load model only without synthesizing (prewarms a single member). Failures are non-fatal. */
  prewarm(model: TtsModelRequest): void {
    try {
      this.pickWorker().proc.postMessage({ type: 'load', model });
    } catch (e) {
      logMessage(`tts prewarm skipped: ${e}`, 'warning');
    }
  }

  /**
   * Single-segment synthesis: synthesizes `text` with `sid` (voice index; voice id mapping is in catalog layer)
   * and `speed` to a 16-bit PCM wav at `outWavPath`. Concurrency gate is controlled by the caller (pipeline),
   * dispatched to the least busy worker in the pool. Cloning synthesis (zipvoice) passes reference pair via generationConfig.
   */
  synthesize(req: {
    model: TtsModelRequest;
    text: string;
    language?: string;
    sid: number;
    speed?: number;
    outWavPath: string;
    generationConfig?: TtsGenerationConfig;
  }): { id: string; result: Promise<TtsSynthesisResult> } {
    const handle = this.pickWorker();
    const id = `s${++this.seq}`;
    handle.busy += 1;
    const result = new Promise<TtsSynthesisResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, handle });
    });
    // Crash context: remove when request finishes (succeeded, failed, or rejected);
    // attach to both branches of `then` to avoid creating an unhandled rejected promise
    const endContext = beginCrashContext({
      engine: 'sherpa-tts',
      model: req.model.modelType,
      phase: 'synthesize',
    });
    result.then(endContext, endContext);
    handle.proc.postMessage({ type: 'synthesize', id, ...req });
    return { id, result };
  }

  cancel(id: string): void {
    const entry = this.pending.get(id);
    if (entry?.handle.alive) {
      entry.handle.proc.postMessage({ type: 'cancel', id });
    }
  }

  dispose(): void {
    for (const h of this.pool) {
      h.alive = false;
      try {
        h.proc.postMessage({ type: 'dispose' });
        h.proc.kill();
      } catch {
        /* ignore */
      }
    }
    this.pool = [];
  }
}

let runtime: SherpaTtsRuntime | null = null;

export function getSherpaTtsRuntime(): SherpaTtsRuntime {
  if (!runtime) runtime = new SherpaTtsRuntime();
  return runtime;
}
