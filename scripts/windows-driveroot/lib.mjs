/**
 * Shared utilities for drive-root scripts (issue #590: video in F:\ root directory, mkdir fails during subtitle export).
 *
 * Background: during subtitle export, the app runs fs.mkdirSync(parent, { recursive: true }) on the output file's
 * parent directory inside createComposeOutput. When the video is in a drive root, the parent directory is the volume root (F:\).
 * Windows CreateDirectory returns ERROR_ACCESS_DENIED instead of ERROR_ALREADY_EXISTS for an "existing volume root";
 * libuv maps this to EPERM, and Node's recursive mkdir only swallows EEXIST,
 * throwing `EPERM: operation not permitted, mkdir 'F:\'`. This is documented in Node's official docs (fs.mkdir).
 * Once placed in any subdirectory, the target directory returns "already exists", and everything works fine.
 *
 * Must use a "real volume root": a drive letter created with subst actually points to a normal directory,
 * so CreateDirectory returns "already exists" and cannot reproduce the issue. C:\ and D:\ on GitHub-hosted
 * Windows runners are real volumes writable by the runner account.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export {
  appendSummary,
  createChecks,
  machineInfo,
} from '../windows-nonascii/lib.mjs';

/** Unique prefix for this run: avoids name collisions with existing root files and makes leftover cleanup easy. */
export const RUN_ID = `smartsub-issue590-${process.pid}-${Date.now().toString(36)}`;

/** Flatten an fs error into a single line: code (syscall) path: message. */
export function describeError(error) {
  const e = error ?? {};
  const head = [e.code, e.syscall && `(${e.syscall})`]
    .filter(Boolean)
    .join(' ');
  return `${head ? `${head}: ` : ''}${e.message ?? String(error)}`;
}

/**
 * Candidate "drive roots". On Windows, enumerates existing volumes from A:\ to Z:\;
 * DRIVE_ROOTS (semicolon-separated) is used for local dry-runs on non-Windows machines.
 */
export function driveRoots() {
  if (process.env.DRIVE_ROOTS) {
    return process.env.DRIVE_ROOTS.split(';')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (process.platform !== 'win32') return [];
  const roots = [];
  for (let code = 65; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.statSync(root).isDirectory()) roots.push(root);
    } catch {
      /* The drive letter does not exist or the media is not available */
    }
  }
  return roots;
}

/** Create and delete a file in root to confirm the current account can write; unwritable volumes cannot be used for reproduction. */
export function writableRoot(root) {
  const file = path.join(root, `${RUN_ID}-writable.tmp`);
  try {
    fs.writeFileSync(file, 'x', { flag: 'wx' });
    fs.rmSync(file, { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: describeError(error) };
  }
}

/** Volume file system (NTFS / exFAT / ReFS ...), informational only; returns null if unavailable. */
export function fileSystemOf(root) {
  if (process.platform !== 'win32') return null;
  const letter = /^([A-Za-z]):/.exec(root)?.[1];
  if (!letter) return null;
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-Volume -DriveLetter ${letter}).FileSystem`,
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
  const text = (r.stdout || '').trim();
  return r.status === 0 && text ? text : null;
}

/** Markdown table cell: escape pipes to avoid breaking tables. */
export function cell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
