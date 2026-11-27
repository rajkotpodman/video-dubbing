/**
 * Shared utilityProcess host base: unifies fork, stderr capture, exit classification, and crash recording.
 *
 * The TTS, sherpa ASR, and speaker diarization hosts originally duplicated the same fork / stderr / exit boilerplate,
 * and none classified exits by exit code. This base only consolidates the boilerplate without changing each host's
 * message protocol, pool size, or lifecycle: hosts still decide which in-flight requests to reject on exit and what
 * messages to use.
 *
 * Three additional things this base handles:
 * 1. Records the stderr tail. onnxruntime / sherpa errors are often written milliseconds before a native crash and are
 *    the most critical diagnostic clue; on abnormal exit, the tail and classification are written to crash-events.jsonl
 *    (missing from the child-process-gone event).
 * 2. Marks and registers intentional termination (kill) first. In practice Electron still emits child-process-gone
 *    for intentional kills; without registration, every worker recycle would emit a "killed" event.
 * 3. Makes crashed child processes exit promptly on Linux. Default pipe-based core_pattern (systemd-coredump / apport)
 *    makes a crashed process wait until core dumping finishes before exiting, leaving the main process thinking the task
 *    is still running. Two-layer approach:
 *    - First synchronously write /proc/<pid>/coredump_filter = 0: no process-spawn delay, shrinking core to ~10+ KB.
 *      Measured ~130 ms exit after crash on GitHub ubuntu-24.04;
 *    - Then asynchronously run `prlimit --pid <pid> --core=1:`: RLIMIT_CORE=1 tells the kernel to skip handing the core
 *      to the pipe handler, measured ~65 ms exit. However, prlimit spawns an external process and under load can lose the
 *      race against a fast-crashing worker (in CI, when slowed by prior crashed processes still writing cores, a 60 s hang
 *      occurred where the limit did not take effect until ~150 ms after worker start—presumably losing to the crash), so it
 *      serves only as the second layer.
 *    Neither approach affects Crashpad dumps (which read process memory directly). If neither works, log once (unverified case).
 *    The main process also lowers its own coredump_filter at startup (see coreDump.ts), which child processes inherit;
 *    we still apply it independently here so workers exit quickly even if main-process hardening is disabled via
 *    VIDEO_DUBBING_KEEP_SYSTEM_CORE or fails to write.
 */
import path from 'path';
import { execFile } from 'child_process';
import type { UtilityProcess } from 'electron';
import { writeCoreDumpFilter } from './coreDump';
import {
  classifyExit,
  describeExit,
  type ExitClassification,
} from './exitClassifier';

export type HostLogLevel = 'info' | 'warning' | 'error';

const STDERR_TAIL_CHARS = 8 * 1024;
/** Emit an unterminated partial stderr line once it reaches this length to avoid unbounded growth. */
const MAX_PARTIAL_STDERR_LINE_CHARS = 16 * 1024;

/** Information passed to host callbacks when a child process exits. */
export interface HostExitInfo {
  code: number;
  /** Terminated intentionally by host.kill(); a non-zero exit code here is a signal-termination artifact, not a fault */
  killedByUs: boolean;
  classification: ExitClassification;
  stderrTail: string;
}

/** A host exit record written to crash-events.jsonl. */
export interface UtilityExitRecord {
  name: string;
  exitCode?: number;
  classification: ExitClassification;
  stderrTail?: string;
}

export interface HostDeps {
  fork: (
    file: string,
    args: string[],
    options: Electron.ForkOptions,
  ) => UtilityProcess;
  platform: NodeJS.Platform;
  /** Synchronously shrink system core content to minimum (coredump_filter = 0); returns error text, or null on success */
  shrinkCoreDump: (pid: number) => string | null;
  /** Set soft core limit for pid; returns error text, or null on success */
  limitCore: (pid: number) => Promise<string | null>;
}

export interface SpawnHostOptions {
  workerFile: string;
  /** Passed to utilityProcess as serviceName; appears in the child-process-gone name field */
  serviceName: string;
  /** Log prefix preserving each host's existing log phrasing, e.g. 'tts worker' */
  logLabel: string;
  env: NodeJS.ProcessEnv;
  log: (message: string, level: HostLogLevel) => void;
  /** Record abnormal exits into crash-events (including stderr tail); omitted to skip recording */
  recordExit?: (record: UtilityExitRecord) => void;
  /** Register before intentional termination so the subsequent "killed" event is not treated as an anomaly */
  expectKill?: (serviceName: string) => void;
  /**
   * Line-by-line callback for worker stderr (splits on newlines, joins across chunks, trims whitespace, ignores empty lines;
   * flushes the final unterminated line on exit). Native library failure reasons are written only to stderr, which hosts
   * rely on to turn "silent failures" into explicit errors. Errors thrown by the callback do not affect logging or exit
   * handling; existing whole-chunk logging remains unchanged.
   */
  onStderrLine?: (line: string) => void;
  deps?: Partial<HostDeps>;
}

/** Sherpa worker environment identical to the original three call sites: adds native library dir to PATH / LD_LIBRARY_PATH. */
export function buildSherpaWorkerEnv(
  libDir: string,
  base: NodeJS.ProcessEnv = process.env,
  delimiter: string = path.delimiter,
): NodeJS.ProcessEnv {
  return {
    ...base,
    SHERPA_ONNX_LIB_DIR: libDir,
    // Windows DLL / Linux SO dependency resolution (macOS uses @loader_path rewriting).
    PATH: `${libDir}${delimiter}${base.PATH ?? ''}`,
    LD_LIBRARY_PATH: `${libDir}${delimiter}${base.LD_LIBRARY_PATH ?? ''}`,
  };
}

function limitCoreWithPrlimit(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'prlimit',
      ['--pid', String(pid), '--core=1:'],
      { timeout: 3000 },
      (error) => {
        resolve(
          error
            ? String(error.message).split('\n')[0] || 'prlimit failed'
            : null,
        );
      },
    );
  });
}

function defaultDeps(): HostDeps {
  return {
    // Lazy-load electron: unit tests in pure Node environments do not need (and may not have) the Electron binary
    fork: (file, args, options) =>
      (require('electron') as typeof import('electron')).utilityProcess.fork(
        file,
        args,
        options,
      ),
    platform: process.platform,
    shrinkCoreDump: (pid) => writeCoreDumpFilter(pid),
    limitCore: limitCoreWithPrlimit,
  };
}

let coreLimitWarned = false;

/** For tests only: resets the "warn once" state. */
export function resetUtilityHostStateForTest(): void {
  coreLimitWarned = false;
}

export class UtilityHost {
  private readonly options: SpawnHostOptions;
  private readonly proc: UtilityProcess;
  private killedByUs = false;
  private stderrTail = '';
  /** Partial stderr fragment still waiting for a newline (used only when onStderrLine is set) */
  private stderrPartial = '';
  private exitListeners: Array<(info: HostExitInfo) => void> = [];

  constructor(options: SpawnHostOptions) {
    this.options = options;
    const deps: HostDeps = { ...defaultDeps(), ...options.deps };
    this.proc = deps.fork(options.workerFile, [], {
      serviceName: options.serviceName,
      stdio: 'pipe',
      env: options.env,
    });

    if (deps.platform === 'linux') {
      this.proc.on('spawn', () => {
        const pid = this.proc.pid;
        if (pid === undefined) return;
        // Run the synchronous step first so it catches fast-crashing workers; prlimit spawns an external process, so it is only the second layer
        let filterError: string | null;
        try {
          filterError = deps.shrinkCoreDump(pid);
        } catch (error) {
          filterError = error instanceof Error ? error.message : String(error);
        }
        void deps.limitCore(pid).then((limitError) => {
          // Do not warn if either layer succeeded
          if (!limitError || !filterError || coreLimitWarned) return;
          coreLimitWarned = true;
          options.log(
            `${options.logLabel}: could not lower RLIMIT_CORE (${limitError}) or coredump_filter (${filterError}); on systems that pipe core dumps a crashed worker may take a long time to exit`,
            'warning',
          );
        });
      });
    }

    // stderr right before a native crash is a key diagnostic clue (onnxruntime/sherpa errors go here).
    this.proc.stderr?.on('data', (data: Buffer) => {
      const text = String(data);
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_CHARS);
      const line = text.trim();
      if (line) options.log(`${options.logLabel} stderr: ${line}`, 'warning');
      this.feedStderrLines(text);
    });

    this.proc.on('exit', (code) => {
      // The final line may lack a trailing newline: flush it to the callback before notifying the host
      this.feedStderrLines('', true);
      const classification = classifyExit({
        platform: deps.platform,
        exitCode: code,
        killedByUs: this.killedByUs,
      });
      const info: HostExitInfo = {
        code,
        killedByUs: this.killedByUs,
        classification,
        stderrTail: this.stderrTail,
      };
      // Persist to disk before notifying the host: the host's callback rejects in-flight requests and the caller may exit the app immediately afterward
      if (classification.abnormal) {
        try {
          options.recordExit?.({
            name: options.serviceName,
            exitCode: code,
            classification,
            stderrTail: this.stderrTail,
          });
        } catch {
          // Recording failure must not affect the host's own exit handling
        }
      }
      for (const listener of this.exitListeners) listener(info);
    });
  }

  /** Feeds stderr text line-by-line to onStderrLine; when flush is true, also emits any partial fragment. */
  private feedStderrLines(text: string, flush = false): void {
    const onLine = this.options.onStderrLine;
    if (!onLine) return;
    const parts = (this.stderrPartial + text).split(/\r?\n/);
    this.stderrPartial = parts.pop() ?? '';
    if (flush || this.stderrPartial.length > MAX_PARTIAL_STDERR_LINE_CHARS) {
      parts.push(this.stderrPartial);
      this.stderrPartial = '';
    }
    for (const part of parts) {
      const line = part.trim();
      if (!line) continue;
      try {
        onLine(line);
      } catch {
        // Observer errors must not affect the host's logging or exit handling
      }
    }
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  onMessage(listener: (message: any) => void): void {
    this.proc.on('message', listener);
  }

  /** Invoked once when the child process exits (including crashes and intentional kills). */
  onExit(listener: (info: HostExitInfo) => void): void {
    this.exitListeners.push(listener);
  }

  postMessage(message: unknown): void {
    this.proc.postMessage(message);
  }

  /** Intentional termination: set the flag and register first, then kill. */
  kill(): void {
    this.killedByUs = true;
    try {
      this.options.expectKill?.(this.options.serviceName);
    } catch {
      // Registration failure only results in an extra "killed" event
    }
    try {
      this.proc.kill();
    } catch {
      // Process may have already exited
    }
  }
}

export function spawnUtilityHost(options: SpawnHostOptions): UtilityHost {
  return new UtilityHost(options);
}

/** Log phrasing for abnormal host exits: uses classified description instead of a raw exit code while keeping the original code. */
export function describeHostExit(info: HostExitInfo): string {
  return `${describeExit(info.classification)}, code ${info.code}`;
}
