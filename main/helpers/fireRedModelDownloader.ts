import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { logMessage } from './storeManager';
import type { ModelDownloadProgress } from './modelDownloader';
import {
  FIRERED_MODELS,
  FireRedModelId,
  FireRedModelSource,
  FireRedModelSpec,
  FIRERED_DEFAULT_SOURCE,
  getFireRedSourceOrder,
  getFireRedArchiveUrl,
  getFireRedModelScopeFileUrl,
  getFireRedModelScopeTreeUrl,
  getFireRedModelDir,
  getFireRedModelsRoot,
  isFireRedModelInstalled,
} from './fireRedModelCatalog';
import {
  downloadFileParallel,
  RangeNotSupportedError,
} from './download/parallelDownloader';
import { extractArchive } from './download/extractArchive';

const CONNECT_TIMEOUT = 30_000;
const CANCELLED = 'Download cancelled';

/** Progress key: firered:<modelId>, isomorphic to funasr:<id> / qwen:<id>, routed by prefix in the renderer. */
export function getFireRedProgressKey(id: FireRedModelId): string {
  return `firered:${id}`;
}

function resolveRedirectUrl(currentUrl: string, location: string): string {
  return new URL(location, currentUrl).href;
}

/** ModelScope file tree entry (only required fields). */
interface MsFileEntry {
  Path: string;
  Size: number;
  Type: string;
}

/** Fetch JSON (following 3xx redirects) for the ModelScope file tree API. */
function fetchJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const protocol = parsed.protocol === 'https:' ? https : http;
    const request = protocol.get(
      url,
      { headers: { 'User-Agent': 'VideoDubbing-Electron' } },
      (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          fetchJson<T>(resolveRedirectUrl(url, response.headers.location))
            .then(resolve)
            .catch(reject);
          return;
        }
        if (!response.statusCode || response.statusCode >= 400) {
          reject(new Error(`HTTP Error: ${response.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    request.on('error', reject);
    request.setTimeout(CONNECT_TIMEOUT);
  });
}

/**
 * FireRedASR model downloader: full archive (tar.bz2) download + extraction, or per-file direct download from ModelScope,
 * stored in userData/models/firered/<id>/. Reuses downloadFileParallel (resumable + multi-connection + cancellable),
 * and extracts via extractArchive (separate system tar process). Isomorphic to QwenModelDownloader.
 */
export class FireRedModelDownloader {
  private abortController: AbortController | null = null;
  private mainWindow: BrowserWindow | null = null;
  private currentKey: string | null = null;
  private progress: ModelDownloadProgress = {
    status: 'idle',
    progress: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    eta: 0,
  };

  constructor(mainWindow?: BrowserWindow) {
    this.mainWindow = mainWindow || null;
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.progress = { ...this.progress, status: 'idle' };
    this.currentKey = null;
  }

  private send(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.currentKey) {
      const ratio =
        this.progress.total > 0
          ? this.progress.downloaded / this.progress.total
          : 0;
      this.mainWindow.webContents.send(
        'downloadProgress',
        this.currentKey,
        Math.min(ratio, 0.99),
      );
      this.mainWindow.webContents.send(
        'modelDownloadDetail',
        this.currentKey,
        this.progress,
      );
    }
  }

  private update(p: Partial<ModelDownloadProgress>): void {
    this.progress = { ...this.progress, ...p };
    if (this.progress.total > 0) {
      this.progress.progress =
        (this.progress.downloaded / this.progress.total) * 100;
    }
    this.send();
  }

  private sendFinal(key: string, value: number): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('downloadProgress', key, value);
      this.mainWindow.webContents.send(
        'modelDownloadDetail',
        key,
        this.progress,
      );
    }
  }

  /** Extraction stage progress: reuses downloadProgress to keep the progress bar advancing, with status='extracting' for the UI. */
  private sendExtract(ratio: number): void {
    const capped = Math.min(ratio, 0.99);
    this.progress = {
      ...this.progress,
      status: 'extracting',
      progress: Math.round(capped * 100),
    };
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.currentKey) {
      this.mainWindow.webContents.send(
        'downloadProgress',
        this.currentKey,
        capped,
      );
      this.mainWindow.webContents.send(
        'modelDownloadDetail',
        this.currentKey,
        this.progress,
      );
    }
  }

  async download(
    id: FireRedModelId,
    source: FireRedModelSource = FIRERED_DEFAULT_SOURCE,
  ): Promise<boolean> {
    if (isFireRedModelInstalled(id)) return true;
    const spec = FIRERED_MODELS[id];
    const key = getFireRedProgressKey(id);
    this.currentKey = key;
    this.abortController = new AbortController();

    this.update({
      status: 'downloading',
      downloaded: 0,
      total: 0,
      progress: 0,
      error: undefined,
    });

    let lastError: unknown = null;
    // Try the selected source first, then fall back in domestic-priority order (modelscope -> ghproxy -> github).
    for (const src of getFireRedSourceOrder(source)) {
      try {
        if (src === 'modelscope') {
          await this.downloadFromModelScope(spec);
        } else {
          await this.downloadFromArchive(spec, src);
        }

        if (!isFireRedModelInstalled(id)) {
          throw new Error(
            `download finished but required files missing for ${id}: ${spec.requiredFiles.join(', ')}`,
          );
        }
        this.progress = {
          ...this.progress,
          status: 'completed',
          progress: 100,
        };
        this.sendFinal(key, 1);
        this.currentKey = null;
        logMessage(`firered model ${id} installed from ${src}`, 'info');
        return true;
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        if (msg === CANCELLED) {
          this.progress = { ...this.progress, status: 'idle' };
          this.sendFinal(key, 1);
          this.currentKey = null;
          throw error;
        }
        logMessage(`firered model ${id} from ${src} failed: ${msg}`, 'warning');
      }
    }

    this.progress = {
      ...this.progress,
      status: 'error',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    };
    this.sendFinal(key, 0);
    this.currentKey = null;
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * ModelScope mirror source: download files directly into the model directory without archive extraction (fastest on domestic CDN).
   * Fetches the file tree first to get file sizes for total progress; skips existing files with matching sizes (resume-friendly).
   */
  private async downloadFromModelScope(spec: FireRedModelSpec): Promise<void> {
    const destDir = getFireRedModelDir(spec.id);

    let sizeByPath = new Map<string, number>();
    try {
      const tree = await fetchJson<{ Data?: { Files?: MsFileEntry[] } }>(
        getFireRedModelScopeTreeUrl(spec),
      );
      sizeByPath = new Map(
        (tree.Data?.Files ?? [])
          .filter((e) => e.Type === 'blob')
          .map((e) => [e.Path, e.Size ?? 0]),
      );
    } catch (e) {
      // Tree fetch failure only degrades progress reporting (treated as 0), without blocking per-file downloads.
      logMessage(
        `firered modelscope tree fetch failed: ${String(e)}`,
        'warning',
      );
    }

    const files = spec.modelScopeFiles.map((f) => ({
      ...f,
      size: sizeByPath.get(f.remote) ?? 0,
    }));
    const total = files.reduce((s, f) => s + f.size, 0);
    let downloaded = 0;
    this.update({
      status: 'downloading',
      downloaded: 0,
      total,
      progress: 0,
      error: undefined,
    });

    for (const f of files) {
      const dest = path.join(destDir, f.local);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (
        f.size > 0 &&
        fs.existsSync(dest) &&
        fs.statSync(dest).size === f.size
      ) {
        downloaded += f.size;
        this.update({ downloaded });
        continue;
      }
      const url = getFireRedModelScopeFileUrl(spec, f.remote);
      try {
        await downloadFileParallel({
          url,
          destPath: dest,
          signal: this.abortController?.signal,
          headers: { 'User-Agent': 'VideoDubbing-Electron' },
          onProgress: (thisFile) =>
            this.update({ downloaded: downloaded + thisFile, total }),
          log: (m, l) => logMessage(m, l),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg === CANCELLED) throw error;
        if (error instanceof RangeNotSupportedError) {
          await this.downloadSingle(url, dest, this.abortController?.signal);
        } else {
          throw error;
        }
      }
      downloaded += f.size;
      this.update({ downloaded });
    }
  }

  /** Archive sources (ghproxy/github): download tar.bz2 -> extract into model directory (separate system tar process). */
  private async downloadFromArchive(
    spec: FireRedModelSpec,
    source: 'ghproxy' | 'github',
  ): Promise<void> {
    const destDir = getFireRedModelDir(spec.id);
    const tmp = path.join(getFireRedModelsRoot(), spec.archiveName);
    const url = getFireRedArchiveUrl(spec, source);

    this.update({
      status: 'downloading',
      downloaded: 0,
      total: 0,
      progress: 0,
      error: undefined,
    });

    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
      await this.downloadArchive(url, tmp);

      // Extract in a separate process (system tar) so the main event loop stays unblocked (no UI freeze);
      // falls back to bundled decompress on failure. Strips top-level directory and excludes test_wavs.
      this.progress = { ...this.progress, status: 'extracting' };
      this.sendExtract(0);
      await extractArchive({
        archivePath: tmp,
        destDir,
        strip: 1,
        excludeContains: 'test_wavs',
        approxTotalBytes: spec.approxInstallBytes,
        signal: this.abortController?.signal,
        onProgress: (ratio) => this.sendExtract(ratio),
      });
    } finally {
      // Clean up the temporary archive regardless of success, failure, or cancellation to avoid polluting the models root.
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  }

  /** Download archive with parallel resume; falls back to single-connection if the server does not support Range. */
  private async downloadArchive(url: string, dest: string): Promise<void> {
    try {
      await downloadFileParallel({
        url,
        destPath: dest,
        signal: this.abortController?.signal,
        headers: { 'User-Agent': 'VideoDubbing-Electron' },
        onProgress: (downloaded, total) => this.update({ downloaded, total }),
        log: (m, l) => logMessage(m, l),
      });
    } catch (error) {
      if (error instanceof RangeNotSupportedError) {
        await this.downloadSingle(url, dest, this.abortController?.signal);
        return;
      }
      throw error;
    }
  }

  private downloadSingle(
    url: string,
    destPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const protocol = parsed.protocol === 'https:' ? https : http;
      const onAbort = () => {
        req.destroy();
        reject(new Error(CANCELLED));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const req = protocol.get(
        url,
        { headers: { 'User-Agent': 'VideoDubbing-Electron' } },
        (response) => {
          if (
            response.statusCode &&
            response.statusCode >= 300 &&
            response.statusCode < 400 &&
            response.headers.location
          ) {
            signal?.removeEventListener('abort', onAbort);
            this.downloadSingle(
              resolveRedirectUrl(url, response.headers.location),
              destPath,
              signal,
            )
              .then(resolve)
              .catch(reject);
            return;
          }
          if (!response.statusCode || response.statusCode >= 400) {
            reject(new Error(`HTTP Error: ${response.statusCode}`));
            return;
          }
          const total = Number(response.headers['content-length'] || 0);
          let downloaded = 0;
          response.on('data', (c: Buffer) => {
            downloaded += c.length;
            this.update({ downloaded, total });
          });
          const out = fs.createWriteStream(destPath, { flags: 'w' });
          response.pipe(out);
          out.on('finish', () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
          out.on('error', reject);
        },
      );
      req.on('error', reject);
      req.setTimeout(CONNECT_TIMEOUT);
    });
  }
}

let instance: FireRedModelDownloader | null = null;

export function getFireRedModelDownloader(
  mainWindow?: BrowserWindow,
): FireRedModelDownloader {
  if (!instance) instance = new FireRedModelDownloader(mainWindow);
  else if (mainWindow) instance.setMainWindow(mainWindow);
  return instance;
}
