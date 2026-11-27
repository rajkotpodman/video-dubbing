/**
 * Enumeration and retention policy for crash dump files (no electron dependency).
 *
 * Directory layout (verified with a PoC on CI):
 * - Windows: {crashDumps}/reports/<uuid>.dmp, plus settings.dat and metadata
 * - Linux / macOS: {crashDumps}/pending/<uuid>.dmp with matching .meta, plus settings.dat and client_id
 * So we recursively scan *.dmp and delete matching .meta files alongside them during cleanup.
 *
 * Rationale for retention policy: measured Windows main-process dumps are ~34 MB while child processes are only 0.4-0.8 MB;
 * without cleanup, repeated crashes would steadily fill the disk.
 */
import fs from 'fs';
import path from 'path';

export const DUMP_MAX_FILES = 5;
export const DUMP_MAX_BYTES = 150 * 1024 * 1024;

export interface DumpFile {
  file: string;
  size: number;
  mtimeMs: number;
}

const MAX_DEPTH = 4;

function walk(dir: string, depth: number, out: DumpFile[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) walk(full, depth + 1, out);
    } else if (entry.isFile() && /\.dmp$/i.test(entry.name)) {
      try {
        const stat = fs.statSync(full);
        out.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // Deleted between enumeration and stat, skip
      }
    }
  }
}

/** Recursively list .dmp files, newest first. Returns an empty array if the directory does not exist. */
export function listDumpFiles(dir: string): DumpFile[] {
  const out: DumpFile[] = [];
  walk(dir, 0, out);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export interface PruneDumpLimits {
  maxFiles?: number;
  maxBytes?: number;
}

export interface PruneDumpResult {
  kept: number;
  removed: string[];
}

function removeDump(file: string): boolean {
  let ok = true;
  const metaFile = file.replace(/\.dmp$/i, '.meta');
  for (const target of [file, metaFile]) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      ok = false;
    }
  }
  return ok;
}

/**
 * Keep only the newest few dumps within the total size cap; the newest one is always retained (even if it exceeds the cap by itself),
 * as it is most likely the crash the user is about to report. Fails silently.
 */
export function pruneDumpFiles(
  dir: string,
  limits: PruneDumpLimits = {},
): PruneDumpResult {
  const maxFiles = limits.maxFiles ?? DUMP_MAX_FILES;
  const maxBytes = limits.maxBytes ?? DUMP_MAX_BYTES;
  const dumps = listDumpFiles(dir);
  const removed: string[] = [];
  let kept = 0;
  let total = 0;
  for (const dump of dumps) {
    const withinCount = kept < maxFiles;
    const withinBytes = total + dump.size <= maxBytes;
    if (kept === 0 || (withinCount && withinBytes)) {
      kept++;
      total += dump.size;
      continue;
    }
    if (removeDump(dump.file)) removed.push(dump.file);
    else {
      // Cannot delete (in use or insufficient permissions): still count toward used space so older files continue to be pruned
      kept++;
      total += dump.size;
    }
  }
  return { kept, removed };
}
