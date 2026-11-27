import { spawn, type ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import ffmpegStatic from 'ffmpeg-static';
import { store } from '../store';
import { resolveProxyEnv } from '../network/proxyEnv';
import { resolveCookieTextForUrl } from './cookieProfileStore';
import type {
  DownloaderEngine,
  DownloadEntryMeta,
  DownloadQuality,
} from '../../../types/download';
import type { ParsedProgress } from './parsers';

export interface PreflightOptions {
  url: string;
  timeoutMs?: number;
  /** Temporary cookie file path when matching a site profile (provided by withCookieFile) */
  cookieFilePath?: string;
}

export interface DownloadJobOptions {
  url: string;
  savePath: string;
  quality: DownloadQuality;
  /** Playlist URL where the user confirmed full-playlist download (fallback path for unexpanded items) */
  expandPlaylist?: boolean;
  /** Also download official subtitles (consumed only by yt-dlp; ignored by lux which lacks subtitle support) */
  writeSubs?: boolean;
  /** Preflight metadata (lux output naming/progress estimation relies on title/totalBytes) */
  meta?: DownloadEntryMeta;
  /** Temporary cookie file path when matching a site profile (provided by withCookieFile) */
  cookieFilePath?: string;
  onProgress: (p: ParsedProgress) => void;
  signal: AbortSignal;
}

export interface DownloadJobResult {
  /** Absolute paths of produced media files (may be multiple on playlist fallback path) */
  outputPaths: string[];
  /** Absolute paths of fetched official subtitle files (omitted when writeSubs is off or no subtitles exist) */
  subtitlePaths?: string[];
}

/** Unified download engine adapter signature (yt-dlp / lux; extensible for BBDown, etc.) */
export interface DownloadEngineAdapter {
  readonly engine: DownloaderEngine;
  preflight(
    binaryPath: string,
    opts: PreflightOptions,
  ): Promise<DownloadEntryMeta>;
  download(
    binaryPath: string,
    opts: DownloadJobOptions,
  ): Promise<DownloadJobResult>;
}

/** Current proxy settings (shared source for --proxy flag and child process env vars) */
export function getProxyUrl(): string {
  try {
    const settings = store.get('settings') as
      | Parameters<typeof resolveProxyEnv>[0]
      | undefined;
    return resolveProxyEnv(settings || {}).httpProxy || '';
  } catch {
    return '';
  }
}

/** Bundled ffmpeg path (shared by yt-dlp --ffmpeg-location and lux PATH injection) */
export function ffmpegLocation(): string {
  return (ffmpegStatic as unknown as string).replace(
    'app.asar',
    'app.asar.unpacked',
  );
}

/** Live temporary cookie copies (for fallback cleanup on exit; normally removed by cleanupCookieTempFile) */
const liveCookieTempFiles = new Set<string>();

/**
 * Match a site cookie profile by URL: on hit, decrypt contents into a process-level temp copy and return its path;
 * return undefined on miss/failure. Temp copies avoid two issues: (1) yt-dlp writes back the cookie jar on exit,
 * so concurrent processes sharing the primary profile would corrupt it; (2) encrypted primary profiles cannot be read directly by child processes.
 * Callers MUST delete via cleanupCookieTempFile after the child process exits.
 */
export function createCookieTempFile(url: string): string | undefined {
  let text: string | null = null;
  try {
    text = resolveCookieTextForUrl(url);
  } catch {
    // Profile resolution failure does not block download (falls back to anonymous mode)
    text = null;
  }
  if (!text) return undefined;
  const tmpPath = path.join(
    os.tmpdir(),
    `video-dubbing-cookies-${uuidv4()}.txt`,
  );
  try {
    // 0o600: Linux /tmp is world-readable; plaintext session cookies must be owner-readable only
    // (yt-dlp writes back the jar via in-place truncation, preserving the creation permission bits)
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
    liveCookieTempFiles.add(tmpPath);
    return tmpPath;
  } catch {
    return undefined;
  }
}

export function cleanupCookieTempFile(tmpPath: string | undefined): void {
  if (!tmpPath) return;
  liveCookieTempFiles.delete(tmpPath);
  try {
    if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
  } catch {
    // Silently ignore cleanup failure (OS temp dir cleanup acts as fallback)
  }
}

/**
 * Callback wrapper around createCookieTempFile + cleanup (suitable for single spawns such as preflight).
 * For complex control flow (scheduler multi-engine fallback + break/return), use the create/cleanup primitives above.
 */
export async function withCookieFile<T>(
  url: string,
  fn: (cookieFilePath: string | undefined) => Promise<T>,
): Promise<T> {
  const tmpPath = createCookieTempFile(url);
  try {
    return await fn(tmpPath);
  } finally {
    cleanupCookieTempFile(tmpPath);
  }
}

/**
 * Child process environment: pass through proxy (lux/Go reads env vars).
 * Prepend the bundled ffmpeg directory to PATH -- lux relies on ffmpeg in PATH to merge split DASH streams
 * (e.g. Bilibili); packaged apps lack it on PATH, and if missing, merging fails leaving only parts.
 */
export function buildChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Note: the official yt-dlp binary is a PyInstaller frozen executable (isolated mode) and ignores
    // PYTHONIOENCODING -- Windows pipe output still uses the ANSI code page. Kept here only as a fallback
    // for unfrozen runs (e.g. system Python scripts); cross-codepage path reporting
    // relies on %(filepath)j ASCII escaping (see ytDlpAdapter/parsers).
    PYTHONIOENCODING: 'utf-8',
  };
  try {
    const ffmpegDir = path.dirname(ffmpegLocation());
    env.PATH = `${ffmpegDir}${path.delimiter}${env.PATH || ''}`;
  } catch {
    // Keep original PATH if ffmpeg-static resolution fails (yt-dlp still receives explicit --ffmpeg-location)
  }
  const proxy = getProxyUrl();
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
  } else {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
  }
  return env;
}

export interface RunProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Live downloader child processes (runProcess is the single spawn point; terminated together on exit) */
const liveChildren = new Set<ChildProcess>();

/**
 * Fallback cleanup before app exit: terminate all downloader child processes (otherwise they become orphans and keep downloading after exit),
 * and delete any remaining temporary cookie copies (runEntry's finally is not guaranteed to run during shutdown).
 * Synchronous best-effort; batch state needs no persistence here -- startup recovery marks running tasks as interrupted.
 */
export function shutdownDownloaderProcesses(): void {
  for (const child of Array.from(liveChildren)) {
    try {
      child.kill();
    } catch {
      // Already exited
    }
  }
  liveChildren.clear();
  for (const tmpPath of Array.from(liveCookieTempFiles)) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort
    }
  }
  liveCookieTempFiles.clear();
}

const CANCELLED = 'Download cancelled';

/**
 * Unified spawn wrapper: chunked stdout/stderr callbacks + completion Promise.
 * Kills the process and rejects with `Download cancelled` when signal aborts.
 */
export function runProcess(
  command: string,
  args: string[],
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
  } = {},
): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: buildChildEnv(),
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const onAbort = () => {
      child.kill();
      finish(() => reject(new Error(CANCELLED)));
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        child.kill();
        reject(new Error(CANCELLED));
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        child.kill();
        finish(() =>
          reject(new Error(`Process timeout after ${opts.timeoutMs}ms`)),
        );
      }, opts.timeoutMs);
    }

    // StringDecoder buffers multi-byte UTF-8 fragments across chunks: calling toString() directly per chunk
    // decodes characters split across chunk boundaries into U+FFFD (a hidden cause of garbled CJK output lines)
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (data: Buffer) => {
      const text = stdoutDecoder.write(data);
      if (!text) return;
      stdout += text;
      opts.onStdout?.(text);
    });
    child.stderr?.on('data', (data: Buffer) => {
      const text = stderrDecoder.write(data);
      if (!text) return;
      stderr += text;
      opts.onStderr?.(text);
    });
    liveChildren.add(child);
    child.on('error', (error) => {
      liveChildren.delete(child);
      finish(() => reject(error));
    });
    child.on('close', (code) => {
      liveChildren.delete(child);
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) {
        stdout += stdoutTail;
        opts.onStdout?.(stdoutTail);
      }
      const stderrTail = stderrDecoder.end();
      if (stderrTail) {
        stderr += stderrTail;
        opts.onStderr?.(stderrTail);
      }
      finish(() => resolve({ code, stdout, stderr }));
    });
  });
}

export function isCancelledError(error: unknown): boolean {
  return error instanceof Error && error.message === CANCELLED;
}
