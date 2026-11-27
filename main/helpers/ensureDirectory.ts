import fs from 'fs';

/**
 * Equivalent to `mkdir -p`, except it avoids calling mkdir when the directory already exists.
 *
 * On Windows, calling `fs.mkdir` on an existing volume root (`F:\`) throws EPERM even with `recursive: true`:
 * CreateDirectory returns ERROR_ACCESS_DENIED rather than ERROR_ALREADY_EXISTS for volume roots, which libuv
 * maps to EPERM, whereas Node's recursive mkdir only checks stat for "already a directory" on EEXIST (see Node fs.mkdir docs).
 * When the video or download directory is directly at a drive root, the directory to ensure is that volume root itself (issue #590).
 *
 * Check stat first: do nothing if it is already a directory; create normally if missing; let mkdir throw its original error if a file occupies the path.
 */
export function ensureDirectorySync(directory: string): void {
  if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  fs.mkdirSync(directory, { recursive: true });
}
