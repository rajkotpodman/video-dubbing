/**
 * Lifecycle of a single run: inspects how the previous run ended on startup, and records a clean exit on shutdown.
 *
 * Does not depend on Electron (paths and version are passed in by the caller). This module holds the
 * sole in-process run state and is called by crashReporting after app ready—once the single-instance
 * lock is acquired, a second instance never reaches here and cannot corrupt the primary instance's state file.
 */
import type {
  PreviousRunNotice,
  PreviousRunSuppressed,
} from '../../../types/diagnostics';
import {
  describeBreakerChange,
  emptyBreaker,
  reconcileBreaker,
  type BreakerEnv,
  type BreakerTable,
} from './breaker';
import { listDumpFiles } from './crashDumps';
import { appendCrashEvent, readCrashEvents } from './crashEvents';
import type { CrashLogSink } from './crashMonitor';
import { summarizeMinidumpFile } from './minidumpSummary';
import { assessPreviousRun, type PreviousRunAssessment } from './previousRun';
import {
  bindNativeGuard,
  isBreakerDisabledByEnv,
  unbindNativeGuard,
} from './nativeGuard';
import { createRunStateStore, type RunStateStore } from './runState';

export interface BeginRunOptions {
  stateFile: string;
  dumpsDir: string;
  eventsFile: string;
  appVersion: string;
  platform: string;
  arch: string;
  log?: CrashLogSink;
  now?: () => number;
  /** Environment info for the crash breaker; if omitted, the breaker is disabled */
  breakerEnv?: () => BreakerEnv;
}

let store: RunStateStore | null = null;
let pendingNotice: PreviousRunNotice | null = null;
let lastAssessment: PreviousRunAssessment | null = null;

/**
 * Reviews the previous run and starts the current run. Must be called before cleaning up dumps and events (cleanup deletes evidence).
 * Any failure is only logged: state tracking must never prevent the app from starting.
 */
export function beginRun(
  options: BeginRunOptions,
): PreviousRunAssessment | null {
  const now = options.now ?? Date.now;
  let assessment: PreviousRunAssessment | null = null;
  let breaker: BreakerTable | undefined;
  const suppressed: PreviousRunSuppressed[] = [];
  try {
    store = createRunStateStore(options.stateFile, now);
    const previous = store.previous;
    // No evidence to look for when the previous run exited cleanly (or has no record); skip enumerating dumps and reading events
    const abnormal = !!previous && !previous.cleanExit;
    assessment = assessPreviousRun({
      previous,
      now: now(),
      dumps: abnormal ? listDumpFiles(options.dumpsDir) : [],
      summarize: (file) => summarizeMinidumpFile(file),
      events: abnormal
        ? readCrashEvents(options.eventsFile, { sinceTs: previous.startedAt })
        : [],
      appVersion: options.appVersion,
      platform: options.platform,
      arch: options.arch,
    });
    if (assessment.event)
      appendCrashEvent(options.eventsFile, assessment.event);
    if (assessment.log) {
      options.log?.(assessment.log.message, assessment.log.level);
    }

    // Reconcile previous evidence into the breaker table, only when environment info is available and the breaker is not disabled.
    if (options.breakerEnv && !isBreakerDisabledByEnv()) {
      try {
        const result = reconcileBreaker(
          previous?.breaker ?? emptyBreaker(),
          assessment,
          options.breakerEnv(),
          now(),
        );
        breaker = result.table;
        for (const change of result.changes) {
          const line = describeBreakerChange(change);
          options.log?.(line.message, line.level);
          if (change.kind === 'suppressed') {
            const s = change.suppression;
            suppressed.push({ scope: s.scope, reason: s.reason, key: s.key });
          }
        }
      } catch (error) {
        console.error('[crash] failed to reconcile the crash breaker:', error);
      }
    }

    pendingNotice = assessment.notice
      ? {
          ...assessment.notice,
          ...(suppressed.length ? { suppressed } : {}),
        }
      : null;
    lastAssessment = assessment;
  } catch (error) {
    console.error('[crash] failed to assess the previous run:', error);
  }
  try {
    store?.markStarted(options.appVersion, breaker);
    if (store && options.breakerEnv) {
      bindNativeGuard(store, options.breakerEnv, options.log, now);
    }
  } catch (error) {
    console.error('[crash] failed to record the run start:', error);
  }
  return assessment;
}

/** Completes the normal exit flow. No-op if beginRun was never called (e.g. second instance). */
export function markCleanExit(): void {
  try {
    store?.markCleanExit();
  } catch (error) {
    console.error('[crash] failed to record the clean exit:', error);
  }
}

export function getRunStateStore(): RunStateStore | null {
  return store;
}

/** Assessment of the previous run made at startup (used only for the breaker and diagnostics). */
export function getPreviousRunAssessment(): PreviousRunAssessment | null {
  return lastAssessment;
}

/** One-time notice shown to the user; null when there is no evidence. Pulled proactively by the renderer so readiness timing is safe. */
export function getPreviousRunNotice(): PreviousRunNotice | null {
  return pendingNotice;
}

export function dismissPreviousRunNotice(): void {
  pendingNotice = null;
}

/** For unit tests only: clears the in-process singleton state. */
export function resetRunLifecycleForTests(): void {
  unbindNativeGuard();
  store = null;
  pendingNotice = null;
  lastAssessment = null;
}
