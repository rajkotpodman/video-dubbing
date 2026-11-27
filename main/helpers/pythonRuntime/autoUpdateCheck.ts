import { app, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { logMessage } from '../storeManager';
import { getPyEngineDownloader } from './downloader';
import { isRuntimeInstalled } from './paths';
import type { PyEngineDownloadSource, PyEngineId } from '../../../types/engine';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Set of Python engine runtimes supporting online download/update (currently only faster-whisper). */
const UPDATABLE_ENGINES: PyEngineId[] = ['faster-whisper'];

function getStatePath(): string {
  return path.join(app.getPath('userData'), 'py-engine-update-check.json');
}

function readLastCheckAt(): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(getStatePath(), 'utf8'));
    return typeof parsed?.lastCheckAt === 'number' ? parsed.lastCheckAt : 0;
  } catch {
    return 0;
  }
}

function writeLastCheckAt(ts: number): void {
  try {
    fs.writeFileSync(getStatePath(), JSON.stringify({ lastCheckAt: ts }));
  } catch (error) {
    logMessage(
      `py-engine update-check state write failed: ${error}`,
      'warning',
    );
  }
}

/**
 * Throttled once-daily silent update check after startup: iterates through all installed Python
 * engines and notifies the renderer via `py-engine-update-available` (carrying engineId, without
 * auto-downloading) when an update is found. Silent on weak networks or failures; logs only.
 */
export async function maybeAutoCheckPyEngineUpdate(
  mainWindow: BrowserWindow,
  source: PyEngineDownloadSource = 'github',
): Promise<void> {
  const installedEngines = UPDATABLE_ENGINES.filter((engineId) =>
    isRuntimeInstalled(engineId),
  );
  if (installedEngines.length === 0) return;

  const now = Date.now();
  if (now - readLastCheckAt() < CHECK_INTERVAL_MS) return;

  let anyChecked = false;
  for (const engineId of installedEngines) {
    try {
      const info = await getPyEngineDownloader(
        engineId,
        mainWindow,
      ).checkUpdate(source);
      anyChecked = true;
      if (info.hasUpdate && info.protocolSupported) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('py-engine-update-available', {
            ...info,
            engineId,
          });
        }
        logMessage(
          `py-engine[${engineId}] update available (daily auto-check)`,
          'info',
        );
      }
    } catch (error) {
      // A single engine failure does not affect others; skip writing lastCheckAt this round so next startup can retry
      logMessage(
        `py-engine[${engineId}] daily update-check failed: ${error}`,
        'warning',
      );
    }
  }

  // Persist throttle timestamp only if at least one engine was checked successfully
  if (anyChecked) writeLastCheckAt(now);
}
