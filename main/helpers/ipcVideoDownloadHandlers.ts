import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
import { shell, dialog, BrowserWindow } from 'electron';
import { logMessage } from './storeManager';
import { getWorkItemById, saveWorkItem } from './workItemStore';
import {
  cancelDownloaderInstall,
  fetchDownloaderManifest,
  getDownloaderBinaryPath,
  getDownloaderStatuses,
  getInstalledEngines,
  installDownloader,
} from './downloaderManager';
import {
  cancelDownloadBatch,
  cancelDownloadEntry,
  isVideoDownloadBusy,
  resumeDownloadBatch,
  retryDownloadEntry,
  setVideoDownloadEmitter,
  startDownloadBatch,
  type StartDownloadPayload,
} from './videoDownload/scheduler';
import { ytDlpAdapter } from './videoDownload/ytDlpAdapter';
import { luxAdapter } from './videoDownload/luxAdapter';
import { withCookieFile } from './videoDownload/engineAdapter';
import {
  deleteCookieProfile,
  clearCookieProfiles,
  listCookieProfiles,
} from './videoDownload/cookieProfileStore';
import {
  importCookiesFromBrowser,
  importCookiesFromFile,
  importCookiesFromPaste,
  importAllCookiesFromBrowser,
  importAllCookiesFromFile,
  type SupportedBrowser,
} from './videoDownload/cookieImport';
import { listBrowserCookieProfiles } from './videoDownload/browserCookieSource';
import { isDownloadableHttpUrl, routeEngines } from '../../types/download';
import type {
  DownloadEngineChoice,
  DownloadPreflightResult,
  DownloaderEngine,
} from '../../types/download';
import type { BinaryDownloadSource } from './downloadSourceOrder';
import {
  recoverDownloadHandoffs,
  handoffDownloadEntry,
  resolveDownloadPipeline,
  downloadPipelineKey,
} from './videoDownload/pipeline';

const PREFLIGHT_CONCURRENCY = 3;

const ADAPTERS = { 'yt-dlp': ytDlpAdapter, lux: luxAdapter } as const;

async function preflightOne(
  url: string,
  engineChoice: DownloadEngineChoice,
): Promise<DownloadPreflightResult> {
  // URL goes straight to the engine CLI; allow only http(s) at the boundary (UI extractUrls enforces this too; guard against bypass)
  if (!isDownloadableHttpUrl(url)) {
    return {
      url,
      ok: false,
      engine: engineChoice === 'lux' ? 'lux' : 'yt-dlp',
      error: 'Invalid URL',
    };
  }
  const installed = getInstalledEngines();
  const order = routeEngines(url, engineChoice, installed);
  if (order.length === 0) {
    return {
      url,
      ok: false,
      engine: engineChoice === 'lux' ? 'lux' : 'yt-dlp',
      error: 'No downloader engine installed',
    };
  }
  // Temporary cookie copy is generated from the profile matching the URL and shared across all engine preflight attempts for this URL
  return withCookieFile(url, async (cookieFilePath) => {
    const errors: string[] = [];
    for (const engine of order) {
      const binaryPath = getDownloaderBinaryPath(engine);
      if (!binaryPath) continue;
      try {
        const meta = await ADAPTERS[engine].preflight(binaryPath, {
          url,
          cookieFilePath,
        });
        return { url, ok: true, engine, meta };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${engine}: ${message}`);
      }
    }
    return {
      url,
      ok: false,
      engine: order[0],
      error: errors.join(' || ') || 'preflight failed',
    };
  });
}

/** Run all preflight checks with bounded concurrency (a single failure does not block the rest) */
async function runPreflight(
  urls: string[],
  engineChoice: DownloadEngineChoice,
): Promise<DownloadPreflightResult[]> {
  const results: DownloadPreflightResult[] = new Array(urls.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(PREFLIGHT_CONCURRENCY, urls.length) },
    async () => {
      while (cursor < urls.length) {
        const index = cursor++;
        results[index] = await preflightOne(urls[index], engineChoice);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export function setupVideoDownloadHandlers(mainWindow: BrowserWindow): void {
  setVideoDownloadEmitter((channel, ...args) => {
    try {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, ...args);
      }
    } catch (error) {
      logMessage(`videoDownload emit failed: ${error}`, 'warning');
    }
  });
  recoverDownloadHandoffs();
  ipcMain.handle(
    'videoDownload:preparePipeline',
    (_event, recipeId: string) => {
      const config = resolveDownloadPipeline(recipeId);
      return {
        configKey: downloadPipelineKey(config),
        transcriptionEngine: config.formData.transcriptionEngine,
      };
    },
  );
  ipcMain.handle(
    'videoDownload:retryPipeline',
    (_event, { workItemId, entryId, cloudUploadConsent }) => {
      if (cloudUploadConsent === true) {
        const item = getWorkItemById(workItemId);
        const config = item?.configSnapshot?.autoChain as
          | import('../../types/download').DownloadPipelineConfig
          | undefined;
        if (
          item?.type === 'download' &&
          config?.formData.transcriptionEngine === 'cloud'
        ) {
          saveWorkItem(
            {
              ...item,
              configSnapshot: {
                ...item.configSnapshot,
                autoChain: { ...config, cloudUploadConsent: true },
              },
            },
            { durable: true },
          );
        }
      }
      handoffDownloadEntry(workItemId, entryId);
      if (!mainWindow.isDestroyed())
        mainWindow.webContents.send('videoDownload:itemChanged', {
          workItemId,
        });
      return true;
    },
  );

  const sendInstallProgress = (payload: unknown) => {
    try {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('videoDownload:installProgress', payload);
      }
    } catch {
      // Ignore silently when the window is destroyed
    }
  };

  // ── Downloader Binary Management ──────────────────────────────────

  ipcMain.handle(
    'videoDownload:getStatuses',
    async (
      _event,
      payload?: { source?: BinaryDownloadSource; fetchRemote?: boolean },
    ) => {
      try {
        return await getDownloaderStatuses(
          payload?.source || 'github',
          payload?.fetchRemote !== false,
        );
      } catch (error) {
        logMessage(`videoDownload:getStatuses failed: ${error}`, 'error');
        return [];
      }
    },
  );

  ipcMain.handle(
    'videoDownload:checkUpdates',
    async (_event, payload?: { source?: BinaryDownloadSource }) => {
      const source = payload?.source || 'github';
      await fetchDownloaderManifest(source, true);
      return getDownloaderStatuses(source, false);
    },
  );

  ipcMain.handle(
    'videoDownload:install',
    async (
      _event,
      payload: { engine: DownloaderEngine; source?: BinaryDownloadSource },
    ) => {
      const { engine } = payload;
      // Updating atomically replaces the binary; active downloads hold the old path handle, so wait for them to finish
      if (isVideoDownloadBusy() && getDownloaderBinaryPath(engine)) {
        throw new Error('BUSY_DOWNLOADING');
      }
      const info = await installDownloader(
        engine,
        payload.source || 'github',
        sendInstallProgress,
      );
      return info;
    },
  );

  ipcMain.handle(
    'videoDownload:cancelInstall',
    (_event, payload: { engine: DownloaderEngine }) => {
      cancelDownloaderInstall(payload.engine);
      return true;
    },
  );

  // ── Preflight & Download ──────────────────────────────────────────

  ipcMain.handle(
    'videoDownload:preflight',
    async (
      _event,
      payload: { urls: string[]; engine?: DownloadEngineChoice },
    ) => {
      const urls = (payload?.urls || []).filter(Boolean);
      if (urls.length === 0) return [];
      return runPreflight(urls, payload?.engine || 'auto');
    },
  );

  ipcMain.handle(
    'videoDownload:start',
    (_event, payload: StartDownloadPayload) => {
      const item = startDownloadBatch(payload);
      return item;
    },
  );

  ipcMain.handle(
    'videoDownload:resume',
    (_event, payload: { workItemId: string }) =>
      resumeDownloadBatch(payload.workItemId),
  );

  ipcMain.handle(
    'videoDownload:retryEntry',
    async (
      _event,
      payload: {
        workItemId: string;
        entryId: string;
        /** Update the engine before retrying (quick action "Update downloader and retry" on failed items) */
        updateFirst?: boolean;
        source?: BinaryDownloadSource;
      },
    ) => {
      if (payload.updateFirst) {
        const source = payload.source || 'github';
        await fetchDownloaderManifest(source, true);
        const statuses = await getDownloaderStatuses(source, false);
        for (const status of statuses) {
          if (status.installed && status.hasUpdate) {
            try {
              await installDownloader(
                status.engine,
                source,
                sendInstallProgress,
              );
            } catch (error) {
              logMessage(
                `update ${status.engine} before retry failed: ${error}`,
                'warning',
              );
            }
          }
        }
      }
      return retryDownloadEntry(payload.workItemId, payload.entryId);
    },
  );

  ipcMain.handle(
    'videoDownload:cancelEntry',
    (_event, payload: { workItemId: string; entryId: string }) =>
      cancelDownloadEntry(payload.workItemId, payload.entryId),
  );

  ipcMain.handle(
    'videoDownload:cancelBatch',
    (_event, payload: { workItemId: string }) =>
      cancelDownloadBatch(payload.workItemId),
  );

  ipcMain.handle(
    'videoDownload:revealFile',
    (_event, payload: { filePath: string }) => {
      shell.showItemInFolder(payload.filePath);
      return true;
    },
  );

  // ── Site Cookie Profiles ──────────────────────────────────────────

  interface CustomDefPayload {
    name: string;
    matchDomains: string[];
    cookieDomains: string[];
  }

  ipcMain.handle('videoDownload:cookieProfiles:list', () => {
    try {
      return listCookieProfiles();
    } catch (error) {
      logMessage(`cookieProfiles:list failed: ${error}`, 'error');
      return [];
    }
  });

  ipcMain.handle(
    'videoDownload:cookieProfiles:browserProfiles',
    (_event, payload: { browser: SupportedBrowser }) =>
      listBrowserCookieProfiles(payload.browser),
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:importAllFromBrowser',
    (_event, payload: { browser: SupportedBrowser; browserProfile?: string }) =>
      importAllCookiesFromBrowser({
        browser: payload.browser,
        browserProfile: payload.browserProfile,
      }),
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:importAllFile',
    async (_event, payload?: { sourcePath?: string }) => {
      const picked = payload?.sourcePath
        ? { canceled: false, filePaths: [payload.sourcePath] }
        : await dialog.showOpenDialog(dialogWindow(mainWindow), {
            title: 'Select cookies.txt',
            properties: ['openFile'],
            filters: [
              { name: 'Cookies', extensions: ['txt'] },
              { name: 'All Files', extensions: ['*'] },
            ],
          });
      if (picked.canceled || !picked.filePaths[0]) return { cancelled: true };
      return {
        cancelled: false,
        ...importAllCookiesFromFile({ filePath: picked.filePaths[0] }),
      };
    },
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:importFile',
    async (
      _event,
      payload: {
        id: string;
        sourcePath?: string;
        customDef?: CustomDefPayload;
      },
    ) => {
      const picked = payload.sourcePath
        ? { canceled: false, filePaths: [payload.sourcePath] }
        : await dialog.showOpenDialog(dialogWindow(mainWindow), {
            title: 'Select cookies.txt',
            properties: ['openFile'],
            filters: [
              { name: 'Cookies', extensions: ['txt'] },
              { name: 'All Files', extensions: ['*'] },
            ],
          });
      if (picked.canceled || !picked.filePaths[0]) {
        return { cancelled: true };
      }
      const result = importCookiesFromFile({
        id: payload.id,
        filePath: picked.filePaths[0],
        customDef: payload.customDef,
      });
      return { cancelled: false, ...result };
    },
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:importPaste',
    (
      _event,
      payload: { id: string; raw: string; customDef?: CustomDefPayload },
    ) =>
      importCookiesFromPaste({
        id: payload.id,
        raw: payload.raw,
        customDef: payload.customDef,
      }),
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:importFromBrowser',
    (
      _event,
      payload: {
        id: string;
        browser: SupportedBrowser;
        browserProfile?: string;
        customDef?: CustomDefPayload;
      },
    ) =>
      importCookiesFromBrowser({
        id: payload.id,
        browser: payload.browser,
        browserProfile: payload.browserProfile,
        customDef: payload.customDef,
      }),
  );

  ipcMain.handle(
    'videoDownload:cookieProfiles:delete',
    (_event, payload: { id: string }) => deleteCookieProfile(payload.id),
  );

  ipcMain.handle('videoDownload:cookieProfiles:clearAll', () => {
    clearCookieProfiles();
    return true;
  });
}
