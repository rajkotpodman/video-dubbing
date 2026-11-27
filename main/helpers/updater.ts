import { BrowserWindow, ipcMain } from 'electron';
import { autoUpdater } from 'electron-updater';
import { store } from './store';
import { logMessage } from './logger';

// Configure auto-updater
autoUpdater.autoDownload = false; // Do not auto-download; let the user decide

autoUpdater.autoInstallOnAppQuit = true; // Auto-install when the app quits

// Configuration for unsigned builds
// autoUpdater.allowPrerelease = false; // Allow prerelease versions
autoUpdater.forceDevUpdateConfig = true; // Force dev update config to bypass signature verification
// autoUpdater.allowDowngrade = true; // Allow downgrades to help resolve certain version issues

// Logger setup
autoUpdater.logger = {
  info: (message) => logMessage(`[Updater] ${message}`, 'info'),
  warn: (message) => logMessage(`[Updater] ${message}`, 'warning'),
  error: (message) => logMessage(`[Updater] ${message}`, 'error'),
  debug: (message) => logMessage(`[Updater] ${message}`, 'info'),
};

import { getBuildInfo } from './buildInfo';

export function setupAutoUpdater(mainWindow: BrowserWindow) {
  // Special handling for macOS
  const isMacOS = process.platform === 'darwin';
  const buildInfo = getBuildInfo(); // buildInfo is still used for logging

  // On macOS, disable automatic download and installation
  if (isMacOS) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
  }

  // Set update channel: all builds (including prereleases such as beta) track only the stable channel.
  // If allowPrerelease is not explicitly disabled for prereleases, electron-updater resolves the beta tag
  // itself from releases.atom (including bare tags without a published release), and then requests a
  // non-existent latest-mac.yml under it, resulting in a 404.
  // With this disabled, beta builds silently stay on no-update until the next stable release is published.
  autoUpdater.channel = 'latest';
  autoUpdater.allowPrerelease = false;
  logMessage(`Setting update channel to: ${autoUpdater.channel}`, 'info');

  // Check for updates (failure feedback is rendered uniformly via the update-status error event)
  const checkForUpdates = async () => {
    try {
      logMessage(
        `Checking for updates... Platform: ${buildInfo.platform}, Arch: ${buildInfo.arch} on channel '${autoUpdater.channel}'`,
        'info',
      );
      const result = await autoUpdater.checkForUpdates();
      return result;
    } catch (error) {
      logMessage(`Error checking for updates: ${error.message}`, 'error');
      return null;
    }
  };

  // Set up auto-updater event handlers
  autoUpdater.on('checking-for-update', () => {
    mainWindow.webContents.send('update-status', { status: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    // Notify renderer only without showing a native dialog; handled by the renderer's UpdateDialog component
    mainWindow.webContents.send('update-status', {
      status: 'available',
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
  });

  autoUpdater.on('update-not-available', () => {
    mainWindow.webContents.send('update-status', { status: 'not-available' });
  });

  autoUpdater.on('download-progress', (progressObj) => {
    mainWindow.webContents.send('update-status', {
      status: 'downloading',
      progress: progressObj.percent,
    });
  });

  // Install prompt is handled solely by the renderer toast (with an "Install Now" action), without an extra native dialog
  autoUpdater.on('update-downloaded', (info) => {
    mainWindow.webContents.send('update-status', {
      status: 'downloaded',
      version: info.version,
    });
  });

  autoUpdater.on('error', (error) => {
    logMessage(`Update error: ${error.message}`, 'error'); // Restored original log message for error
    mainWindow.webContents.send('update-status', {
      status: 'error',
      error: error.message,
    });

    // Provide a manual download option when auto-update fails
    // if (process.platform === 'darwin') {
    //   // Special handling for macOS
    //   dialog
    //     .showMessageBox(mainWindow, {
    //       type: 'info',
    //       title: 'Update Failed',
    //       message: 'Auto-update failed',
    //       detail:
    //         'Due to macOS system restrictions, auto-update failed. You can manually download and install the latest version.',
    //       buttons: ['Manual Download', 'Cancel'],
    //       cancelId: 1,
    //     })
    //     .then(({ response }) => {
    //       if (response === 0) {
    //         // Open GitHub releases page for manual download
    //         const releaseUrl =
    //           'https://github.com/rajkotpodman/video-dubbing/releases/latest';
    //         require('electron').shell.openExternal(releaseUrl);
    //       }
    //     });
    // }
  });

  // Register IPC handlers
  ipcMain.handle('check-for-updates', async () => {
    return checkForUpdates();
  });

  ipcMain.handle('download-update', async () => {
    // Special handling for macOS
    if (process.platform === 'darwin') {
      // Open GitHub releases page for manual download
      const releaseUrl =
        'https://github.com/rajkotpodman/video-dubbing/releases/latest';
      require('electron').shell.openExternal(releaseUrl);
      return { success: true, manualDownload: true };
    }

    try {
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (error) {
      logMessage(`Error downloading update: ${error.message}`, 'error');
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('install-update', async () => {
    autoUpdater.quitAndInstall(false, true);
    return { success: true };
  });

  // Check for updates on startup (optional, per user settings)
  const settings = store.get('settings');
  const checkUpdateOnStartup = settings?.checkUpdateOnStartup !== false; // Defaults to true

  if (checkUpdateOnStartup) {
    // Delay update check by a few seconds so the app finishes starting up first
    setTimeout(() => {
      checkForUpdates();
    }, 5000);
  }

  return {
    checkForUpdates,
  };
}
