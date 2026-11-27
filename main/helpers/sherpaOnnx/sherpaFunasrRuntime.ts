import type { ActivityObserver } from '../../../types/taskActivity';
import path from 'path';
import { app } from 'electron';
import { logMessage, store } from '../storeManager';
import { getExtraResourcesPath } from '../utils';
import { getSherpaLibDir, isSherpaLibInstalled } from './sherpaLibPaths';
import { ensureNativeSafeModelPath } from './nativeSafePath';
import {
  NATIVE_STDERR_DRAIN_MS,
  NativeStderrWatch,
  collectNativePaths,
  describeNullVad,
  withNonAsciiPathHint,
  type FailureLanguage,
} from './nativeFailure';
import { spawnAppUtilityHost } from '../crash/appUtilityHost';
import { beginCrashContext } from '../crash/crashContext';
import {
  buildSherpaWorkerEnv,
  describeHostExit,
  type UtilityHost,
} from '../crash/utilityHost';
import type { FunasrAddonParams } from '../engines/funasrParams';
import type { QwenAddonParams } from '../engines/qwenParams';
import type { FireRedAddonParams } from '../engines/fireRedParams';
import type { ParakeetAddonParams } from '../engines/parakeetParams';

export interface SherpaModelRequest {
  vadModel: string;
  modelType:
    | 'sense_voice'
    | 'paraformer'
    | 'qwen3_asr'
    | 'fire_red_asr'
    | 'nemo_transducer'
    | 'nemo_ctc';
  /** sense_voice / paraformer / nemo_ctc: single model file + tokens.txt. */
  asrModel?: string;
  tokens?: string;
  /** qwen3_asr: 4-part bundle (tokenizer is a directory). */
  qwen?: {
    convFrontend: string;
    encoder: string;
    decoder: string;
    tokenizer: string;
  };
  /** fire_red_asr: encoder + decoder pair (tokens uses the tokens field). */
  fireRed?: {
    encoder: string;
    decoder: string;
  };
  /** nemo_transducer: encoder + decoder + joiner trio (tokens uses the tokens field). */
  transducer?: {
    encoder: string;
    decoder: string;
    joiner: string;
  };
  /** Parameters for each sherpa ASR engine; all share provider, thread, and VAD fields. */
  params:
    | FunasrAddonParams
    | QwenAddonParams
    | FireRedAddonParams
    | ParakeetAddonParams;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
}

interface TranscriptionResult {
  segments: Segment[];
  vadSegments?: Array<{ start: number; end: number }>;
}

/** VAD boundary detection params only (same-named subset of FunasrAddonParams VAD fields used by transcribe). */
export interface VadParams {
  vad_threshold: number;
  vad_min_speech_duration_ms: number;
  vad_min_silence_duration_ms: number;
  vad_max_speech_duration_s: number;
}

function workerPath(): string {
  return path.join(
    getExtraResourcesPath(),
    'sherpa',
    'worker',
    'sherpa-worker.js',
  );
}

/**
 * Path handling for bundled small models (silero VAD / gtcrn denoiser) before passing to native library:
 * On Windows, when a path contains non-ASCII characters (e.g., default install dir when username is non-ASCII),
 * the native library cannot open it and VAD silently gets `vad is nullptr`.
 * Swap in a copy in a pure-ASCII directory (see nativeSafePath.ts).
 */
function nativeSafeModelPath(modelPath: string): string {
  let userDataDir: string | undefined;
  try {
    userDataDir = app.getPath('userData');
  } catch {
    userDataDir = undefined;
  }
  return ensureNativeSafeModelPath(modelPath, {
    userDataDir,
    log: logMessage,
  });
}

function failureLanguage(): FailureLanguage {
  try {
    return store.get('settings')?.language === 'zh' ? 'zh' : 'en';
  } catch {
    return 'en';
  }
}

interface PendingRequest {
  resolve: (s: TranscriptionResult) => void;
  reject: (e: Error) => void;
  onProgress?: (p: number) => void;
  onActivity?: ActivityObserver;
  /** Model paths passed to the native library (for VAD, the staged actual path): used to decide whether to show a non-ASCII path hint on failure. */
  nativePaths: string[];
  /**
   * VAD-dependent request: the worker hosting it when issued, its stderr watcher,
   * and the cumulative count of `vad is nullptr` lines at that moment. If the request finishes
   * with zero results and this count increased, VAD creation failed and spun silently (see nativeFailure.ts).
   * The watcher is tied to the worker, so rebuilding the worker won't cross-contaminate other requests.
   */
  vad?: { host: UtilityHost; watch: NativeStderrWatch; mark: number };
}

/**
 * Main-process sherpa funasr runtime: keeps a resident worker **process** (Electron utilityProcess;
 * worker dlopens the native library and caches the recognizer), providing prewarm / transcribe / cancel /
 * dispose. Model loading and decoding run in a separate process without blocking the main/UI thread—fixing
 * Windows getting stuck at 0% on the first transcribe; native crashes only kill the child process
 * (in-flight requests reject and the worker is automatically recreated next time) instead of crashing the whole app.
 */
class SherpaFunasrRuntime {
  private worker: UtilityHost | null = null;
  private seq = 0;
  private pending = new Map<string, PendingRequest>();
  /** Stderr watcher for the current worker (one per worker, recreated with the worker). */
  private stderrWatch = new NativeStderrWatch();

  private ensureWorker(): UtilityHost {
    if (this.worker) return this.worker;
    if (!isSherpaLibInstalled()) {
      throw new Error('sherpa native lib not installed');
    }
    // fork / stderr logging / exit classification / Linux core limit are handled by shared base (crash/utilityHost.ts)
    const watch = new NativeStderrWatch();
    const w = spawnAppUtilityHost({
      workerFile: workerPath(),
      serviceName: 'video-dubbing-asr-worker',
      logLabel: 'asr worker',
      env: buildSherpaWorkerEnv(getSherpaLibDir()),
      // Native failure reasons are only written to stderr (VAD doesn't even throw); rely on it to turn silent failures into explicit errors
      onStderrLine: (line) => watch.push(line),
    });
    this.stderrWatch = watch;
    w.onMessage((msg: any) => this.onMessage(msg));
    w.onExit((info) => {
      // dispose() sets this.worker=null before killing: a non-zero exit code here is a garbage
      // signal-termination value, which is an expected stop (released before model delete/import), not an error.
      const expected = this.worker !== w;
      if (expected) {
        this.failAll(
          new Error(
            'Local transcription engine was released (model switch), please retry',
          ),
        );
        return;
      }
      if (info.code !== 0) {
        this.failAll(
          new Error(
            `Local transcription engine exited abnormally (code ${info.code}), automatically reset, please retry`,
          ),
        );
        logMessage(
          `asr worker exited abnormally (${describeHostExit(info)})`,
          'error',
        );
      }
      this.worker = null;
    });
    this.worker = w;
    return w;
  }

  private onMessage(msg: any): void {
    if (msg.type === 'ready') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    if (msg.type === 'activity') {
      entry.onActivity?.(msg.detail);
    } else if (msg.type === 'progress') {
      entry.onProgress?.(msg.percent);
    } else if (msg.type === 'done') {
      this.pending.delete(msg.id);
      const result = { segments: msg.segments, vadSegments: msg.vadSegments };
      if (entry.vad && !result.segments?.length) {
        this.settleEmptyResult(entry, entry.vad, result);
      } else {
        entry.resolve(result);
      }
    } else if (msg.type === 'error') {
      this.pending.delete(msg.id);
      const err = new Error(
        withNonAsciiPathHint(msg.message, entry.nativePaths, {
          language: failureLanguage(),
        }),
      ) as Error & { code?: string };
      if (msg.code) err.code = msg.code;
      entry.reject(err);
    }
  }

  /**
   * Zero results may mean there is genuinely no speech, or VAD creation failed and spun silently
   * (constructor does not throw, then prints `vad is nullptr` on every use). The latter must become
   * an error with a reason, otherwise the user only sees "no subtitles / no samples".
   * Ordering between stderr and the result message is not guaranteed, so drain stderr first before checking.
   */
  private settleEmptyResult(
    entry: PendingRequest,
    vad: NonNullable<PendingRequest['vad']>,
    result: TranscriptionResult,
  ): void {
    setTimeout(() => {
      const nullAccesses = vad.watch.nullVadCount - vad.mark;
      if (nullAccesses <= 0) {
        entry.resolve(result);
        return;
      }
      const reasons = vad.watch.nullVadReasons;
      logMessage(
        `sherpa VAD is unusable (${nullAccesses} accesses to a null VAD): ${reasons.join(' | ') || 'no reason captured on stderr'}`,
        'error',
      );
      entry.reject(
        new Error(
          describeNullVad({
            reasons,
            paths: entry.nativePaths,
            language: failureLanguage(),
          }),
        ),
      );
      // The cached VAD in the worker is a null handle; reusing it will keep failing silently:
      // dispose it so the next request rebuilds. Only dispose the worker that produced this result,
      // avoiding killing a new worker already recreated during the wait.
      if (this.worker === vad.host) this.dispose();
    }, NATIVE_STDERR_DRAIN_MS);
  }

  /** Record baseline for a VAD-dependent request: its host worker, stderr watcher, and current null-VAD count. */
  private watchVad(host: UtilityHost): NonNullable<PendingRequest['vad']> {
    return {
      host,
      watch: this.stderrWatch,
      mark: this.stderrWatch.nullVadCount,
    };
  }

  private failAll(e: Error): void {
    this.pending.forEach((entry) => entry.reject(e));
    this.pending.clear();
  }

  /** Prewarm: load model only without transcribing. Failures are non-fatal. */
  prewarm(model: SherpaModelRequest): void {
    try {
      this.ensureWorker().postMessage({
        type: 'load',
        ...model,
        vadModel: nativeSafeModelPath(model.vadModel),
      });
    } catch (e) {
      logMessage(`sherpa prewarm skipped: ${e}`, 'warning');
    }
  }

  transcribe(
    model: SherpaModelRequest,
    audioFile: string,
    onProgress?: (p: number) => void,
    onActivity?: ActivityObserver,
  ): { id: string; result: Promise<TranscriptionResult> } {
    const w = this.ensureWorker();
    // Prepare path before registering request: throwing here won't leave a forever-pending entry
    const vadModel = nativeSafeModelPath(model.vadModel);
    const id = `t${++this.seq}`;
    const nativePaths = collectNativePaths(
      model.asrModel,
      model.tokens,
      model.qwen,
      model.fireRed,
      model.transducer,
      vadModel,
    );
    const result = new Promise<TranscriptionResult>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        onProgress,
        onActivity,
        nativePaths,
        vad: this.watchVad(w),
      });
    });
    // Crash context: remove when request settles (attach to both branches of `then` to avoid an unhandled rejection)
    const endContext = beginCrashContext({
      engine: 'sherpa-asr',
      model: model.modelType,
      phase: 'transcribe',
    });
    result.then(endContext, endContext);
    w.postMessage({
      type: 'transcribe',
      id,
      audioFile,
      ...model,
      vadModel,
    });
    return { id, result };
  }

  /**
   * Run Silero VAD only to get speech segments [{start,end}] (seconds), without loading an ASR recognizer.
   * Used by built-in whisper.cpp 0-fork timeline alignment (speechBoundary); reuses the resident worker.
   */
  detectSpeech(
    audioFile: string,
    vadModel: string,
    params: VadParams,
  ): {
    id: string;
    result: Promise<{ segments: Array<{ start: number; end: number }> }>;
  } {
    const w = this.ensureWorker();
    const nativeVadModel = nativeSafeModelPath(vadModel);
    const id = `v${++this.seq}`;
    const result = new Promise<{
      segments: Array<{ start: number; end: number }>;
    }>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        nativePaths: [nativeVadModel],
        vad: this.watchVad(w),
      });
    });
    const endContext = beginCrashContext({
      engine: 'sherpa-asr',
      model: vadModel,
      phase: 'detect-speech',
    });
    result.then(endContext, endContext);
    w.postMessage({
      type: 'detectSpeech',
      id,
      audioFile,
      vadModel: nativeVadModel,
      params,
    });
    return { id, result };
  }

  /**
   * Speech denoising (bundled gtcrn model): read wav -> denoise -> write wav (outputs 16k).
   * Optional local denoising for reference audio cloning; reuses the resident worker (~500KB model cached in memory).
   */
  denoise(
    audioFile: string,
    denoiseModel: string,
    outFile: string,
  ): { id: string; result: Promise<void> } {
    const w = this.ensureWorker();
    const nativeDenoiseModel = nativeSafeModelPath(denoiseModel);
    const id = `d${++this.seq}`;
    const result = new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => resolve(),
        reject,
        nativePaths: [nativeDenoiseModel],
      });
    });
    const endContext = beginCrashContext({
      engine: 'sherpa-asr',
      model: denoiseModel,
      phase: 'denoise',
    });
    result.then(endContext, endContext);
    w.postMessage({
      type: 'denoise',
      id,
      audioFile,
      denoiseModel: nativeDenoiseModel,
      outFile,
    });
    return { id, result };
  }

  cancel(id: string): void {
    this.worker?.postMessage({ type: 'cancel', id });
  }

  dispose(): void {
    this.worker?.kill();
    this.worker = null;
  }
}

let runtime: SherpaFunasrRuntime | null = null;

export function getSherpaFunasrRuntime(): SherpaFunasrRuntime {
  if (!runtime) runtime = new SherpaFunasrRuntime();
  return runtime;
}

/**
 * Engine-agnostic sherpa ASR runtime entrypoint (D4): all local sherpa ASR engines share the same resident worker and cache.
 * The worker selects the concrete recognizer config branch based on `SherpaModelRequest.modelType`.
 */
export const getSherpaAsrRuntime = getSherpaFunasrRuntime;
