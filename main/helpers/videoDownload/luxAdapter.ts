import * as fs from 'fs';
import * as path from 'path';
import type { DownloadEntryMeta } from '../../../types/download';
import {
  isLuxPartFileName,
  parseLuxPreflightJson,
  parseLuxProgressChunk,
  pickLuxStreamId,
  tailForError,
} from './parsers';
import {
  runProcess,
  type DownloadEngineAdapter,
  type DownloadJobOptions,
  type DownloadJobResult,
  type PreflightOptions,
} from './engineAdapter';

const PREFLIGHT_TIMEOUT_MS = 45_000;
/** File size polling interval when progress text cannot be parsed */
const SIZE_POLL_INTERVAL_MS = 1000;

/** lux only recognizes /video/ID; modal links on featured/user pages identify videos via modal_id. */
function normalizeLuxUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      !['douyin.com', 'www.douyin.com'].includes(parsed.hostname) ||
      /^\/video\/\d+/.test(parsed.pathname)
    ) {
      return url;
    }
    const videoId = parsed.searchParams.get('modal_id');
    if (videoId && /^\d+$/.test(videoId)) {
      return `https://www.douyin.com/video/${videoId}`;
    }
  } catch {
    // Leave invalid URLs to caller boundary validation.
  }
  return url;
}

/** Cross-platform filename sanitization (lux -O only accepts a bare filename without extension) */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Trailing dots/spaces are invalid in Windows filenames
    .replace(/[. ]+$/, '');
  return cleaned.slice(0, 120) || `video-${Date.now()}`;
}

/** Snapshot the directory before downloading, then diff newly added media files upon completion (lux does not report output paths) */
function snapshotDir(dir: string): Set<string> {
  try {
    return new Set(fs.readdirSync(dir));
  } catch {
    return new Set();
  }
}

const MEDIA_EXT = /\.(mp4|mkv|webm|flv|mov|ts|m4a|mp3|aac|wav)$/i;
const TEMP_EXT = /\.(download|part|tmp)$/i;

export interface LuxOutputScan {
  outputs: string[];
  /** Only part files remain with no final output: signature of ffmpeg merge failure */
  partsOnly: boolean;
}

/**
 * Output claiming:
 * - Known baseName (-O specified name) -> exact prefix match, allowing matching an already-existing output with the same name
 *   (on retry/re-download, lux skips downloading because the file already exists and exits directly; diff is empty yet that file is the output);
 * - Unknown baseName (lux names the file automatically by title) -> newly added outputs found by directory diff.
 * Both modes exclude `[N]` intermediate part files.
 */
function scanOutputs(
  dir: string,
  before: Set<string>,
  baseName: string | null,
): LuxOutputScan {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { outputs: [], partsOnly: false };
  }
  const media = entries.filter(
    (name) => MEDIA_EXT.test(name) && !TEMP_EXT.test(name),
  );
  if (baseName) {
    const exact = media.filter(
      (name) => name.startsWith(baseName) && !isLuxPartFileName(name, baseName),
    );
    if (exact.length) {
      return {
        outputs: exact.map((name) => path.join(dir, name)),
        partsOnly: false,
      };
    }
  }
  const fresh = media.filter(
    (name) => !before.has(name) && !isLuxPartFileName(name, baseName),
  );
  if (fresh.length) {
    return {
      outputs: fresh.map((name) => path.join(dir, name)),
      partsOnly: false,
    };
  }
  const hasParts = media.some(
    (name) => !before.has(name) && isLuxPartFileName(name, baseName),
  );
  return { outputs: [], partsOnly: hasParts };
}

export const luxAdapter: DownloadEngineAdapter = {
  engine: 'lux',

  async preflight(
    binaryPath: string,
    opts: PreflightOptions,
  ): Promise<DownloadEntryMeta> {
    const preflightArgs = [
      '-j',
      ...(opts.cookieFilePath ? ['-c', opts.cookieFilePath] : []),
      normalizeLuxUrl(opts.url),
    ];
    const result = await runProcess(binaryPath, preflightArgs, {
      timeoutMs: opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new Error(tailForError(result.stderr || result.stdout));
    }
    return parseLuxPreflightJson(result.stdout);
  },

  async download(
    binaryPath: string,
    opts: DownloadJobOptions,
  ): Promise<DownloadJobResult> {
    // Naming strategy: only specify -O when there is a real title and it is not a playlist (for deterministic output claiming).
    // Never use placeholders like domain name when title is absent -- let lux name files by its extracted video title,
    // otherwise batch downloads from the same domain would all collide on name (lux skips existing names -> claims wrong file).
    // Playlist (-p) multiple outputs also cannot share a single -O name.
    const title = opts.meta?.title?.trim();
    const baseName =
      title && !opts.expandPlaylist ? sanitizeFileName(title) : null;
    const before = snapshotDir(opts.savePath);
    const totalBytes = opts.meta?.totalBytes || 0;

    let sawParsableProgress = false;
    // Fallback path: when progress text cannot be parsed, estimate by "new bytes in output directory / preflight total size"
    const poller = setInterval(() => {
      if (sawParsableProgress || totalBytes <= 0) return;
      try {
        const entries = fs.readdirSync(opts.savePath);
        let bytes = 0;
        for (const name of entries) {
          // Count: files we named (including part/temp files) or newly added files in the directory
          const claimed = baseName ? name.startsWith(baseName) : false;
          const fresh = !before.has(name);
          if (!claimed && !fresh) continue;
          try {
            bytes += fs.statSync(path.join(opts.savePath, name)).size;
          } catch {
            // File may be momentarily unreadable during download
          }
        }
        if (bytes > 0) {
          opts.onProgress({
            progress: Math.min((bytes / totalBytes) * 100, 99),
          });
        }
      } catch {
        // Ignore silently if directory is unreadable; try again next tick
      }
    }, SIZE_POLL_INTERVAL_MS);

    // Quality tier -> select stream from preflight stream list (-f). Skip stream selection for playlists: stream IDs vary per item,
    // so sharing one -f causes subsequent items to fail; let lux pick the default best stream.
    const streamId = opts.expandPlaylist
      ? undefined
      : pickLuxStreamId(opts.meta?.luxStreams, opts.quality);

    try {
      const args = [
        '-o',
        opts.savePath,
        ...(baseName ? ['-O', baseName] : []),
        ...(streamId ? ['-f', streamId] : []),
        ...(opts.cookieFilePath ? ['-c', opts.cookieFilePath] : []),
        ...(opts.expandPlaylist ? ['-p'] : []),
        normalizeLuxUrl(opts.url),
      ];
      const result = await runProcess(binaryPath, args, {
        signal: opts.signal,
        onStdout: (chunk) => {
          const progress = parseLuxProgressChunk(chunk);
          if (progress) {
            sawParsableProgress = true;
            opts.onProgress(progress);
          }
        },
      });
      const scan = scanOutputs(opts.savePath, before, baseName);
      const mergeFailedError =
        'lux downloaded DASH parts but failed to merge them (ffmpeg unavailable in child PATH?)';
      if (result.code !== 0) {
        // Merge failure signature (only [N] part files left): give a clear actionable reason instead of a Go stack trace
        throw new Error(
          scan.partsOnly
            ? mergeFailedError
            : tailForError(result.stderr || result.stdout),
        );
      }
      if (scan.outputs.length === 0) {
        // Exited cleanly yet no final output: surface lux's own output so the real cause is not swallowed
        const detail = tailForError(result.stdout || result.stderr);
        throw new Error(
          scan.partsOnly
            ? mergeFailedError
            : `lux finished without producing output file${detail ? `: ${detail}` : ''}`,
        );
      }
      return { outputPaths: scan.outputs };
    } finally {
      clearInterval(poller);
    }
  },
};
