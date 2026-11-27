/**
 * Electron adapter layer for crash diagnostics: starts crashReporter (local-only, never uploads) and installs listeners.
 *
 * Imported by automation/bootstrap.ts after userData is resolved and before acquiring the single-instance lock,
 * so it may only depend on electron and pure-logic modules--never (directly or indirectly) import electron-store,
 * otherwise store would be constructed with the old path before userData is overridden. App logging is injected via setLogSink.
 *
 * Why crashReporter must be enabled (verified via PoC on windows-latest):
 * Without it, child process crash exit codes are rewritten by Crashpad to 0xFFFF7003, losing the real exception code
 * and producing no dumps; when enabled, exit codes reflect the true NTSTATUS (e.g. 0xC000001D) and .dmp files are generated.
 *
 * On Linux, once crashReporter starts we also shrink this process's system core dump (see coreDump.ts): the crash
 * state is already captured by Crashpad, whereas a piped core_pattern causes a crashing main process to stall for
 * tens of seconds waiting for the core dump to finish, freezing the window.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, crashReporter } from 'electron';
import type { BreakerEnv } from './breaker';
import {
  describeCoreDumpShrink,
  shrinkOwnCoreDump,
  type CoreDumpShrink,
} from './coreDump';
import { snapshotCrashContext } from './crashContext';
import { pruneDumpFiles } from './crashDumps';
import {
  appendCrashEvent,
  createPathRedactor,
  pruneCrashEvents,
} from './crashEvents';
import {
  createCrashMonitor,
  type CrashLogSink,
  type CrashMonitor,
  type UtilityExitReport,
} from './crashMonitor';
import { applyNativeCrashEnv } from './nativeEnv';
import { beginRun } from './runLifecycle';

/** Fallback toggle: VIDEO_DUBBING_DISABLE_CRASH_REPORTER=true skips starting crashReporter (listeners & event recording remain active) */
const DISABLE_ENV = 'VIDEO_DUBBING_DISABLE_CRASH_REPORTER';

let reporterStarted = false;
let monitor: CrashMonitor | null = null;
let listenersInstalled = false;
/** Native-code env vars applied during this startup, recorded alongside diagnostic logs */
let nativeEnvApplied: string[] = [];
/** Result of shrinking this process's system core dump; null if crashReporter did not start (not applied) */
let coreDumpShrink: CoreDumpShrink | null = null;

/** Crashpad database directory (contains .dmp files). */
export function getCrashDumpsDir(): string {
  return path.join(app.getPath('userData'), 'crash-dumps');
}

/** Crash events file. Stored under logs/, but filename does not match "date.jsonl", so 7-day cleanup won't delete it. */
export function getCrashEventsFile(): string {
  return path.join(app.getPath('userData'), 'logs', 'crash-events.jsonl');
}

/** Environment info for the crash breaker: CPU model, OS & app version, and addon file size & mtime. */
function createBreakerEnv(): BreakerEnv {
  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model?.trim() || undefined,
    osRelease: os.release(),
    appVersion: app.getVersion(),
    statFile: (file) => {
      try {
        const stat = fs.statSync(file);
        return { size: stat.size, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    },
  };
}

/** Run state file: records whether the previous run exited cleanly and which native calls were in flight at crash time. */
export function getRunStateFile(): string {
  return path.join(app.getPath('userData'), 'crash-state.json');
}

export function isCrashReporterStarted(): boolean {
  return reporterStarted;
}

export function getCoreDumpShrink(): CoreDumpShrink | null {
  return coreDumpShrink;
}

function getMonitor(): CrashMonitor {
  if (monitor) return monitor;
  const redact = createPathRedactor([
    os.homedir(),
    app.getPath('home'),
    app.getPath('userData'),
  ]);
  monitor = createCrashMonitor({
    platform: process.platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    append: (event) => {
      appendCrashEvent(getCrashEventsFile(), event);
    },
    snapshotContext: snapshotCrashContext,
    redact,
  });
  return monitor;
}

function installListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  const m = getMonitor();
  app.on('child-process-gone', (_event, details) => {
    m.onChildProcessGone(details);
  });
  app.on('render-process-gone', (_event, _webContents, details) => {
    m.onRenderProcessGone(details);
  });
  // Observe only without altering default behavior: Electron still handles uncaught exceptions as usual.
  // Intentionally do not attach an unhandledRejection listener--that would alter main process default handling for unhandled rejections.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    m.onUncaughtException(error, origin);
  });
}

/**
 * Start crash diagnostics. Must be called after app.setPath('userData') and before any utilityProcess is created.
 * Any failure is logged and never thrown: diagnostics must not prevent the app from starting.
 */
export function startCrashReporting(): void {
  try {
    installListeners();
  } catch (error) {
    console.error('[crash] failed to install listeners:', error);
  }
  // Must run before any addon loads or utilityProcess is created: child processes inherit main process env
  nativeEnvApplied = applyNativeCrashEnv(process.env, process.platform);
  if (reporterStarted) return;
  if (process.env[DISABLE_ENV] === 'true') return;
  try {
    const dir = getCrashDumpsDir();
    fs.mkdirSync(dir, { recursive: true });
    // setPath must be called before crashReporter.start
    app.setPath('crashDumps', dir);
    crashReporter.start({ uploadToServer: false });
    reporterStarted = true;
  } catch (error) {
    console.error('[crash] crashReporter failed to start:', error);
  }
  // Crash state is now captured by crashReporter dumps, so the system core no longer needs memory contents.
  // Placed after crashReporter starts: if startup fails, do not give up the only remaining crash record.
  // Child processes inherit this setting, so this also runs before any utilityProcess is created.
  if (reporterStarted) coreDumpShrink = shrinkOwnCoreDump();
}

/**
 * Called after app is ready: connects crash events to the app log and prunes expired events and dumps.
 * Cleanup runs here rather than at earliest startup to avoid slowing down first paint; fails silently.
 */
export function initCrashDiagnostics(sink?: CrashLogSink): void {
  if (sink) getMonitor().setLogSink(sink);
  // Assess how the previous run ended before pruning: pruning might delete dumps and events needed for diagnosis
  beginRun({
    stateFile: getRunStateFile(),
    dumpsDir: getCrashDumpsDir(),
    eventsFile: getCrashEventsFile(),
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    log: sink,
    breakerEnv: createBreakerEnv,
  });
  try {
    pruneCrashEvents(getCrashEventsFile());
    pruneDumpFiles(getCrashDumpsDir());
  } catch (error) {
    console.error('[crash] failed to prune diagnostics:', error);
  }
  if (nativeEnvApplied.length > 0) {
    sink?.(`Native crash env applied: ${nativeEnvApplied.join(', ')}`, 'info');
  }
  const coreLine = coreDumpShrink && describeCoreDumpShrink(coreDumpShrink);
  if (coreLine) sink?.(coreLine.message, coreLine.level);
  sink?.(
    reporterStarted
      ? 'Crash diagnostics ready: crashReporter started (local only, no upload)'
      : `Crash diagnostics ready: crashReporter NOT started${process.env[DISABLE_ENV] === 'true' ? ` (disabled by ${DISABLE_ENV})` : ''}`,
    'info',
  );
}

/** App is confirmed shutting down: stop recording normal shutdown "killed" events afterwards. */
export function markCrashMonitorShuttingDown(): void {
  monitor?.markShuttingDown();
}

/** utilityProcess host exited abnormally: record an event with stderr tail (persisted only; host logs its own message). */
export function recordUtilityExit(report: UtilityExitReport): void {
  getMonitor().onUtilityExit(report);
}

/** Host is about to intentionally terminate a utilityProcess: once registered, the subsequent "killed" event is ignored. */
export function expectUtilityKill(name: string): void {
  getMonitor().expectKill(name);
}
