import * as fs from 'fs';
import * as https from 'https';
import * as http from 'http';
import {
  getSourceFallbackOrder,
  type BinaryDownloadSource,
} from '../downloadSourceOrder';

export type MirrorStatus =
  | 'idle'
  | 'downloading'
  | 'extracting'
  | 'verifying'
  | 'completed'
  | 'error';

export interface MirrorProgress {
  status: MirrorStatus;
  progress: number;
  downloaded: number;
  total: number;
  speed: number;
  eta: number;
  error?: string;
}

/** Reports bytes during download so adapters can persist their own resume state shape. */
export interface DownloadFileHooks {
  onBytes?: (downloaded: number, total: number) => void;
}

type LogFn = (msg: string, level: 'info' | 'warning' | 'error') => void;

/**
 * Core mirror downloader: progress math + multi-source fallback + resumable single-file download (Range / redirects / 206 /
 * 60s inactivity timeout / 30s connect timeout / abort). Unaware of addon/py artifact semantics.
 */
export class MirrorDownloader {
  private abortController: AbortController | null = null;
  private progress: MirrorProgress = {
    status: 'idle',
    progress: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    eta: 0,
  };
  private lastSpeedCalcTime = 0;
  private lastSpeedCalcBytes = 0;

  constructor(private readonly emit: (p: MirrorProgress) => void) {}

  getProgress(): MirrorProgress {
    return { ...this.progress };
  }

  /** Resets the abort controller and speed baseline before each download. */
  resetForDownload(): void {
    this.abortController = new AbortController();
    this.lastSpeedCalcTime = Date.now();
    this.lastSpeedCalcBytes = 0;
  }

  updateProgress(update: Partial<MirrorProgress>): void {
    this.progress = { ...this.progress, ...update };

    const now = Date.now();
    if (now - this.lastSpeedCalcTime >= 1000) {
      const bytesPerSecond =
        ((this.progress.downloaded - this.lastSpeedCalcBytes) * 1000) /
        (now - this.lastSpeedCalcTime);
      this.progress.speed = Math.max(0, bytesPerSecond);

      if (bytesPerSecond > 0 && this.progress.total > 0) {
        const remainingBytes = this.progress.total - this.progress.downloaded;
        this.progress.eta = Math.ceil(remainingBytes / bytesPerSecond);
      }

      this.lastSpeedCalcTime = now;
      this.lastSpeedCalcBytes = this.progress.downloaded;
    }

    if (this.progress.total > 0) {
      this.progress.progress =
        (this.progress.downloaded / this.progress.total) * 100;
    }

    this.emit({ ...this.progress });
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.updateProgress({ status: 'idle' });
  }

  /**
   * Tries `attempt` across the selected source and fallback order; stops switching sources if `isTerminalError` matches (cancel/protocol).
   */
  async runWithFallback<T>(
    source: BinaryDownloadSource,
    attempt: (s: BinaryDownloadSource) => Promise<T>,
    isTerminalError: (e: unknown) => boolean,
    logLabel: string,
    log: LogFn,
  ): Promise<T> {
    const order = getSourceFallbackOrder(source);
    let lastError: unknown;
    for (let i = 0; i < order.length; i++) {
      const s = order[i];
      try {
        if (i > 0) log(`${logLabel} falling back to source: ${s}`, 'warning');
        return await attempt(s);
      } catch (error) {
        if (isTerminalError(error)) throw error;
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        log(
          `${logLabel} from ${s} failed: ${msg}; ${
            i < order.length - 1 ? 'trying next source' : 'no more sources'
          }`,
          'warning',
        );
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Resumable single-file download. Resolves with destPath. Rejects with 'Download cancelled' on abort. */
  downloadFile(
    url: string,
    destPath: string,
    startByte: number,
    hooks?: DownloadFileHooks,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const protocol = parsedUrl.protocol === 'https:' ? https : http;

      const headers: Record<string, string> = {
        'User-Agent': 'VideoDubbing-Electron',
      };
      if (startByte > 0) {
        headers['Range'] = `bytes=${startByte}-`;
      }

      const INACTIVITY_TIMEOUT = 60000;
      let inactivityTimer: NodeJS.Timeout | null = null;
      let isCompleted = false;
      // Hold the writeStream reference so every failure path can release the file handle;
      // otherwise, a dangling handle on Windows locks the .tar.gz and causes EPERM on the next open.
      let writeStream: fs.WriteStream | null = null;

      const destroyWriteStream = () => {
        if (writeStream && !writeStream.destroyed) {
          writeStream.destroy();
        }
        writeStream = null;
      };

      const resetInactivityTimer = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (!isCompleted) {
          inactivityTimer = setTimeout(() => {
            if (!isCompleted) {
              isCompleted = true;
              request.destroy();
              destroyWriteStream();
              reject(
                new Error('Download timeout: no data received for 60 seconds'),
              );
            }
          }, INACTIVITY_TIMEOUT);
        }
      };

      const clearInactivityTimer = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
      };

      const request = protocol.get(url, { headers }, (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400
        ) {
          clearInactivityTimer();
          const redirectUrl = response.headers.location;
          if (redirectUrl) {
            this.downloadFile(redirectUrl, destPath, startByte, hooks)
              .then(resolve)
              .catch(reject);
            return;
          }
        }

        if (response.statusCode && response.statusCode >= 400) {
          clearInactivityTimer();
          reject(new Error(`HTTP Error: ${response.statusCode}`));
          return;
        }

        // Only a 206 response from the server represents a true resume.
        // If Range was requested but 200 is returned (some proxies/mirrors ignore Range and send the full body),
        // it must be overwritten from byte 0; otherwise the full file gets appended to the partial bytes,
        // corrupting the file with an oversized payload and failing the final sha check.
        const isResume = startByte > 0 && response.statusCode === 206;
        const effectiveStart = isResume ? startByte : 0;

        let totalSize = 0;
        if (response.statusCode === 206) {
          const contentRange = response.headers['content-range'];
          if (contentRange) {
            const match = contentRange.match(/\/(\d+)$/);
            if (match) totalSize = parseInt(match[1], 10);
          }
        } else {
          const contentLength = response.headers['content-length'];
          if (contentLength) totalSize = parseInt(contentLength, 10);
        }

        this.updateProgress({ total: totalSize, downloaded: effectiveStart });
        hooks?.onBytes?.(effectiveStart, totalSize);

        writeStream = fs.createWriteStream(destPath, {
          flags: isResume ? 'a' : 'w',
        });

        let downloadedBytes = effectiveStart;
        resetInactivityTimer();

        response.on('data', (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          this.updateProgress({ downloaded: downloadedBytes });
          resetInactivityTimer();
          hooks?.onBytes?.(downloadedBytes, totalSize);
        });

        response.on('end', () => {
          clearInactivityTimer();
        });

        response.pipe(writeStream);

        writeStream.on('finish', () => {
          isCompleted = true;
          clearInactivityTimer();
          writeStream = null;
          resolve(destPath);
        });

        writeStream.on('error', (err) => {
          isCompleted = true;
          clearInactivityTimer();
          request.destroy();
          destroyWriteStream();
          reject(err);
        });

        if (this.abortController) {
          this.abortController.signal.addEventListener('abort', () => {
            isCompleted = true;
            clearInactivityTimer();
            request.destroy();
            destroyWriteStream();
            reject(new Error('Download cancelled'));
          });
        }
      });

      request.on('error', (err) => {
        isCompleted = true;
        clearInactivityTimer();
        destroyWriteStream();
        reject(err);
      });

      request.setTimeout(30000, () => {
        // Only used for establishing the connection; once data arrives, inactivityTimer takes over
      });

      resetInactivityTimer();
    });
  }
}
