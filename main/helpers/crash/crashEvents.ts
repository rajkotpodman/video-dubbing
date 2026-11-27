/**
 * crash-events.jsonl: Persistent crash event log (synchronous append, no electron dependency).
 *
 * Why store separately from daily logs: application logs are only kept for 7 days, while users often
 * report issues much later; crash events are rare and small, so they are kept for 30 days. The file
 * lives under logs/, but its filename does not match "date.jsonl", so it won't be removed by the
 * 7-day log cleanup or "Clear Logs".
 *
 * All writes are synchronous and swallow errors: crash handling paths must never throw, nor rely on
 * asynchronous writes finishing in time.
 */
import fs from 'fs';
import path from 'path';
import type { ExitClassification } from './exitClassifier';
import type { CrashContextEntry } from './crashContext';

export const EVENTS_MAX_BYTES = 1024 * 1024;
export const EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type CrashEventSource =
  | 'child-process-gone'
  | 'render-process-gone'
  | 'uncaught-exception'
  | 'utility-exit'
  | 'previous-run';

export interface CrashEvent {
  ts: number;
  source: CrashEventSource;
  /** Electron process type: Utility, GPU, Tab, Browser, etc. */
  processType?: string;
  /** Chromium service name (always node.mojom.NodeService for utilityProcess), not the one we configured */
  serviceName?: string;
  /** The serviceName we passed to utilityProcess.fork appears here (verified in practice) */
  name?: string;
  reason?: string;
  exitCode?: number;
  classification?: ExitClassification;
  /** Active engine, model, backend, and phase at the time of the event */
  context?: CrashContextEntry[];
  /** Error name, message, and top of stack trace for uncaught exceptions (redacted and truncated) */
  errorName?: string;
  message?: string;
  stack?: string;
  /** Additional details, such as the evidence behind a previous-run event */
  detail?: string;
  appVersion?: string;
  platform?: string;
  arch?: string;
}

/** Rotated file corresponding to the current file: crash-events.jsonl -> crash-events.1.jsonl */
export function rotatedFileOf(file: string): string {
  const ext = path.extname(file);
  return file.slice(0, file.length - ext.length) + '.1' + ext;
}

/** Append an event; rotate first if size exceeds the limit. Never throws; returns true on success. */
export function appendCrashEvent(
  file: string,
  event: CrashEvent,
  maxBytes: number = EVENTS_MAX_BYTES,
): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      // File does not exist yet
    }
    if (size >= maxBytes) {
      try {
        // rename overwrites an existing rotated file on both Windows and POSIX
        fs.renameSync(file, rotatedFileOf(file));
      } catch {
        // If rotation fails, keep appending; better a larger file than losing events
      }
    }
    fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf8');
    return true;
  } catch (error) {
    console.error('[crash] failed to append crash event:', error);
    return false;
  }
}

function parseLines(content: string): CrashEvent[] {
  const events: CrashEvent[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.ts === 'number' &&
        typeof parsed.source === 'string'
      ) {
        events.push(parsed as CrashEvent);
      }
    } catch {
      // Skip partial or malformed lines (e.g. written mid-crash)
    }
  }
  return events;
}

function readOne(file: string): CrashEvent[] {
  try {
    return parseLines(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

export interface ReadCrashEventsOptions {
  /** Only include events at or after this timestamp (ms) */
  sinceTs?: number;
  /** Return the latest N events */
  limit?: number;
}

/** Read events (including the rotated file) in ascending timestamp order. Returns [] if missing. */
export function readCrashEvents(
  file: string,
  options: ReadCrashEventsOptions = {},
): CrashEvent[] {
  let events = [...readOne(rotatedFileOf(file)), ...readOne(file)];
  if (typeof options.sinceTs === 'number') {
    const since = options.sinceTs;
    events = events.filter((e) => e.ts >= since);
  }
  events.sort((a, b) => a.ts - b.ts);
  if (options.limit && options.limit > 0) events = events.slice(-options.limit);
  return events;
}

/**
 * Remove events past the retention period. Leaves the file untouched if nothing needs pruning; fails silently.
 * Rewrites via "temp file + rename" to avoid leaving a half-written file on abrupt exit.
 */
export function pruneCrashEvents(
  file: string,
  now: number = Date.now(),
  retentionMs: number = EVENTS_RETENTION_MS,
): void {
  const cutoff = now - retentionMs;
  for (const target of [rotatedFileOf(file), file]) {
    try {
      if (!fs.existsSync(target)) continue;
      const content = fs.readFileSync(target, 'utf8');
      const nonEmptyLines = content.split('\n').filter((l) => l.trim()).length;
      const kept = parseLines(content).filter((e) => e.ts >= cutoff);
      if (kept.length === nonEmptyLines) continue;
      if (kept.length === 0) {
        fs.rmSync(target, { force: true });
        continue;
      }
      const tmp = `${target}.tmp-${process.pid}`;
      fs.writeFileSync(
        tmp,
        kept.map((e) => JSON.stringify(e)).join('\n') + '\n',
        'utf8',
      );
      fs.renameSync(tmp, target);
    } catch (error) {
      console.error('[crash] failed to prune crash events:', error);
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace user home and similar prefixes with ~ to avoid leaking usernames in diagnostics.
 * Handles forward slashes, backslashes, and JSON-escaped double backslashes; case-insensitive
 * (Windows and macOS filesystems are case-insensitive).
 */
export function createPathRedactor(
  roots: Array<string | undefined>,
): (text: string) => string {
  const variants = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const trimmed = root.replace(/[\\/]+$/, '');
    // Short prefixes (such as / or C:) would strip unrelated content
    if (trimmed.length < 3) continue;
    variants.add(trimmed);
    variants.add(trimmed.replace(/\\/g, '/'));
    variants.add(trimmed.replace(/\//g, '\\'));
    variants.add(trimmed.replace(/\\/g, '\\\\'));
  }
  const patterns = [...variants]
    .sort((a, b) => b.length - a.length)
    .map((v) => new RegExp(escapeRegExp(v), 'gi'));
  return (text: string) =>
    patterns.reduce((acc, re) => acc.replace(re, '~'), text);
}
