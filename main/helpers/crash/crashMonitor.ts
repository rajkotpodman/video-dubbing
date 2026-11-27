/**
 * Core crash monitoring logic (pure functions + injected dependencies, no electron import for easy unit testing).
 *
 * Normalizes Electron's child-process-gone / render-process-gone / uncaughtExceptionMonitor signals
 * into CrashEvent records: classifies, filters noise, persists synchronously, and forwards to logging.
 * Event listeners are registered in crashReporting.ts; this module only handles what to do upon receiving a signal.
 *
 * Constraint: the monitor itself must never throw--it runs when something else has already gone wrong.
 */
import {
  classifyExit,
  describeExit,
  type ExitClassification,
} from './exitClassifier';
import type { CrashContextEntry } from './crashContext';
import type { CrashEvent, CrashEventSource } from './crashEvents';

/**
 * Details from Electron's child-process-gone (subset of fields used, structurally compatible with Electron.Details).
 * Observed sample (macOS arm64, Electron 30.5.1, process.crash() inside utilityProcess.fork({ serviceName: 'smoke-crash' })):
 * { type: 'Utility', reason: 'crashed', exitCode: 11, serviceName: 'node.mojom.NodeService', name: 'smoke-crash' }
 */
export interface ChildGoneDetails {
  type?: string;
  reason?: string;
  exitCode?: number;
  serviceName?: string;
  name?: string;
}

/** Details from Electron's render-process-gone */
export interface RenderGoneDetails {
  reason?: string;
  exitCode?: number;
}

export type CrashLogLevel = 'info' | 'warning' | 'error';
export type CrashLogSink = (message: string, level: CrashLogLevel) => void;

export interface CrashMonitorOptions {
  platform: NodeJS.Platform;
  arch: string;
  appVersion: string;
  /** Synchronously persist one event (crash-events.jsonl) */
  append: (event: CrashEvent) => void;
  snapshotContext: () => CrashContextEntry[];
  /** Redact prefixes such as user home directory; no-op if omitted */
  redact?: (text: string) => string;
  now?: () => number;
}

/** An abnormal exit reported by the utilityProcess host (utilityHost.ts). */
export interface UtilityExitReport {
  name: string;
  exitCode?: number;
  classification: ExitClassification;
  stderrTail?: string;
}

export interface CrashMonitor {
  onChildProcessGone(details: ChildGoneDetails): CrashEvent | null;
  onRenderProcessGone(details: RenderGoneDetails): CrashEvent | null;
  onUncaughtException(error: unknown, origin?: string): CrashEvent | null;
  /**
   * Called when the host exits abnormally: records an event with the stderr tail. Persisted only, not logged
   * to the app log--the host already logs its own message and each stderr line.
   */
  onUtilityExit(report: UtilityExitReport): CrashEvent | null;
  /**
   * Register an intentional termination: a "killed" event for the same process name within the next 10s
   * is not treated as abnormal. Observed: Electron also emits child-process-gone (reason: killed) on utilityProcess.kill().
   */
  expectKill(name: string): void;
  /** App is confirmed shutting down: only record crashes afterwards, ignoring normal shutdown kills */
  markShuttingDown(): void;
  /** Attach app log sink; logs emitted before attachment are buffered and replayed in order */
  setLogSink(sink: CrashLogSink | null): void;
}

const MAX_PENDING_LOGS = 50;
const MAX_EVENTS_PER_SESSION = 200;
const UNCAUGHT_DEDUPE_MS = 10_000;
const MAX_UNCAUGHT_PER_SESSION = 50;
const MAX_MESSAGE_CHARS = 500;
const MAX_STACK_LINES = 8;
const MAX_STACK_CHARS = 1500;
const EXPECTED_KILL_WINDOW_MS = 10_000;
const STDERR_TAIL_LINES = 20;
const STDERR_TAIL_CHARS = 1500;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function stackTop(stack: string): string {
  return truncate(
    stack.split('\n').slice(0, MAX_STACK_LINES).join('\n'),
    MAX_STACK_CHARS,
  );
}

/** Take the last few lines of stderr: output written right before a crash is the most informative. */
function stderrTailLines(text: string): string {
  const lines = text.split('\n').filter((l) => l.trim());
  const tail = lines.slice(-STDERR_TAIL_LINES).join('\n');
  return tail.length > STDERR_TAIL_CHARS
    ? `…${tail.slice(-STDERR_TAIL_CHARS)}`
    : tail;
}

function describeContext(context: CrashContextEntry[] | undefined): string {
  if (!context || context.length === 0) return '';
  const parts = context.map((c) =>
    [c.engine, c.backend, c.model, c.phase].filter(Boolean).join('/'),
  );
  return ` active=[${parts.join(', ')}]`;
}

/** Single-line log text for an event (no braces, so the log redactor won't treat it as JSON). */
export function formatCrashEventForLog(event: CrashEvent): string {
  if (event.source === 'uncaught-exception') {
    const what = [event.errorName, event.message].filter(Boolean).join(': ');
    return `[crash] uncaught exception in main process (${event.detail ?? 'uncaughtException'}): ${what}${describeContext(event.context)}`;
  }
  // Observed (macOS, Electron 30.5.1): utilityProcess.fork({ serviceName: 'x' }) puts the name in
  // details.name, while details.serviceName is Chromium's own Mojo service name (node.mojom.NodeService).
  // So prefer name, and put Chromium's service name in parentheses when both are present.
  const label = event.name || event.serviceName;
  const mojo =
    event.name && event.serviceName && event.serviceName !== event.name
      ? ` (${event.serviceName})`
      : '';
  const who = [event.processType, label ? `${label}${mojo}` : '']
    .filter(Boolean)
    .join(' ');
  const cls = event.classification;
  const what = cls ? describeExit(cls) : 'unknown';
  const parts = [`[crash] ${event.source}`];
  if (who) parts.push(who);
  const head = `${parts.join(' ')}: ${what}`;
  const extra = [
    event.reason ? `reason=${event.reason}` : '',
    typeof event.exitCode === 'number' ? `exitCode=${event.exitCode}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `${head}${extra ? ` ${extra}` : ''}${describeContext(event.context)}`;
}

export function createCrashMonitor(options: CrashMonitorOptions): CrashMonitor {
  const now = options.now ?? Date.now;
  const redact = options.redact ?? ((text: string) => text);

  let shuttingDown = false;
  let sink: CrashLogSink | null = null;
  const pendingLogs: Array<{ message: string; level: CrashLogLevel }> = [];
  let recorded = 0;
  let uncaughtCount = 0;
  const uncaughtSeen = new Map<string, number>();

  function emitLog(message: string, level: CrashLogLevel): void {
    try {
      if (sink) {
        sink(message, level);
        return;
      }
      pendingLogs.push({ message, level });
      if (pendingLogs.length > MAX_PENDING_LOGS) pendingLogs.shift();
    } catch {
      // Logging failures must not interfere with crash recording
    }
  }

  /** When level is null, persist only without writing to the app log. */
  function commit(event: CrashEvent, level: CrashLogLevel | null): CrashEvent {
    recorded++;
    try {
      options.append(event);
    } catch (error) {
      console.error('[crash] append failed:', error);
    }
    if (level) emitLog(formatCrashEventForLog(event), level);
    return event;
  }

  // Intentional termination registry: name -> timestamps (each registration offsets one "killed" event)
  const expectedKills = new Map<string, number[]>();

  function consumeExpectedKill(name: string | undefined): boolean {
    if (!name) return false;
    const stamps = expectedKills.get(name);
    if (!stamps) return false;
    const t = now();
    const fresh = stamps.filter((s) => t - s < EXPECTED_KILL_WINDOW_MS);
    if (fresh.length === 0) {
      expectedKills.delete(name);
      return false;
    }
    fresh.shift();
    if (fresh.length === 0) expectedKills.delete(name);
    else expectedKills.set(name, fresh);
    return true;
  }

  function base(source: CrashEventSource): CrashEvent {
    let context: CrashContextEntry[] = [];
    try {
      context = options.snapshotContext();
    } catch {
      // Omit context if snapshot fails
    }
    return {
      ts: now(),
      source,
      ...(context.length > 0 ? { context } : {}),
      appVersion: options.appVersion,
      platform: options.platform,
      arch: options.arch,
    };
  }

  function shouldRecord(classification: ExitClassification): boolean {
    if (!classification.abnormal) return false;
    if (recorded >= MAX_EVENTS_PER_SESSION) return false;
    if (shuttingDown && !classification.isCrash) return false;
    return true;
  }

  return {
    onChildProcessGone(details) {
      try {
        const classification = classifyExit({
          platform: options.platform,
          exitCode: details.exitCode,
          reason: details.reason,
        });
        if (!shouldRecord(classification)) return null;
        // utilityProcess terminated by ourselves: Electron still emits child-process-gone (reason: killed);
        // only offset "killed", never suppress real crashes
        if (
          classification.kind === 'killed' &&
          consumeExpectedKill(details.name)
        ) {
          return null;
        }
        const event: CrashEvent = {
          ...base('child-process-gone'),
          ...(details.type ? { processType: details.type } : {}),
          ...(details.serviceName ? { serviceName: details.serviceName } : {}),
          ...(details.name ? { name: details.name } : {}),
          ...(details.reason ? { reason: details.reason } : {}),
          ...(typeof details.exitCode === 'number'
            ? { exitCode: details.exitCode }
            : {}),
          classification,
        };
        return commit(event, classification.isCrash ? 'error' : 'warning');
      } catch (error) {
        console.error('[crash] child-process-gone handler failed:', error);
        return null;
      }
    },

    onRenderProcessGone(details) {
      try {
        const classification = classifyExit({
          platform: options.platform,
          exitCode: details.exitCode,
          reason: details.reason,
        });
        if (!shouldRecord(classification)) return null;
        const event: CrashEvent = {
          ...base('render-process-gone'),
          processType: 'Renderer',
          ...(details.reason ? { reason: details.reason } : {}),
          ...(typeof details.exitCode === 'number'
            ? { exitCode: details.exitCode }
            : {}),
          classification,
        };
        return commit(event, classification.isCrash ? 'error' : 'warning');
      } catch (error) {
        console.error('[crash] render-process-gone handler failed:', error);
        return null;
      }
    },

    onUncaughtException(error, origin) {
      try {
        if (recorded >= MAX_EVENTS_PER_SESSION) return null;
        if (uncaughtCount >= MAX_UNCAUGHT_PER_SESSION) return null;
        const err = error instanceof Error ? error : undefined;
        const rawMessage = err ? err.message : String(error);
        const message = redact(truncate(rawMessage, MAX_MESSAGE_CHARS));
        const stack = err?.stack ? redact(stackTop(err.stack)) : undefined;
        const errorName = err?.name || 'NonErrorThrown';

        // When the same exception is thrown repeatedly in a loop, record only the first occurrence to avoid flooding logs
        const signature = `${errorName}|${message}|${stack?.split('\n')[1] ?? ''}`;
        const t = now();
        const last = uncaughtSeen.get(signature);
        if (last !== undefined && t - last < UNCAUGHT_DEDUPE_MS) return null;
        uncaughtSeen.set(signature, t);
        if (uncaughtSeen.size > 100) {
          const oldest = uncaughtSeen.keys().next().value;
          if (oldest !== undefined) uncaughtSeen.delete(oldest);
        }
        uncaughtCount++;

        const event: CrashEvent = {
          ...base('uncaught-exception'),
          errorName,
          message,
          ...(stack ? { stack } : {}),
          ...(origin ? { detail: origin } : {}),
        };
        return commit(event, 'error');
      } catch (handlerError) {
        console.error(
          '[crash] uncaught-exception handler failed:',
          handlerError,
        );
        return null;
      }
    },

    onUtilityExit(report) {
      try {
        if (!shouldRecord(report.classification)) return null;
        const tail = report.stderrTail
          ? stderrTailLines(report.stderrTail)
          : '';
        const event: CrashEvent = {
          ...base('utility-exit'),
          processType: 'Utility',
          name: report.name,
          ...(typeof report.exitCode === 'number'
            ? { exitCode: report.exitCode }
            : {}),
          classification: report.classification,
          ...(tail ? { detail: redact(tail) } : {}),
        };
        return commit(event, null);
      } catch (error) {
        console.error('[crash] utility-exit handler failed:', error);
        return null;
      }
    },

    expectKill(name) {
      const stamps = expectedKills.get(name) ?? [];
      stamps.push(now());
      // Prevent unbounded growth if a registration never receives a matching event
      expectedKills.set(name, stamps.slice(-20));
    },

    markShuttingDown() {
      shuttingDown = true;
    },

    setLogSink(next) {
      sink = next;
      if (!sink) return;
      for (const { message, level } of pendingLogs.splice(0)) {
        try {
          sink(message, level);
        } catch {
          // Same as above: logging failures must not block remaining entries
        }
      }
    },
  };
}
