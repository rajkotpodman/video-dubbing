import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface } from 'readline';
import {
  EngineMessage,
  EngineResponse,
  PingResult,
  TranscribeHandlers,
  TranscribeResult,
  TranscribeSegment,
} from './protocol';
import { isProtocolSupported } from './protocolSupport';
import type { PyEngineId } from '../../../types/engine';

export interface EngineCommand {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Base prefix (set as PYTHONHOME to locate stdlib) */
  pythonHome?: string;
  /** Engine package site-packages (set as PYTHONPATH to mount the engine's dependencies) */
  pythonPath?: string;
}

export type EngineLogger = (
  message: string,
  level: 'info' | 'warning' | 'error',
) => void;

export class PythonEngineError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PythonEngineError';
    this.code = code;
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  onEvent?: (method: string, params: Record<string, unknown>) => void;
  timer?: NodeJS.Timeout;
}

interface RequestOptions {
  timeoutMs?: number;
  onEvent?: (method: string, params: Record<string, unknown>) => void;
}

// Cold-start ping timeout: on Windows, initial base interpreter loading + AV scanning can take a while.
// Heavy dependencies are deferred until the first transcribe (see py-engine list_engines/find_spec), so ping
// itself is fast; ample margin plus one retry eliminates occasional cold-start timeouts.
export const START_PING_TIMEOUT_MS = 60_000;
const SHUTDOWN_GRACE_MS = 3_000;

export function buildSanitizedEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides?: { pythonHome?: string; pythonPath?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    PYTHONNOUSERSITE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    // Have Python dump thread tracebacks to stderr when native extensions (ctranslate2 / onnxruntime, etc.) crash;
    // sidecar stderr goes into app logs so crash investigations have diagnostic context.
    PYTHONFAULTHANDLER: '1',
    // Unpacked site-packages (numpy/ctranslate2/onnxruntime) may each bundle a copy of Intel
    // OpenMP (libiomp5md). Allow duplicate loading to avoid "OMP: Error #15 ... already initialized"
    // abort/hang on Windows.
    KMP_DUPLICATE_LIB_OK: 'TRUE',
  };
  // Clear host environment pollution first (global conda/venv/PYTHONPATH would pollute the base interpreter)
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  delete env.PYTHONSTARTUP;
  delete env.VIRTUAL_ENV;
  delete env.CONDA_PREFIX;
  // Then inject controlled values per the three-layer model: base prefix + current engine package site-packages
  if (overrides?.pythonHome) env.PYTHONHOME = overrides.pythonHome;
  if (overrides?.pythonPath) env.PYTHONPATH = overrides.pythonPath;
  return env;
}

export class PythonRuntimeManager {
  private resolveCommand: (engineId: PyEngineId) => EngineCommand;
  private logger: EngineLogger;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingRequest>();
  private seq = 0;
  private startingPromise: Promise<PingResult> | null = null;
  private lastPingInfo: PingResult | null = null;
  private stopping = false;
  // Engine currently served by the sidecar; switching engines requires a restart (to swap PYTHONPATH / model env).
  private currentEngineId: PyEngineId | null = null;

  constructor(
    resolveCommand: (engineId: PyEngineId) => EngineCommand,
    logger?: EngineLogger,
  ) {
    this.resolveCommand = resolveCommand;
    this.logger = logger || (() => {});
  }

  get isRunning(): boolean {
    return this.proc !== null;
  }

  get engineInfo(): PingResult | null {
    return this.lastPingInfo;
  }

  get activeEngineId(): PyEngineId | null {
    return this.currentEngineId;
  }

  async ensureStarted(
    engineId: PyEngineId = 'faster-whisper',
  ): Promise<PingResult> {
    // Already running the target engine -> reuse cached ping directly.
    if (this.proc && this.lastPingInfo && this.currentEngineId === engineId) {
      return this.lastPingInfo;
    }
    // Running a different engine -> switch: stop old sidecar and restart with new PYTHONPATH (one cold start).
    if (this.proc && this.currentEngineId !== engineId) {
      this.logger(
        `Switching python engine ${this.currentEngineId} -> ${engineId}; restarting sidecar`,
        'info',
      );
      await this.stop();
    }
    if (!this.startingPromise) {
      const target = engineId;
      this.startingPromise = this.start(target).finally(() => {
        this.startingPromise = null;
      });
    }
    return this.startingPromise;
  }

  private async start(engineId: PyEngineId): Promise<PingResult> {
    this.currentEngineId = engineId;
    // Re-entrancy guard: if an old process remains (e.g. not cleaned up after a ping timeout), kill it first to avoid orphans and overwriting the reference.
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // already exited
      }
      this.proc = null;
    }

    const attempt = async (): Promise<PingResult> => {
      const cmd = this.resolveCommand(engineId);
      this.logger(
        `Starting python engine: ${cmd.command} ${cmd.args.join(' ')}`,
        'info',
      );
      this.logger(
        `python env: cwd=${cmd.cwd ?? ''} PYTHONHOME=${cmd.pythonHome ?? ''} PYTHONPATH=${cmd.pythonPath ?? ''}`,
        'info',
      );

      const proc = spawn(cmd.command, cmd.args, {
        cwd: cmd.cwd,
        env: {
          ...buildSanitizedEnv(process.env, {
            pythonHome: cmd.pythonHome,
            pythonPath: cmd.pythonPath,
          }),
          ...(cmd.env || {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;

      // stdin write failure (EPIPE when the engine has already exited) is an async 'error' event that a
      // try/catch around write() cannot catch; without a listener it becomes an uncaught exception in the
      // main process ("write EPIPE" dialog). Just log here: the engine is gone and 'exit' will reject
      // in-flight requests and clean up state.
      proc.stdin.on('error', (error) => {
        if (this.proc !== proc) return;
        this.logger(
          `Python engine stdin error: ${error.message}`,
          this.stopping ? 'info' : 'warning',
        );
      });
      proc.on('error', (error) => {
        this.handleExit(`spawn error: ${error.message}`);
      });
      proc.on('exit', (code, signal) => {
        this.handleExit(`exited with code=${code} signal=${signal}`);
      });

      createInterface({ input: proc.stdout }).on('line', (line) => {
        this.handleLine(line);
      });
      createInterface({ input: proc.stderr }).on('line', (line) => {
        this.logger(line, 'info');
      });

      try {
        const info = await this.request<PingResult>(
          'ping',
          {},
          {
            timeoutMs: START_PING_TIMEOUT_MS,
          },
        );

        // Protocol range check: if outside the app's supported range, stop and report an error
        // (prompting to upgrade Video Dubbing rather than crashing). Allow when old engines omit protocolVersion (backward compatible).
        if (
          typeof info.protocolVersion === 'number' &&
          !isProtocolSupported(info.protocolVersion)
        ) {
          if (this.proc === proc) {
            try {
              proc.kill();
            } catch {
              // already exited
            }
            this.proc = null;
            this.lastPingInfo = null;
          }
          throw new PythonEngineError(
            'protocol_unsupported',
            `engine protocolVersion=${info.protocolVersion} not supported by this Video Dubbing`,
          );
        }

        this.lastPingInfo = info;
        this.logger(
          `Python engine ready: version=${info.version} python=${info.python} engines=${JSON.stringify(info.engines)}`,
          'info',
        );
        return info;
      } catch (error) {
        // Critical: when ping fails (timeout/exit), kill the still-starting process
        // to avoid orphans, duplicate spawns, and Windows file locks.
        if (this.proc === proc) {
          try {
            proc.kill();
          } catch {
            // already exited
          }
          this.proc = null;
          this.lastPingInfo = null;
        }
        throw error;
      }
    };

    try {
      return await attempt();
    } catch (firstError) {
      // Retrying on protocol incompatibility is pointless; throw immediately.
      if (
        firstError instanceof PythonEngineError &&
        firstError.code === 'protocol_unsupported'
      ) {
        throw firstError;
      }
      this.logger(
        `Python engine start failed, retrying once: ${firstError}`,
        'warning',
      );
      return attempt();
    }
  }

  request<T>(
    method: string,
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<T> {
    const id = `${method}-${++this.seq}`;
    return this.requestWithId<T>(id, method, params, options);
  }

  private requestWithId<T>(
    id: string,
    method: string,
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<T> {
    if (!this.proc) {
      return Promise.reject(
        new PythonEngineError(
          'engine_not_running',
          'python engine is not running',
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
        onEvent: options?.onEvent,
      };
      if (options?.timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new PythonEngineError(
              'timeout',
              `${method} timed out after ${options.timeoutMs}ms`,
            ),
          );
        }, options.timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.write({ method, params });
  }

  transcribe(
    params: Record<string, unknown>,
    handlers?: TranscribeHandlers,
  ): { id: string; result: Promise<TranscribeResult> } {
    const id = `transcribe-${++this.seq}`;
    const result = this.requestWithId<TranscribeResult>(
      id,
      'transcribe',
      params,
      {
        onEvent: (method, eventParams) => {
          if (method === 'progress' && handlers?.onProgress) {
            handlers.onProgress(Number(eventParams.percent) || 0);
          } else if (method === 'segment' && handlers?.onSegment) {
            handlers.onSegment(eventParams as unknown as TranscribeSegment);
          } else if (method === 'review' && handlers?.onReview) {
            handlers.onReview(
              eventParams as unknown as Parameters<
                NonNullable<TranscribeHandlers['onReview']>
              >[0],
            );
          }
        },
      },
    );
    return { id, result };
  }

  cancel(id: string): void {
    this.notify('cancel', { id });
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.stopping = true;
    try {
      this.notify('shutdown', {});
      proc.stdin.end();
    } catch {
      // process may have already exited
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // already exited
        }
        resolve();
      }, SHUTDOWN_GRACE_MS);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.stopping = false;
  }

  private write(message: Record<string, unknown>): void {
    if (!this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify(message) + '\n');
    } catch (error) {
      this.logger(`Failed to write to python engine: ${error}`, 'error');
    }
  }

  private handleLine(line: string): void {
    let message: EngineMessage;
    try {
      message = JSON.parse(line);
    } catch {
      this.logger(
        `Invalid JSON from python engine: ${line.slice(0, 200)}`,
        'warning',
      );
      return;
    }

    const response = message as EngineResponse;
    if (response.id !== undefined) {
      const entry = this.pending.get(response.id);
      if (!entry) {
        this.logger(`Response for unknown request: ${response.id}`, 'warning');
        return;
      }
      this.pending.delete(response.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (response.error) {
        entry.reject(
          new PythonEngineError(response.error.code, response.error.message),
        );
      } else {
        entry.resolve(response.result);
      }
      return;
    }

    const notification = message as {
      method: string;
      params?: Record<string, unknown>;
    };
    const targetId = notification.params?.id;
    if (targetId) {
      const entry = this.pending.get(String(targetId));
      if (entry?.onEvent) {
        entry.onEvent(notification.method, notification.params || {});
        return;
      }
    }
    if (notification.method === 'log') {
      this.logger(`[py-engine] ${notification.params?.message}`, 'info');
    }
  }

  private handleExit(reason: string): void {
    if (!this.proc) return;
    this.proc = null;
    this.lastPingInfo = null;
    this.currentEngineId = null;

    const level = this.stopping ? 'info' : 'error';
    this.logger(`Python engine ${reason}`, level);

    const error = new PythonEngineError(
      'engine_exited',
      `python engine ${reason}`,
    );
    this.pending.forEach((entry) => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    });
    this.pending.clear();
  }
}
