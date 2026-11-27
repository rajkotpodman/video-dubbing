import { ipcMain } from '../automation/handlers';
import { BrowserWindow, dialog } from 'electron';
import { logMessage } from './storeManager';
import {
  getCudaEnvironment,
  isPlatformCudaCapable,
  getGpuEnvironment,
  clearGpuEnvironmentCache,
} from './cudaUtils';
import {
  getActiveBackend,
  setFallbackNotifier,
  setLoadResultNotifier,
  clearAddonLoadCache,
} from './addonLoader';
import {
  getAddonConfig,
  getInstalledAddons,
  getSelectedAddonVersion,
  selectAddonVersion,
  removeAddon,
  registerInstalledAddon,
  getAddonSummary,
  setCustomAddonPath,
  getCustomAddonPath,
} from './addonManager';
import {
  getAddonDownloader,
  getDownloadUrl,
  getAddonFileName,
} from './addonDownloader';
import {
  fetchRemoteVersions,
  checkAllUpdates,
  getPackageDownloadSize,
} from './addonVersions';
import { resetSuppressions, snapshotBreaker } from './crash/nativeGuard';
import { getCpuAdvisory } from './crash/cpuFeaturesService';
import type {
  AddonVariant,
  DownloadSource,
  DownloadConfig,
} from '../../types/addon';
import type { SuppressedBackendInfo } from '../../types/diagnostics';

let mainWindow: BrowserWindow | null = null;

/**
 * Set the main window reference
 */
export function setMainWindowForAddon(window: BrowserWindow): void {
  mainWindow = window;
  getAddonDownloader(window);

  // Push load fallback / backend change events to the renderer
  setFallbackNotifier((event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('addon-fallback', event);
    }
  });
  setLoadResultNotifier((info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('active-backend-changed', info);
    }
  });
}

/**
 * Register all acceleration addon IPC handlers
 */
export function registerAddonIpcHandlers(): void {
  // Get CUDA environment info
  ipcMain.handle('get-cuda-environment', async () => {
    try {
      const env = await getCudaEnvironment();
      return env;
    } catch (error) {
      logMessage(`Error getting CUDA environment: ${error}`, 'error');
      return null;
    }
  });

  // Get cross-vendor GPU environment info
  ipcMain.handle(
    'get-gpu-environment',
    async (_event, forceRefresh?: boolean) => {
      try {
        if (forceRefresh) {
          clearGpuEnvironmentCache();
        }
        return await getGpuEnvironment(!!forceRefresh);
      } catch (error) {
        logMessage(`Error getting GPU environment: ${error}`, 'error');
        return null;
      }
    },
  );

  // Get the backend actually loaded in the current session; null if not loaded after restart or switch
  ipcMain.handle('get-active-backend', async () => {
    try {
      return getActiveBackend();
    } catch (error) {
      logMessage(`Error getting active backend: ${error}`, 'error');
      return null;
    }
  });

  // Get list of installed acceleration addons
  ipcMain.handle('get-installed-addons', async () => {
    try {
      return getInstalledAddons();
    } catch (error) {
      logMessage(`Error getting installed addons: ${error}`, 'error');
      return [];
    }
  });

  // Get acceleration addon configuration
  ipcMain.handle('get-addon-config', async () => {
    try {
      return getAddonConfig();
    } catch (error) {
      logMessage(`Error getting addon config: ${error}`, 'error');
      return null;
    }
  });

  // Get the currently selected addon version
  ipcMain.handle('get-selected-addon-version', async () => {
    try {
      return getSelectedAddonVersion();
    } catch (error) {
      logMessage(`Error getting selected addon version: ${error}`, 'error');
      return null;
    }
  });

  // Select addon version
  ipcMain.handle(
    'select-addon-version',
    async (event, version: AddonVariant) => {
      try {
        selectAddonVersion(version);
        clearAddonLoadCache();
        return { success: true };
      } catch (error) {
        logMessage(`Error selecting addon version: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // Start downloading addon (return immediately without waiting for completion)
  ipcMain.handle(
    'start-addon-download',
    async (event, config: DownloadConfig) => {
      try {
        const downloader = getAddonDownloader(mainWindow || undefined);

        // Start download asynchronously without waiting for completion
        downloader
          .download(config.source, config.variant, config.type)
          .then(({ provenance }) => {
            // Register addon and auto-select it after download completes
            registerInstalledAddon(
              config.variant,
              provenance.releaseVersion,
              provenance.packageSha256,
              provenance,
            );
            // Auto-select the newly downloaded version
            selectAddonVersion(config.variant);
            clearAddonLoadCache();
            logMessage(
              `Addon ${config.variant} downloaded and selected`,
              'info',
            );
          })
          .catch((error) => {
            logMessage(`Download failed: ${error}`, 'error');
          });

        // Return immediately to indicate download has started
        return { success: true, started: true };
      } catch (error) {
        logMessage(`Error starting addon download: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // Cancel download
  ipcMain.handle('cancel-addon-download', async () => {
    try {
      const downloader = getAddonDownloader();
      downloader.cancel();
      return { success: true };
    } catch (error) {
      logMessage(`Error cancelling download: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // Remove addon
  ipcMain.handle('remove-addon', async (event, version: AddonVariant) => {
    try {
      await removeAddon(version);
      clearAddonLoadCache();
      return { success: true };
    } catch (error) {
      logMessage(`Error removing addon: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // CPU instruction set advisory: missing is set only when explicitly detected as absent; otherwise treated as unknown
  ipcMain.handle('get-cpu-advisory', () => getCpuAdvisory());

  // Backends auto-disabled due to crashes (or consecutive abnormal exits): shown in settings and can be retried manually
  ipcMain.handle('get-suppressed-backends', (): SuppressedBackendInfo[] =>
    snapshotBreaker().suppressions.map((s) => ({
      scope: s.scope,
      key: s.key,
      reason: s.reason,
      evidence: s.evidence,
      since: s.since,
      ...(s.detail ? { detail: s.detail } : {}),
    })),
  );

  ipcMain.handle('reset-suppressed-backends', () => {
    const cleared = resetSuppressions();
    // Re-resolve candidates on next transcription; otherwise cached fallback results remain active
    clearAddonLoadCache();
    logMessage(
      `Suppressed whisper backends reset by the user (${cleared} entries cleared)`,
      'info',
    );
    return cleared;
  });

  // Check for addon updates
  ipcMain.handle('check-addon-updates', async () => {
    try {
      const updates = await checkAllUpdates();
      return updates;
    } catch (error) {
      logMessage(`Error checking addon updates: ${error}`, 'error');
      return [];
    }
  });

  // Get remote version info
  ipcMain.handle('get-remote-addon-versions', async () => {
    try {
      return await fetchRemoteVersions();
    } catch (error) {
      logMessage(`Error fetching remote versions: ${error}`, 'error');
      return null;
    }
  });

  ipcMain.handle(
    'get-addon-package-size',
    async (
      _event,
      {
        variant,
        type,
        source,
      }: {
        variant: AddonVariant;
        type: 'node.gz' | 'tar.gz';
        source?: DownloadSource;
      },
    ) => {
      try {
        return await getPackageDownloadSize(variant, type, source ?? 'github');
      } catch (error) {
        logMessage(`Error getting addon package size: ${error}`, 'error');
        return null;
      }
    },
  );

  // Get addon summary info
  ipcMain.handle('get-addon-summary', async () => {
    try {
      return getAddonSummary();
    } catch (error) {
      logMessage(`Error getting addon summary: ${error}`, 'error');
      return {
        hasInstalled: false,
        selectedVersion: null,
        installedCount: 0,
        installedVersions: [],
      };
    }
  });

  // Check whether platform supports CUDA
  ipcMain.handle('is-platform-cuda-capable', async () => {
    return isPlatformCudaCapable();
  });

  // Get download URL (for display or manual download)
  ipcMain.handle(
    'get-addon-download-url',
    async (
      event,
      {
        source,
        variant,
        type,
      }: {
        source: DownloadSource;
        variant: AddonVariant;
        type: 'node.gz' | 'tar.gz';
      },
    ) => {
      try {
        return getDownloadUrl(source, variant, type);
      } catch (error) {
        return null;
      }
    },
  );

  // Select custom addon.node file
  ipcMain.handle('select-addon-file', async () => {
    try {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        title: 'Select addon.node file',
        filters: [
          {
            name: 'Node Addon',
            extensions: ['node'],
          },
        ],
      });

      if (result.canceled || !result.filePaths[0]) {
        return { filePath: null, canceled: true };
      }

      return { filePath: result.filePaths[0], canceled: false };
    } catch (error) {
      logMessage(`Error selecting addon file: ${error}`, 'error');
      return { filePath: null, canceled: true, error: String(error) };
    }
  });

  // Set custom addon.node path
  ipcMain.handle(
    'set-custom-addon-path',
    async (event, filePath: string | null) => {
      try {
        setCustomAddonPath(filePath);
        clearAddonLoadCache();
        return { success: true };
      } catch (error) {
        logMessage(`Error setting custom addon path: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // Get custom addon.node path
  ipcMain.handle('get-custom-addon-path', async () => {
    try {
      return getCustomAddonPath();
    } catch (error) {
      logMessage(`Error getting custom addon path: ${error}`, 'error');
      return null;
    }
  });

  logMessage('Addon IPC handlers registered', 'info');
}
