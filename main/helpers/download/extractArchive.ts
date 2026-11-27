import { spawn } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import decompress from 'decompress';
import { logMessage } from '../storeManager';

/** Cancellation error message matching the downloaders so callers can check with `=== CANCELLED`. */
const CANCELLED = 'Download cancelled';

export interface ExtractArchiveOptions {
  /** Archive file to extract (.tar.bz2 / .tar.gz / .zip, etc.; system tar auto-detects compression format). */
  archivePath: string;
  /** Destination directory for extraction (created automatically if it does not exist). */
  destDir: string;
  /** Number of leading directory components to strip from the archive (equivalent to tar --strip-components / decompress strip). */
  strip?: number;
  /** Skip entries whose path contains this substring (e.g., 'test_wavs'); applies to both backends. */
  excludeContains?: string;
  /** Approximate total bytes after installation, used to estimate extraction progress from bytes written to destDir. */
  approxTotalBytes?: number;
  /** Extraction progress callback (0..1, estimated against approxTotalBytes and capped at 0.99). */
  onProgress?: (ratio: number) => void;
  /** Abort signal: when triggered, kills the system tar child process and rejects with CANCELLED. */
  signal?: AbortSignal;
}

/** Recursively sums bytes written in a directory (used to estimate extraction progress). */
async function getDirSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        total += await getDirSize(full);
      } else if (entry.isFile()) {
        total += (await fsp.stat(full)).size;
      }
    } catch {
      // Files may be temporarily unreadable during extraction; ignore.
    }
  }
  return total;
}

/** Polls the destination directory size to report extraction progress; returns a stop function. */
function startProgressPoller(
  destDir: string,
  approxTotalBytes: number | undefined,
  onProgress: ((ratio: number) => void) | undefined,
): () => void {
  if (!approxTotalBytes || approxTotalBytes <= 0 || !onProgress) {
    return () => {};
  }
  let stopped = false;
  let timer: NodeJS.Timeout;
  const tick = async () => {
    if (stopped) return;
    const size = await getDirSize(destDir);
    if (stopped) return;
    onProgress(Math.min(size / approxTotalBytes, 0.99));
    timer = setTimeout(tick, 500);
  };
  timer = setTimeout(tick, 500);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * Extracts with system `tar` (separate OS process; does not block the Electron main thread event loop).
 * macOS/Windows use bsdtar (libarchive) and Linux usually uses GNU tar; `-xf` auto-detects bz2/gz on all of them.
 * Rejects on failure (no tar / legacy Windows / non-zero exit) so the caller can fall back to decompress.
 */
function extractWithSystemTar(opts: ExtractArchiveOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ['-xf', opts.archivePath, '-C', opts.destDir];
    if (opts.strip != null) args.push(`--strip-components=${opts.strip}`);
    if (opts.excludeContains) args.push(`--exclude=*${opts.excludeContains}*`);

    const child = spawn('tar', args, { windowsHide: true });
    let stderr = '';

    const onAbort = () => {
      child.kill();
      reject(new Error(CANCELLED));
    };
    if (opts.signal?.aborted) {
      child.kill();
      reject(new Error(CANCELLED));
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (e) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`tar exited ${code}: ${stderr.slice(0, 500)}`));
      }
    });
  });
}

/** Fallback: uses bundled decompress (pure JS, synchronous and CPU-heavy, briefly blocks the main thread). */
async function extractWithDecompress(
  opts: ExtractArchiveOptions,
): Promise<void> {
  await decompress(opts.archivePath, opts.destDir, {
    strip: opts.strip ?? 0,
    filter: opts.excludeContains
      ? (file) => !file.path.includes(opts.excludeContains!)
      : undefined,
  });
}

/**
 * Extracts an archive to the destination directory: prefers system tar (separate process, keeps main thread responsive) and falls back to decompress on failure.
 * Estimates progress during extraction from bytes written to the destination directory (when approxTotalBytes is provided).
 */
export async function extractArchive(
  opts: ExtractArchiveOptions,
): Promise<void> {
  fs.mkdirSync(opts.destDir, { recursive: true });
  const stopPoller = startProgressPoller(
    opts.destDir,
    opts.approxTotalBytes,
    opts.onProgress,
  );
  try {
    try {
      await extractWithSystemTar(opts);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === CANCELLED || opts.signal?.aborted) {
        throw new Error(CANCELLED);
      }
      logMessage(
        `system tar extract failed (${msg}); falling back to decompress`,
        'warning',
      );
      await extractWithDecompress(opts);
    }
  } finally {
    stopPoller();
  }
}
