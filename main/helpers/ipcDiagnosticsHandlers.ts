import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, BrowserWindow, dialog, shell } from 'electron';
import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
import { logMessage, store } from './storeManager';
import { getExtraResourcesPath, sanitizeLogMessage } from './utils';
import { resolveTempDir } from './storagePaths';
import { flushLogWrites, listLogFiles, readLogFileText } from './logStorage';
import { getBuildInfo } from './buildInfo';
import { getGpuEnvironment } from './cudaUtils';
import { getActiveBackend } from './addonLoader';
import { getInstalledAddons } from './addonManager';
import {
  cancelWhisperDiagnostic,
  getWhisperProbeOptions,
  runWhisperDiagnostic,
} from './whisperDiagnostics';
import {
  getCoreDumpShrink,
  getCrashDumpsDir,
  getCrashEventsFile,
  isCrashReporterStarted,
} from './crash/crashReporting';
import {
  createPathRedactor,
  readCrashEvents,
  rotatedFileOf,
} from './crash/crashEvents';
import { listDumpFiles } from './crash/crashDumps';
import {
  dismissPreviousRunNotice,
  getPreviousRunAssessment,
  getPreviousRunNotice,
} from './crash/runLifecycle';
import { snapshotBreaker } from './crash/nativeGuard';
import { getCpuFeatureReport } from './crash/cpuFeaturesService';
import { buildCrashSnapshot } from './crash/crashSnapshot';
import { describeExit } from './crash/exitClassifier';
import { summarizeMinidumpFile } from './crash/minidumpSummary';
import { gatherSystemInfo } from './crash/systemInfo';
import {
  buildBundleEntries,
  buildIssueUrl,
  collectDiagnosticsInput,
  describeRuntimePaths,
  diagnosticsFileName,
  previewDiagnostics,
  writeZipFile,
  type DiagnosticsSources,
} from './crash/diagnosticsBundle';
import type {
  DiagnosticsExportRequest,
  DiagnosticsExportResult,
  DiagnosticsExported,
} from '../../types/diagnostics';

/** GPU environment probing runs external commands and can be slow; diagnostics bundle must not block on it. */
const GPU_PROBE_TIMEOUT_MS = 8000;
/** First CPU feature probe on Windows launches PowerShell (measured 1.3-2.1s); leave extra headroom. */
const CPU_FEATURES_TIMEOUT_MS = 12000;

/** Diagnostics bundle paths generated in this run: only these paths are allowed for "Reveal in Folder". */
const exportedFiles = new Set<string>();

function withTimeout<T>(promise: Promise<T>, ms: number, label: string) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms} ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function readTextOrNull(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function createRedactor() {
  return createPathRedactor([
    os.homedir(),
    app.getPath('home'),
    app.getPath('userData'),
  ]);
}

function appInfo() {
  const settings = store.get('settings');
  return {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    v8: process.versions.v8,
    crashReporterStarted: isCrashReporterStarted(),
    // Linux: whether main-process system core dump was shrunk (applied / skipped / failed), for debugging hang-on-crash
    coreDump: getCoreDumpShrink(),
    // Raw userData / install / temp paths are not exported; only flags indicating potential non-ASCII / space issues
    // (When a Windows username contains non-ASCII characters, both userData and default temp dirs are non-ASCII and native libs may fail to open files inside them)
    ...describeRuntimePaths({
      userData: app.getPath('userData'),
      install: getExtraResourcesPath(),
      temp: resolveTempDir({
        useCustomTempDir: settings?.useCustomTempDir,
        customTempDir: settings?.customTempDir,
        storageRoot: settings?.storageRoot,
        systemTempDir: app.getPath('temp'),
      }).path,
    }),
  };
}

function createSources(): DiagnosticsSources {
  return {
    now: Date.now(),
    appVersion: app.getVersion(),
    crashReporterEnabled: isCrashReporterStarted(),
    listLogFiles,
    readLog: readLogFileText,
    readCrashEvents: async () => {
      const file = getCrashEventsFile();
      return {
        current: await readTextOrNull(file),
        rotated: await readTextOrNull(rotatedFileOf(file)),
      };
    },
    listDumps: () => listDumpFiles(getCrashDumpsDir()),
    summarizeDump: (file) => summarizeMinidumpFile(file),
    system: async () => ({
      app: appInfo(),
      buildInfo: getBuildInfo(),
      ...(await gatherSystemInfo()),
      // Instruction set probe results required by built-in whisper (first probe on Windows takes a few seconds, bounded by timeout)
      cpuFeatures: await withTimeout(
        getCpuFeatureReport(),
        CPU_FEATURES_TIMEOUT_MS,
        'cpu features',
      ).catch((error) => ({ error: errorText(error) })),
    }),
    gpu: () =>
      withTimeout(getGpuEnvironment(), GPU_PROBE_TIMEOUT_MS, 'gpu detection'),
    settings: () => ({
      settings: store.get('settings'),
      userConfig: store.get('userConfig'),
    }),
    addon: () => ({
      active: getActiveBackend(),
      installed: getInstalledAddons(),
      lastLoadResult: store.get('lastAddonLoadResult') ?? null,
      history: store.get('addonLoadHistory') ?? [],
      diagnosticProbes: store.get('whisperProbeHistory') ?? [],
      ...buildCrashSnapshot(snapshotBreaker(), getPreviousRunAssessment()),
    }),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uiLanguage(): 'zh' | 'en' {
  return store.get('settings')?.language === 'zh' ? 'zh' : 'en';
}

function defaultSaveDir(): string {
  for (const name of ['downloads', 'documents', 'home'] as const) {
    try {
      return app.getPath(name);
    } catch {
      // Directory unavailable on this platform; try the next one
    }
  }
  return os.homedir();
}

function latestCrashLine(): string | null {
  const [event] = readCrashEvents(getCrashEventsFile(), { limit: 1 });
  if (!event) return null;
  return event.classification
    ? describeExit(event.classification)
    : (event.reason ?? event.source);
}

/**
 * Collect and write the diagnostics bundle. Separated from the save dialog for direct verification in real Electron without UI.
 * Thrown errors are converted by callers into UI-visible failure results.
 */
export async function exportDiagnosticsFile(
  filePath: string,
  includeRawDumps: boolean,
  sources: DiagnosticsSources = createSources(),
): Promise<DiagnosticsExported> {
  // Flush recent logs (including crash event lines) to disk before reading
  await flushLogWrites();
  const input = await collectDiagnosticsInput(sources);
  const { entries, manifest } = buildBundleEntries(input, {
    includeRawDumps,
    sanitize: sanitizeLogMessage,
    redact: createRedactor(),
  });
  const bytes = await writeZipFile(filePath, entries);
  exportedFiles.add(filePath);
  logMessage(
    `Diagnostics bundle exported (${bytes} bytes, ${entries.length} entries, raw dumps: ${manifest.rawDumps.length})`,
    'info',
  );
  return {
    ok: true,
    filePath,
    bytes,
    rawDumps: manifest.rawDumps.length,
    warnings: manifest.collectErrors,
  };
}

export function setupDiagnosticsHandlers(mainWindow: BrowserWindow): void {
  ipcMain.handle('diagnostics:preview', async () => {
    const preview = await previewDiagnostics(createSources());
    try {
      return { ...preview, whisperProbe: getWhisperProbeOptions() };
    } catch {
      // A missing/unreadable model directory must not prevent exporting crash evidence.
      return preview;
    }
  });
  ipcMain.handle('diagnostics:whisper-probe', (_event, request) =>
    runWhisperDiagnostic(request),
  );
  ipcMain.handle('diagnostics:whisper-probe-cancel', () =>
    cancelWhisperDiagnostic(),
  );
  app.on('before-quit', cancelWhisperDiagnostic);

  ipcMain.handle(
    'diagnostics:export',
    async (
      _event,
      request?: Partial<DiagnosticsExportRequest>,
    ): Promise<DiagnosticsExportResult> => {
      const includeRawDumps = request?.includeRawDumps === true;
      try {
        const chosen = await dialog.showSaveDialog(dialogWindow(mainWindow), {
          title: 'Export diagnostics bundle',
          defaultPath: path.join(
            defaultSaveDir(),
            diagnosticsFileName(Date.now()),
          ),
          filters: [{ name: 'ZIP', extensions: ['zip'] }],
        });
        if (chosen.canceled || !chosen.filePath) {
          return { ok: false, canceled: true };
        }
        return await exportDiagnosticsFile(chosen.filePath, includeRawDumps);
      } catch (error) {
        logMessage(`Diagnostics export failed: ${errorText(error)}`, 'error');
        return { ok: false, error: errorText(error) };
      }
    },
  );

  // One-time notice for the previous abnormal exit: pulled by renderer so late windows never miss it
  ipcMain.handle('crash:previous-run-notice', () => getPreviousRunNotice());
  ipcMain.handle('crash:dismiss-previous-run-notice', () => {
    dismissPreviousRunNotice();
    return true;
  });

  ipcMain.handle('diagnostics:reveal', (_event, filePath: unknown) => {
    if (typeof filePath !== 'string' || !exportedFiles.has(filePath)) {
      return false;
    }
    shell.showItemInFolder(filePath);
    return true;
  });

  ipcMain.handle('diagnostics:issue-url', async () => {
    const system = await gatherSystemInfo();
    let gpuNames: string[] = [];
    try {
      const gpu = await withTimeout(
        getGpuEnvironment(),
        GPU_PROBE_TIMEOUT_MS,
        'gpu detection',
      );
      gpuNames = gpu.gpus.map((g) => g.name).filter(Boolean);
    } catch {
      // Issues can still be filed without GPU info
    }
    return buildIssueUrl(
      {
        appVersion: app.getVersion(),
        os: `${system.os.platform} ${system.os.release} (${system.os.arch})`,
        cpuModel: system.cpu.model,
        gpuNames,
        latestCrash: latestCrashLine(),
      },
      uiLanguage(),
    );
  });
}
