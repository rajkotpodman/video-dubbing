/**
 * How the previous run ended: pure functions with no Electron dependency; all inputs are provided by the caller.
 *
 * Assessment is conservative—relying solely on "did not finish the exit flow" causes false positives,
 * since force-kill, installer-initiated app shutdown, power loss, and Ctrl+C during development all
 * leave that state. Therefore, a user-facing notice is produced only when both:
 *   1) the previous state file says cleanExit=false, and
 *   2) at least one piece of crash evidence is found (new dumps after the last startup, leftover in-flight marks, or crash events).
 * When only 1) holds, only a single log line is written.
 */
import path from 'path';
import type {
  PreviousRunEvidenceKind,
  PreviousRunNotice,
} from '../../../types/diagnostics';
import type { CrashContextEntry } from './crashContext';
import type { DumpFile } from './crashDumps';
import type { CrashEvent } from './crashEvents';
import { describeExit, type ExitClassification } from './exitClassifier';
import {
  classifySummaryException,
  type MinidumpSummary,
} from './minidumpSummary';
import type { InFlightMark, RunState } from './runState';

/** Maximum number of new dumps to summarize: many dumps may accumulate in a crash loop, and checking the newest few is enough. */
const MAX_SUMMARIZED_DUMPS = 3;

export interface AssessPreviousRunInput {
  /** Previous state read at startup; null = no record (first run, corrupted, or deleted) */
  previous: RunState | null;
  now: number;
  /** All current dumps (newest first) */
  dumps: DumpFile[];
  /** Called only for "new" dumps */
  summarize: (file: string) => MinidumpSummary | null;
  events: CrashEvent[];
  appVersion?: string;
  platform?: string;
  arch?: string;
}

export interface NewDumpEvidence {
  file: string;
  name: string;
  mtimeMs: number;
  summary: MinidumpSummary | null;
  classification: ExitClassification | null;
}

export interface PreviousRunAssessment {
  /** unknown: no previous record; clean: previous run completed exit flow; abnormal: did not complete exit flow */
  status: 'unknown' | 'clean' | 'abnormal';
  newDumps: NewDumpEvidence[];
  inFlight: InFlightMark[];
  crashEvents: CrashEvent[];
  evidence: PreviousRunEvidenceKind[];
  /** Populated only when abnormal and crash evidence exists */
  notice: PreviousRunNotice | null;
  /** previous-run event to append to crash-events (same condition as above) */
  event: CrashEvent | null;
  /** Single line to write into the application log (null when clean / unknown) */
  log: { level: 'info' | 'warning'; message: string } | null;
}

function fileName(file: string): string {
  return path.basename(file.replace(/\\/g, '/'));
}

function newestMark(marks: InFlightMark[]): InFlightMark | undefined {
  return marks.reduce<InFlightMark | undefined>(
    (best, mark) => (!best || mark.startedAt >= best.startedAt ? mark : best),
    undefined,
  );
}

function markToContext(mark: InFlightMark): CrashContextEntry {
  return {
    engine: mark.engine,
    ...(mark.backend ? { backend: mark.backend } : {}),
    ...(mark.model ? { model: mark.model } : {}),
    ...(mark.phase ? { phase: mark.phase } : {}),
    startedAt: mark.startedAt,
  };
}

function describeEvidence(
  dumps: NewDumpEvidence[],
  marks: InFlightMark[],
  events: CrashEvent[],
): string {
  const parts: string[] = [];
  if (dumps.length) {
    const module = dumps.find((d) => d.summary?.faultModule)?.summary
      ?.faultModule?.name;
    parts.push(
      `dump x${dumps.length}${module ? ` (fault module ${module})` : ''}`,
    );
  }
  if (marks.length) {
    const mark = newestMark(marks);
    const where = mark
      ? [mark.engine, mark.backend].filter(Boolean).join('/')
      : '';
    parts.push(`in-flight x${marks.length}${where ? ` (${where})` : ''}`);
  }
  if (events.length) parts.push(`crash events x${events.length}`);
  return parts.join(', ');
}

export function assessPreviousRun(
  input: AssessPreviousRunInput,
): PreviousRunAssessment {
  const { previous } = input;
  const empty: PreviousRunAssessment = {
    status: previous ? 'clean' : 'unknown',
    newDumps: [],
    inFlight: [],
    crashEvents: [],
    evidence: [],
    notice: null,
    event: null,
    log: null,
  };
  if (!previous || previous.cleanExit) return empty;

  const since = previous.startedAt;
  const newDumps: NewDumpEvidence[] = input.dumps
    .filter((dump) => dump.mtimeMs >= since)
    .slice(0, MAX_SUMMARIZED_DUMPS)
    .map((dump) => {
      const summary = input.summarize(dump.file);
      return {
        file: dump.file,
        name: fileName(dump.file),
        mtimeMs: dump.mtimeMs,
        summary,
        classification: summary ? classifySummaryException(summary) : null,
      };
    });
  const inFlight = previous.inFlight;
  const crashEvents = input.events.filter(
    (event) =>
      event.ts >= since &&
      event.source !== 'previous-run' &&
      event.classification?.isCrash === true,
  );

  const evidence: PreviousRunEvidenceKind[] = [];
  if (newDumps.length) evidence.push('dump');
  if (inFlight.length) evidence.push('in-flight');
  if (crashEvents.length) evidence.push('event');

  const base: PreviousRunAssessment = {
    ...empty,
    status: 'abnormal',
    newDumps,
    inFlight,
    crashEvents,
    evidence,
  };

  if (!evidence.length) {
    return {
      ...base,
      log: {
        level: 'info',
        message:
          'Previous run did not exit cleanly, but no crash evidence was found (a forced quit, an installer or a power loss is the usual cause)',
      },
    };
  }

  const latestEvent = crashEvents[crashEvents.length - 1];
  const dumpWithClass = newDumps.find((d) => d.classification);
  const classification =
    dumpWithClass?.classification ?? latestEvent?.classification ?? undefined;
  const mark = newestMark(inFlight);
  const context: CrashContextEntry[] = mark
    ? [markToContext(mark)]
    : (latestEvent?.context ?? []);
  const where = mark ?? context[0];
  const faultModule = newDumps.find((d) => d.summary?.faultModule)?.summary
    ?.faultModule?.name;
  const at = Math.max(
    since,
    ...newDumps.map((d) => d.mtimeMs),
    ...crashEvents.map((e) => e.ts),
    ...inFlight.map((m) => m.startedAt),
  );

  const detail = `previous run did not exit cleanly; evidence: ${describeEvidence(newDumps, inFlight, crashEvents)}`;
  const event: CrashEvent = {
    ts: input.now,
    source: 'previous-run',
    reason: 'abnormal-exit',
    ...(classification ? { classification } : {}),
    ...(context.length ? { context } : {}),
    detail,
    // Records the version that crashed so reading it after an upgrade will not misattribute the version
    ...((previous.appVersion ?? input.appVersion)
      ? { appVersion: previous.appVersion ?? input.appVersion }
      : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.arch ? { arch: input.arch } : {}),
  };

  const notice: PreviousRunNotice = {
    at,
    evidence,
    ...(classification
      ? { kind: classification.kind, label: classification.label }
      : {}),
    ...(faultModule ? { faultModule } : {}),
    ...(where?.engine ? { engine: where.engine } : {}),
    ...(where?.backend ? { backend: where.backend } : {}),
  };

  const fault = classification
    ? ` Fault: ${describeExit(classification)}.`
    : '';
  return {
    ...base,
    notice,
    event,
    log: {
      level: 'warning',
      message: `Previous run ended abnormally (${describeEvidence(newDumps, inFlight, crashEvents)}).${fault}`,
    },
  };
}
