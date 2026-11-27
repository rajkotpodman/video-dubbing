import fsp from 'fs/promises';
import path from 'path';
import { app } from 'electron';
import { LogEntry } from './store/types';

/** Log retention days (including today) */
const RETENTION_DAYS = 7;
const DEFAULT_QUERY_LIMIT = 100;
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export type LogType = NonNullable<LogEntry['type']>;

export type LogQuery = {
  /** YYYY-MM-DD (local timezone), defaults to today */
  date?: string;
  /** Number of trailing entries to return, defaults to 100 */
  limit?: number;
  /** Return only these types; unfiltered if omitted */
  types?: LogType[];
  /** Return only logs for this project */
  projectId?: string;
};

function getLogsDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}

/** YYYY-MM-DD in local timezone */
function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLogFilePath(date: string): string {
  return path.join(getLogsDir(), `${date}.jsonl`);
}

// Serialize append writes via a promise chain to preserve line order and integrity under concurrent writes
let writeChain: Promise<void> = Promise.resolve();

export function appendLog(entry: LogEntry): void {
  const line = JSON.stringify(entry) + '\n';
  const filePath = getLogFilePath(formatLocalDate(new Date(entry.timestamp)));
  writeChain = writeChain
    .then(async () => {
      await fsp.mkdir(getLogsDir(), { recursive: true });
      await fsp.appendFile(filePath, line, 'utf-8');
    })
    .catch((error) => {
      // Log write failures must not disrupt business logic or call logMessage (would recurse)
      console.error('[logStorage] append failed:', error);
    });
}

async function readLogFile(date: string): Promise<LogEntry[]> {
  let content: string;
  try {
    content = await fsp.readFile(getLogFilePath(date), 'utf-8');
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        entries.push(parsed as LogEntry);
      }
    } catch {
      // Skip malformed lines (e.g., partial lines written during a crash)
    }
  }
  return entries;
}

/** Query logs: filter by criteria, take the trailing limit entries, and return in ascending chronological order */
export async function queryLogs(query: LogQuery = {}): Promise<LogEntry[]> {
  const date = query.date || formatLocalDate(new Date());
  const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
  let entries = await readLogFile(date);
  if (query.types?.length) {
    const types = new Set<string>(query.types);
    entries = entries.filter((e) => types.has(e.type || 'info'));
  }
  if (query.projectId) {
    entries = entries.filter((e) => e.projectId === query.projectId);
  }
  return limit > 0 ? entries.slice(-limit) : entries;
}

/** List queryable dates in descending order (newest first) */
export async function listLogDates(): Promise<string[]> {
  let files: string[];
  try {
    files = await fsp.readdir(getLogsDir());
  } catch {
    return [];
  }
  return files
    .map((f) => DATE_FILE_RE.exec(f)?.[1])
    .filter((d): d is string => Boolean(d))
    .sort()
    .reverse();
}

/** Clear logs: delete all files if no argument, or rewrite each file filtering out projectId */
export async function clearLogs(projectId?: string): Promise<void> {
  const dates = await listLogDates();
  for (const date of dates) {
    const filePath = getLogFilePath(date);
    if (!projectId) {
      await fsp.rm(filePath, { force: true });
      continue;
    }
    const entries = await readLogFile(date);
    const kept = entries.filter((e) => e.projectId !== projectId);
    if (kept.length === entries.length) continue;
    if (kept.length === 0) {
      await fsp.rm(filePath, { force: true });
    } else {
      await fsp.writeFile(
        filePath,
        kept.map((e) => JSON.stringify(e)).join('\n') + '\n',
        'utf-8',
      );
    }
  }
}

/** Wait for queued log writes to flush to disk (call before exporting a diagnostic bundle so recent logs are included). */
export function flushLogWrites(): Promise<void> {
  return writeChain;
}

/** Log file dates and sizes (descending by date) for diagnostic bundle preview. */
export async function listLogFiles(): Promise<
  Array<{ date: string; size: number }>
> {
  const out: Array<{ date: string; size: number }> = [];
  for (const date of await listLogDates()) {
    try {
      const stat = await fsp.stat(getLogFilePath(date));
      out.push({ date, size: stat.size });
    } catch {
      // Deleted between enumeration and stat; skip
    }
  }
  return out;
}

/**
 * Read raw log text for a given date (for diagnostic bundles). When exceeding maxBytes,
 * read only the tail starting at a full line since recent entries are most useful for
 * troubleshooting; return truncated so the caller can mark it in the manifest.
 */
export async function readLogFileText(
  date: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean } | null> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(getLogFilePath(date), 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    let text = buffer.subarray(0, bytesRead).toString('utf-8');
    const truncated = size > maxBytes;
    if (truncated) {
      // Start offset likely lands mid-line; drop the partial first line
      const firstBreak = text.indexOf('\n');
      text = firstBreak >= 0 ? text.slice(firstBreak + 1) : '';
    }
    return { text, truncated };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Delete log files older than the retention period on app startup (fails silently) */
export async function cleanupOldLogs(): Promise<void> {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (RETENTION_DAYS - 1));
    const cutoffDate = formatLocalDate(cutoff);
    const dates = await listLogDates();
    for (const date of dates) {
      if (date < cutoffDate) {
        await fsp.rm(getLogFilePath(date), { force: true });
      }
    }
  } catch (error) {
    console.error('[logStorage] cleanup failed:', error);
  }
}
