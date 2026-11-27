// Must be the first import: expands the libuv thread pool (locked in after the first async I/O and cannot be changed afterward)
import './helpers/uvThreadPool';
import './helpers/stdio';
import { backgroundOnly } from './automation/bootstrap';
import {
  recoverTaskStorageMigration,
  setupTaskStorageHandlers,
  cleanTaskStorage,
  taskRunMigration,
} from './helpers/taskRuns/storageRuntime';
import { createWindowPort } from './automation/events';
import { startAutomationServer } from './automation/server';
import { AutomationService } from './automation/service';
import { setupAssistantHandlers } from './assistant/ipc';
import { setupMcpConfigHandlers } from './automation/mcpSetup';

// Load environment variables at the very beginning (dev mode only; path is relative to the compiled app/ output)
if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config({
    path: require('path').join(__dirname, '../../.env.development.local'),
  });
}

import path from 'path';
import { app, dialog, protocol } from 'electron';
import serve from 'electron-serve';
import { createWindow } from './helpers/create-window';
import { setupIpcHandlers } from './helpers/ipcHandlers';
import { setupTaskProcessor } from './helpers/taskProcessor';
import { setupSystemInfoManager } from './helpers/systemInfoManager';
import { setupStoreHandlers, store, logMessage } from './helpers/storeManager';
import { setupTaskManager } from './helpers/taskManager';
import { setAutomationReclaimer } from './helpers/taskDataReclaim';
import {
  initializeTaskRuns,
  flushTaskRunProgress,
} from './helpers/taskRuns/runtime';
import {
  initializeWorkItemStore,
  flushWorkItemStore,
} from './helpers/workItemStore';
import { setupWorkItemHandlers } from './helpers/workItemHandlers';
import { setupRecipeHandlers } from './helpers/ipcRecipeHandlers';
import { setupGlossaryHandlers } from './helpers/ipcGlossaryHandlers';
import { setupDiagnosticsHandlers } from './helpers/ipcDiagnosticsHandlers';
import { setupAutoUpdater } from './helpers/updater';
import {
  initCrashDiagnostics,
  markCrashMonitorShuttingDown,
} from './helpers/crash/crashReporting';
import { markCleanExit } from './helpers/crash/runLifecycle';
import { setupAppMenu } from './helpers/menu';
import {
  setupWindowCloseBehavior,
  markQuitting,
  getIsQuitting,
  confirmUnsavedWindows,
} from './helpers/windowClose';
import { setupRendererRecovery } from './helpers/rendererRecovery';
import { setupParameterHandlers } from './helpers/ipcParameterHandlers';
import { setupProofreadHandlers } from './helpers/ipcProofreadHandlers';
import { setupSubtitleMergeHandlers } from './helpers/ipcSubtitleMergeHandlers';
import { setupDubbingHandlers } from './helpers/ipcDubbingHandlers';
import { setupPipelineHandlers } from './helpers/ipcPipelineHandlers';
import { setupVoiceCloneHandlers } from './helpers/ipcVoiceCloneHandlers';
import { setupVideoDownloadHandlers } from './helpers/ipcVideoDownloadHandlers';
import {
  setupToolboxHandlers,
  shutdownToolboxProcesses,
} from './helpers/toolbox/ipcToolboxHandlers';
import { shutdownVideoDownloads } from './helpers/videoDownload/scheduler';
import { configurationManager } from './service/configurationManager';
import {
  registerAddonIpcHandlers,
  setMainWindowForAddon,
} from './helpers/ipcAddonHandlers';
import {
  registerEngineIpcHandlers,
  setMainWindowForEngine,
} from './helpers/ipcEngineHandlers';
import { shutdownPythonRuntime } from './helpers/pythonRuntime';
import { maybeAutoCheckPyEngineUpdate } from './helpers/pythonRuntime/autoUpdateCheck';
import { cleanupLegacyPyEngine } from './helpers/pythonRuntime/legacyCleanup';
import { applyProxyFromSettings } from './helpers/network/proxyManager';
import { setupNetworkHandlers } from './helpers/ipcNetworkHandlers';
import { setupEmbeddedSubtitleHandlers } from './helpers/ipcEmbeddedSubtitleHandlers';
import {
  applyMacAppBranding,
  resolveAppIcon,
  setAppDisplayNameEarly,
} from './helpers/appBranding';
import {
  enumerateNvidiaGpus,
  getDevSimulationConfig,
  getGpuEnvironment,
} from './helpers/cudaUtils';
import {
  applyCudaDeviceSelection,
  resolveStartupCudaDeviceSelection,
} from './helpers/cudaDeviceSelection';
import { sanitizeSelectedCudaDevice } from '../types/gpuDevice';
import { cleanupOldLogs } from './helpers/logStorage';
import { cancelProofreadWaveforms } from './helpers/proofreadWaveform';
import {
  getHiddenNativeTitleBarOptions,
  setupWindowChromeHandlers,
} from './helpers/windowChrome';

// If Chinese characters appear garbled in the console, update the startup code page in node_modules\electron\cli.js

const isProd = process.env.NODE_ENV === 'production';

// media:// must be registered as a privileged scheme under webSecurity:true (must run before app ready)
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      bypassCSP: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

/** Fallback switch: VIDEO_DUBBING_LEGACY_WEB_SECURITY=true restores legacy behavior */
const useLegacyWebSecurity =
  process.env.VIDEO_DUBBING_LEGACY_WEB_SECURITY === 'true';

// macOS dev mode: must be set before ready, otherwise the menu bar still displays Electron
setAppDisplayNameEarly();

if (isProd) {
  serve({ directory: 'app' });
}

let initializing = true;
let showDesktop: (() => Promise<void>) | undefined;
let desktopRequested = !backgroundOnly;
app.on('second-instance', (_event, _argv, _cwd, data: any) => {
  if (!data?.backgroundOnly) {
    desktopRequested = true;
    void showDesktop?.();
  }
});

let runtimeShutdownDone = false;
app.on('before-quit', (event) => {
  if (!runtimeShutdownDone && !confirmUnsavedWindows()) {
    event.preventDefault();
    return;
  }
  try {
    flushTaskRunProgress();
    flushWorkItemStore();
  } catch (error) {
    event.preventDefault();
    dialog.showErrorBox(
      'Task state could not be saved',
      `Quit was cancelled. Check disk space and directory permissions, then retry.\n${String(error)}`,
    );
    return;
  }
  // True-quit flag is centralized in the windowClose module; the close listener allows closing based on it
  markQuitting();
  // Child process termination during shutdown is normal; the crash monitor only records real crashes afterward
  markCrashMonitorShuttingDown();
  if (!runtimeShutdownDone) {
    event.preventDefault();
    runtimeShutdownDone = true;
    // Synchronously terminate downloader child processes and clean up temporary cookie copies (otherwise child processes become orphans and keep downloading)
    shutdownVideoDownloads();
    shutdownToolboxProcesses();
    cancelProofreadWaveforms();
    void shutdownPythonRuntime().finally(() => {
      // Reaching here counts as a "clean exit": if the process crashes during final teardown afterward, evidence will still be visible on next launch
      markCleanExit();
      app.exit(0);
    });
  } else {
    markCleanExit();
  }
});

(async () => {
  await app.whenReady();
  try {
    await recoverTaskStorageMigration();
  } catch (error) {
    dialog.showErrorBox('Task data migration', String(error));
    if (
      ['committing', 'rebinding', 'cleanup'].includes(
        taskRunMigration().journal()?.phase || '',
      )
    ) {
      app.exit(1);
      return; // incomplete publication must recover before editors open
    }
  }

  // CUDA reads CUDA_VISIBLE_DEVICES when its runtime first initializes. Apply
  // the persisted selection before any addon/utility/Python engine can start.
  const startupSettings = store.get('settings');
  const configuredCudaDevice = sanitizeSelectedCudaDevice(
    startupSettings?.selectedCudaDevice,
  );
  let startupCudaDevice = configuredCudaDevice;
  if (configuredCudaDevice) {
    const enumeration = await enumerateNvidiaGpus(3000);
    const resolution = resolveStartupCudaDeviceSelection(
      configuredCudaDevice,
      enumeration,
    );
    startupCudaDevice = resolution.selectedDevice;
    if (resolution.clearPersistedSelection) {
      store.set('settings', {
        ...startupSettings,
        selectedCudaDevice: '',
      });
      logMessage(
        `Configured CUDA GPU ${configuredCudaDevice} is no longer available; restored automatic selection`,
        'warning',
      );
    } else if (enumeration.status === 'failed') {
      logMessage(
        `Could not validate configured CUDA GPU ${configuredCudaDevice}; preserving the selection for this launch`,
        'warning',
      );
    }
  }
  applyCudaDeviceSelection(startupCudaDevice);

  applyMacAppBranding();

  const sim = getDevSimulationConfig();
  if (sim?.enabled) {
    console.log(
      `[Video Dubbing] CUDA dev simulation ON → platform=${sim.platform}, gpu=${sim.gpuName}`,
    );
  }

  // Register custom protocol to handle local media files
  protocol.registerFileProtocol('media', (request, callback) => {
    // Query string is only used for playback cache busting (after re-synthesizing a dubbed line, the same-named wav content changes
    // and Chromium caches media responses by URL); strip it before extracting the file path.
    const url = request.url.substr(8).split('?')[0]; // Remove the "media://" prefix
    try {
      const decodedUrl = decodeURIComponent(url);
      return callback({ path: decodedUrl });
    } catch (error) {
      console.error('Protocol handler error:', error);
      return callback({ error: -2 });
    }
  });

  setupStoreHandlers();
  // Wire crash events into application logs and clean up expired crash events and dumps (crashReporter was started in bootstrap)
  initCrashDiagnostics(logMessage);
  // Logs have been migrated to daily JSONL files: clean up expired files and remove the legacy logs key left in config.json
  void cleanupOldLogs();
  const legacyStore = store as unknown as {
    has(key: string): boolean;
    delete(key: string): void;
  };
  if (legacyStore.has('logs')) {
    legacyStore.delete('logs');
  }
  // Proxy must take effect before any network activity (providers initialization / downloads / update checks)
  applyProxyFromSettings();
  setupParameterHandlers();
  setupProofreadHandlers();
  registerAddonIpcHandlers();

  // Initialize configuration manager
  try {
    await configurationManager.initialize();
    console.log('Configuration Manager initialized');
  } catch (error) {
    console.error('Failed to initialize Configuration Manager:', error);
  }

  const settings = store.get('settings');
  const userLanguage = settings?.language || 'zh'; // Default to Chinese ('zh')

  let desktopWindow: Electron.BrowserWindow | undefined;
  let updaterRegistered = false;
  const mainWindow = createWindowPort(() => desktopWindow);
  const rendererUrl = isProd
    ? `app://./${userLanguage}/home/`
    : `http://localhost:${process.argv.find((arg) => /^\d+$/.test(arg)) || '8888'}/${userLanguage}/home/`;
  showDesktop = async () => {
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      desktopWindow.show();
      desktopWindow.focus();
      return;
    }
    if (process.platform === 'darwin') app.dock?.show();
    desktopWindow = createWindow('main', {
      width: 1280,
      height: 900,
      minWidth: 1024,
      minHeight: 700,
      icon: resolveAppIcon(),
      ...getHiddenNativeTitleBarOptions(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        // Local media loads via the media:// protocol; emergency fallback: VIDEO_DUBBING_LEGACY_WEB_SECURITY=true
        webSecurity: !useLegacyWebSecurity,
      },
    });

    desktopWindow.webContents.on('will-navigate', (e) => {
      e.preventDefault();
    });

    // Window close behavior (macOS smart mode / Win & Linux accidental-quit protection) + Dock activate restore
    setupWindowCloseBehavior(desktopWindow);
    setupRendererRecovery(desktopWindow, {
      isQuitting: getIsQuitting,
      language: () => store.get('settings')?.language || userLanguage,
      showMessageBox: (window, options) =>
        dialog.showMessageBox(window, options),
    });
    setupWindowChromeHandlers(desktopWindow);
    setupAppMenu(desktopWindow);
    if (!updaterRegistered) {
      setupAutoUpdater(mainWindow);
      updaterRegistered = true;
    }
    await desktopWindow.loadURL(rendererUrl);
    if (!isProd) desktopWindow.webContents.openDevTools();
  };

  // Register every renderer dependency before the first page can invoke IPC.
  setupIpcHandlers(mainWindow);
  setupNetworkHandlers();
  setupTaskProcessor(mainWindow);
  setupEmbeddedSubtitleHandlers();
  setupSystemInfoManager(mainWindow);
  initializeWorkItemStore();
  initializeTaskRuns();
  setupTaskStorageHandlers();
  await cleanTaskStorage();
  setupWorkItemHandlers();
  setupRecipeHandlers();
  setupGlossaryHandlers(mainWindow);
  setupDiagnosticsHandlers(mainWindow);
  setupTaskManager();
  setupSubtitleMergeHandlers(mainWindow, rendererUrl);
  setupDubbingHandlers(mainWindow);
  setupPipelineHandlers(mainWindow);
  setupVoiceCloneHandlers(mainWindow);
  setupVideoDownloadHandlers(mainWindow);
  setupToolboxHandlers(mainWindow);
  setMainWindowForAddon(mainWindow);
  registerEngineIpcHandlers();
  setMainWindowForEngine(mainWindow);
  const automationService = new AutomationService();
  // Deleting a task also removes the receipts and outputs automation kept for it.
  setAutomationReclaimer((scope) => automationService.reclaimWorkItems(scope));
  setupAssistantHandlers(automationService);
  setupMcpConfigHandlers();
  await startAutomationServer(automationService);
  if (desktopRequested) await showDesktop();
  app.on('activate', () => {
    desktopRequested = true;
    void showDesktop?.();
  });
  // Clean up legacy py-engine directories/state files left over before the three-layer architecture refactor (idempotent, fails silently).
  cleanupLegacyPyEngine();
  // Throttled daily silent check after startup for faster-whisper runtime updates (non-blocking, fails silently).
  initializing = false;
  void maybeAutoCheckPyEngineUpdate(mainWindow);
  // Warm up GPU/CUDA environment detection cache in the background: initial probing (nvcc / nvidia-smi) is slow, so run it
  // asynchronously in advance and write to the session cache so the Engines & Models page hits cache immediately. Non-blocking, fails silently.
  void getGpuEnvironment().catch(() => {});
})();

app.on('window-all-closed', () => {
  if (initializing) return;
  // macOS convention: closing windows does not quit (keeps tasks alive); other platforms quit normally
  if (process.platform !== 'darwin') {
    if (!backgroundOnly) app.quit();
  }
});
