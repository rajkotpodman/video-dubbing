import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { logMessage } from './storeManager';
import type { ModelDownloadProgress } from './modelDownloader';
import {
  TTS_MODELS,
  TtsModelId,
  TtsModelSource,
  TtsModelSpec,
  TTS_DEFAULT_SOURCE,
  getTtsSourceOrder,
  getTtsArchiveUrl,
  getTtsExtraFileUrl,
  getTtsModelDir,
  getTtsModelsRoot,
  isTtsModelInstalled,
} from './ttsModelCatalog';
import {
  downloadFileParallel,
  RangeNotSupportedError,
} from './download/parallelDownloader';
import { extractArchive } from './download/extractArchive';

const CONNECT_TIMEOUT = 30_000;
const CANCELLED = 'Download cancelled';

/** Progress key: tts:<modelId>, matching qwen:<id> / funasr:<id> so the renderer routes by prefix. */
export function getTtsProgressKey(id: TtsModelId): string {
  return `tts:${id}`;
}

function resolveRedirectUrl(currentUrl: string, location: string): string {
  return new URL(location, currentUrl).href;
}

/**
 * TTS model downloader: downloads GitHub release tar.bz2 archives and extracts to userData/models/tts/<id>/.
 * Mirrors QwenModelDownloader (same downloadProgress / modelDownloadDetail events),
 * but only uses ghproxy -> github sources (kokoro/vits have no ModelScope mirror and HF mirror returns 401).
 */
export class TtsModelDownloader {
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

  /** Extraction progress: reuses downloadProgress so the progress bar keeps advancing, with status='extracting' for UI display. */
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
    id: TtsModelId,
    source: TtsModelSource = TTS_DEFAULT_SOURCE,
  ): Promise<boolean> {
    if (isTtsModelInstalled(id)) return true;
    const spec = TTS_MODELS[id];
    const key = getTtsProgressKey(id);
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
    for (const src of getTtsSourceOrder(source)) {
      try {
        await this.downloadFromArchive(spec, src);
        if (!isTtsModelInstalled(id)) {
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
        logMessage(`tts model ${id} installed from ${src}`, 'info');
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
        logMessage(`tts model ${id} from ${src} failed: ${msg}`, 'warning');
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

  /** Archive source: download tar.bz2 -> extract to model directory (out-of-process system tar, falling back to decompress). */
  private async downloadFromArchive(
    spec: TtsModelSpec,
    source: TtsModelSource,
  ): Promise<void> {
    const destDir = getTtsModelDir(spec.id);
    const tmp = path.join(getTtsModelsRoot(), spec.archiveName);
    const url = getTtsArchiveUrl(spec, source);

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

      this.progress = { ...this.progress, status: 'extracting' };
      this.sendExtract(0);
      await extractArchive({
        archivePath: tmp,
        destDir,
        strip: 1,
        approxTotalBytes: spec.approxInstallBytes,
        signal: this.abortController?.signal,
        onProgress: (ratio) => this.sendExtract(ratio),
      });
    } finally {
      // Always clean up the temporary archive on success/failure/cancellation to avoid polluting the models root.
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }

    // Additional standalone artifacts (e.g. zipvoice's vocos vocoder): download each into the model directory after extraction.
    // Progress follows the per-stage reset pattern (download -> extract -> extra files, each 0->99%).
    for (const extra of spec.extraFiles ?? []) {
      const dest = path.join(destDir, extra.name);
      if (fs.existsSync(dest)) continue;
      this.update({
        status: 'downloading',
        downloaded: 0,
        total: 0,
        progress: 0,
      });
      const extraUrl = getTtsExtraFileUrl(extra, source);
      const tmpExtra = `${dest}.part`;
      try {
        if (fs.existsSync(tmpExtra)) fs.rmSync(tmpExtra, { force: true });
        await this.downloadArchive(extraUrl, tmpExtra);
        fs.renameSync(tmpExtra, dest);
      } finally {
        if (fs.existsSync(tmpExtra)) fs.rmSync(tmpExtra, { force: true });
      }
    }
  }

  /** Download archive with parallel resume; falls back to single connection if server does not support Range. */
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

let instance: TtsModelDownloader | null = null;

export function getTtsModelDownloader(
  mainWindow?: BrowserWindow,
): TtsModelDownloader {
  if (!instance) instance = new TtsModelDownloader(mainWindow);
  else if (mainWindow) instance.setMainWindow(mainWindow);
  return instance;
}
