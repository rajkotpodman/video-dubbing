import { ipcMain } from '../automation/handlers';
import { logMessage } from './logger';
import { probeEmbeddedSubtitles } from './embeddedSubtitleProbe';
import {
  normalizeScanFilePaths,
  scanForEmbeddedSubtitles,
} from './embeddedSubtitleScan';
import {
  EMBEDDED_SCAN_BUDGET_MS,
  type EmbeddedSubtitleScanResult,
} from '../../types/embeddedSubtitle';

/**
 * Pre-start embedded subtitle probe (UI only, outside the automation directory).
 * Never throws: any exception is treated as empty results so the renderer skips prompting.
 */
export function setupEmbeddedSubtitleHandlers(): void {
  ipcMain.handle(
    'findEmbeddedSubtitles',
    async (_event, payload): Promise<EmbeddedSubtitleScanResult> => {
      try {
        const filePaths = normalizeScanFilePaths(payload);
        const result = await scanForEmbeddedSubtitles(filePaths, {
          // Per-file timeout matches the overall budget since overall expiration aborts it anyway
          probe: (filePath, signal) =>
            probeEmbeddedSubtitles(filePath, EMBEDDED_SCAN_BUDGET_MS, signal),
        });
        if (result.candidates > 0) {
          logMessage(
            `embedded subtitle pre-start scan: ${result.status}, checked ${result.checked}/${result.candidates} in ${result.elapsedMs} ms`,
            'info',
          );
        }
        return result;
      } catch (error) {
        logMessage(
          `embedded subtitle pre-start scan failed: ${error}`,
          'warning',
        );
        return { status: 'unknown', checked: 0, candidates: 0, elapsedMs: 0 };
      }
    },
  );
}
