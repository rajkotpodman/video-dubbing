import { getRunStore } from './taskRuns/runtime';
import { ipcMain } from '../automation/handlers';
import { app } from 'electron';
import os from 'os';
import { store } from './store';
import { defaultUserConfig, supportedLanguage } from './utils';
import { inferDisplayOutcome } from './engines/outcomePresets';
import { getAndInitializeProviders } from './providerManager';
import { getAsrProviders, setAsrProviders } from './asrProviderManager';
import { testAsrConnection } from '../service/asr/testConnection';
import { getTtsProviders, setTtsProviders } from './ttsProviderManager';
import { testTtsConnection } from '../service/tts/testConnection';
import { listElevenLabsVoices } from '../service/tts/elevenlabs';
import { listAzureVoices } from '../service/tts/azure';
import { TTS_AZURE_SPEECH, TTS_ELEVENLABS } from '../../types/ttsProvider';
import { logMessage } from './logger';
import { LogEntry } from './store/types';
import {
  appendLog,
  queryLogs,
  listLogDates,
  clearLogs,
  LogQuery,
} from './logStorage';
import { getBuildInfo } from './buildInfo';
import { getCpuFeatureReport } from './crash/cpuFeaturesService';
import { exportConfig, importConfig } from './configExporter';
import { rebuildAppMenu } from './menu';
import { shutdownPythonRuntime } from './pythonRuntime';
import { applyProxyFromSettings } from './network/proxyManager';
import { syncTaskPowerSaveBlocker } from './powerSaveManager';
import {
  applyTaskDefaultsPatch,
  omitTaskManuscript,
} from '../../types/taskConfig';
import {
  isFactoryDefaultGgmlPath,
  resolveModelRoot,
  resolvePyEnginesRoot,
  sanitizeStoragePathPatch,
} from './storagePaths';
import { sanitizeCustomLanguages } from '../../types/language';
import { sanitizeSelectedCudaDevice } from '../../types/gpuDevice';
import { applyCudaDeviceSelection } from './cudaDeviceSelection';
import { getProviderHealth, recordProviderHealth } from './providerHealth';
import { invalidVadSettings } from '../../types/vadSettings';
import { invalidEngineSettings } from '../../types/engineSettings';
import { assertProviderList } from '../../types/providerPersistence';
import { saveProviderList } from './providerPersistence';

console.log(app.getVersion(), 'version');

/**
 * Log CPU instruction set detection results so user-submitted issue logs include the evidence.
 * Deferred by a few seconds to avoid the busiest part of startup; on Windows, initial detection spawns PowerShell once.
 */
const CPU_FEATURES_LOG_DELAY_MS = 5000;

function logCpuFeaturesLater(): void {
  setTimeout(() => {
    getCpuFeatureReport()
      .then((report) => {
        logMessage(`cpuFeatures: ${JSON.stringify(report)}`, 'info');
      })
      .catch(() => {
        // Detection failure does not affect any functionality
      });
  }, CPU_FEATURES_LOG_DELAY_MS).unref();
}

export function setupStoreHandlers() {
  // One-time migration for gpuMode:
  // Legacy users (no gpuMode in settings) are migrated to 'auto' and flagged for notification;
  // fresh installs get gpuMode='auto' from store defaults and will not enter this branch.
  const currentSettings = store.get('settings');
  if (currentSettings && currentSettings.gpuMode === undefined) {
    store.set('settings', {
      ...currentSettings,
      gpuMode: 'auto',
      gpuMigrationNotified: false,
    });
    logMessage(
      `Migrated GPU settings: useCuda=${currentSettings.useCuda} -> gpuMode=auto`,
      'info',
    );
  }

  // Normalize modelsPath (unified-storage-root, design D4-2):
  // This key used to live in store defaults, so the absolute default path was passively persisted
  // on any setSettings call, making it indistinguishable from a user-customized path and preventing
  // whisper.cpp from following the unified storage root.
  // Delete the key when it equals the factory default (userData/whisper-models) to restore "unoverridden" semantics.
  const settingsForNormalize = store.get('settings');
  if (
    settingsForNormalize &&
    isFactoryDefaultGgmlPath(
      settingsForNormalize.modelsPath,
      app.getPath('userData'),
    )
  ) {
    const { modelsPath: _factoryDefault, ...normalized } = settingsForNormalize;
    store.set('settings', normalized);
    logMessage(
      'Normalized legacy default modelsPath; ggml models now follow storageRoot/default chain',
      'info',
    );
  }

  // Initialize providers on startup
  getAndInitializeProviders()
    .then(async () => {
      const osInfo = {
        platform: os.platform(),
        arch: os.arch(),
        version: os.version(),
        model: os.machine(),
        cpuModel: os?.cpus()?.[0]?.model,
        release: os.release(),
        totalmem: os.totalmem(),
        freemem: os.freemem(),
        type: os.type(),
        // x64 build running under translation on ARM devices (Rosetta, Windows x64 emulation)
        translated: app.runningUnderARM64Translation === true,
        buildInfo: getBuildInfo(),
      };
      logMessage(`osInfo: ${JSON.stringify(osInfo, null, 2)}`, 'info');
      logCpuFeaturesLater();
      logMessage('Translation providers initialized', 'info');
    })
    .catch(() => {
      logMessage(
        'Translation providers could not be initialized; configuration is preserved',
        'error',
      );
    });

  // Legacy send channels remain for existing integrations; editors use acknowledged invoke.
  for (const [channel, read, write] of [
    [
      'setTranslationProviders',
      () => store.get('translationProviders'),
      (providers) => store.set('translationProviders', providers),
    ],
    ['setAsrProviders', getAsrProviders, setAsrProviders],
    ['setTtsProviders', getTtsProviders, setTtsProviders],
  ] as const) {
    ipcMain.handle(channel, (_event, request) =>
      saveProviderList(request, read, write),
    );
  }

  // Provider handlers
  ipcMain.on('setTranslationProviders', async (event, providers) => {
    try {
      assertProviderList(providers);
      store.set('translationProviders', providers);
    } catch {
      logMessage('Legacy translation provider save failed', 'error');
    }
  });

  ipcMain.handle('getTranslationProviders', async () => {
    return getAndInitializeProviders();
  });
  ipcMain.handle('setDefaultTranslationProvider', (_event, providerId) => {
    const providers = store.get('translationProviders');
    assertProviderList(providers);
    if (!providers.some((provider) => provider.id === providerId))
      throw new Error('PROVIDER_NOT_FOUND');
    store.set('userConfig', {
      ...store.get('userConfig'),
      translateProvider: providerId,
    });
    return { success: true };
  });

  ipcMain.handle('getProviderHealth', async () => {
    const translations = await getAndInitializeProviders();
    return [
      ...translations.map((provider) =>
        getProviderHealth('translation', provider),
      ),
      ...getAsrProviders().map((provider) =>
        getProviderHealth('asr', provider),
      ),
      ...getTtsProviders().map((provider) =>
        getProviderHealth('tts', provider),
      ),
    ].filter(Boolean);
  });

  // Cloud ASR (online speech recognition) provider instances: multi-instance, with credentials, no auto-init (defaults to empty list).
  ipcMain.on('setAsrProviders', async (event, providers) => {
    try {
      setAsrProviders(providers);
    } catch {
      logMessage('Legacy ASR provider save failed', 'error');
    }
  });

  ipcMain.handle('getAsrProviders', async () => {
    return getAsrProviders();
  });

  // Cloud ASR instance connectivity test: run in main process to avoid renderer CORS (aligned with testTranslation).
  ipcMain.handle('testAsrProvider', async (_event, provider) => {
    try {
      const result = await testAsrConnection(provider);
      recordProviderHealth('asr', provider, result.ok);
      return result;
    } catch (error) {
      recordProviderHealth('asr', provider, false);
      throw error;
    }
  });

  // Cloud TTS (dubbing) provider instances: semantics aligned with asrProviders.
  ipcMain.on('setTtsProviders', async (event, providers) => {
    try {
      setTtsProviders(providers);
    } catch {
      logMessage('Legacy TTS provider save failed', 'error');
    }
  });

  ipcMain.handle('getTtsProviders', async () => {
    return getTtsProviders();
  });

  // Cloud TTS instance connectivity test: synthesizes a short text phrase (no zero-cost probe).
  ipcMain.handle('testTtsProvider', async (_event, provider) => {
    try {
      const result = await testTtsConnection(provider);
      recordProviderHealth('tts', provider, result.ok);
      return result;
    } catch (error) {
      recordProviderHealth('tts', provider, false);
      throw error;
    }
  });

  // Fetch voice list online (voiceListMode types: ElevenLabs account voices / Azure region full list).
  ipcMain.handle('listTtsVoices', async (_event, provider) => {
    try {
      let voices: Array<{ id: string; name: string }>;
      if (provider?.type === TTS_ELEVENLABS) {
        voices = await listElevenLabsVoices(provider);
      } else if (provider?.type === TTS_AZURE_SPEECH) {
        voices = await listAzureVoices(provider);
      } else {
        return { ok: false, detail: `unsupported type: ${provider?.type}` };
      }
      return { ok: true, voices };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // User config handlers
  ipcMain.on('setUserConfig', async (_event, config) => {
    store.set('userConfig', omitTaskManuscript(config));
  });

  // Parameters changed by the user on the task page are recorded in real time as new task defaults ("last used"):
  // the renderer sends only changed keys, and we merge the patch into stored config without backfilling other keys;
  // missing factory defaults and subtitle effect presets are still overlaid on getUserConfig reads.
  // Per-task fields are dropped, and write errors are thrown directly to the caller (never swallowed).
  // Wizards, opening legacy projects, and read failures never reach this handler.
  ipcMain.handle('updateTaskDefaults', async (_event, patch) => {
    store.set(
      'userConfig',
      applyTaskDefaultsPatch(store.get('userConfig'), patch),
    );
    return { success: true };
  });

  ipcMain.handle('getUserConfig', async () => {
    const storedConfig = store.get('userConfig');
    const reusableConfig = omitTaskManuscript(storedConfig);
    if (
      storedConfig &&
      ('manuscriptPath' in storedConfig || 'manuscriptName' in storedConfig)
    ) {
      store.set('userConfig', reusableConfig);
    }
    const merged: Record<string, unknown> = {
      ...defaultUserConfig,
      ...reusableConfig,
    };
    // Default subtitle outcome preset: when omitted, lazily infer from existing knobs (new/default -> balanced;
    // legacy custom -> matching preset or custom, preserving behavior verbatim). Filled here rather than in store defaults
    // to avoid backfilling and overwriting legacy users' underlying knobs.
    if (merged.subtitleOutcome === undefined) {
      merged.subtitleOutcome = inferDisplayOutcome(
        merged,
        store.get('settings') as Record<string, unknown>,
      );
    }
    return merged;
  });

  // Settings handlers
  ipcMain.handle('setSettings', async (event, settings) => {
    const preSettings = store.get('settings');
    // Fallback guard for CJK paths (design D6-2): renderer path-picker validation is primary; this blocks bypass writes
    const { sanitized, rejectedKeys } = sanitizeStoragePathPatch(settings);
    if (rejectedKeys.length > 0) {
      logMessage(
        `Rejected storage path keys containing CJK characters: ${rejectedKeys.join(', ')}`,
        'warning',
      );
    }
    for (const key of [
      ...invalidVadSettings(sanitized),
      ...invalidEngineSettings(sanitized),
    ]) {
      delete sanitized[key];
      rejectedKeys.push(key);
    }
    if (Object.prototype.hasOwnProperty.call(sanitized, 'customLanguages')) {
      sanitized.customLanguages = sanitizeCustomLanguages(
        sanitized.customLanguages,
        supportedLanguage.map((language) => language.value),
      );
    }
    if (Object.prototype.hasOwnProperty.call(sanitized, 'selectedCudaDevice')) {
      sanitized.selectedCudaDevice = sanitizeSelectedCudaDevice(
        sanitized.selectedCudaDevice,
      );
    }
    // Remember the old root before settings switch the new-run destination.
    getRunStore().roots();
    const nextSettings = { ...preSettings, ...sanitized };
    store.set('settings', nextSettings);
    if (
      sanitized?.proxyMode !== undefined ||
      sanitized?.proxyUrl !== undefined ||
      sanitized?.proxyNoProxy !== undefined
    ) {
      applyProxyFromSettings();
    }
    if (sanitized?.preventSleepDuringTask !== undefined) {
      syncTaskPowerSaveBlocker();
    }
    // Determine whether to restart the Python runtime: compare CT2 model root and self-contained runtime root before/after write.
    // Comparing the runtime root separately matters: even with a separate CT2 override, changing storageRoot moves
    // py-engines to a new location, so we must stop processes in the old directory and release file handles first.
    const userDataPath = app.getPath('userData');
    const preCt2Root = resolveModelRoot('ct2', preSettings, userDataPath).path;
    const nextCt2Root = resolveModelRoot(
      'ct2',
      nextSettings,
      userDataPath,
    ).path;
    const preRuntimeRoot = resolvePyEnginesRoot(preSettings, userDataPath).path;
    const nextRuntimeRoot = resolvePyEnginesRoot(
      nextSettings,
      userDataPath,
    ).path;
    if (preCt2Root !== nextCt2Root || preRuntimeRoot !== nextRuntimeRoot) {
      await shutdownPythonRuntime();
      const changes = [
        preCt2Root !== nextCt2Root
          ? `models ${preCt2Root} -> ${nextCt2Root}`
          : '',
        preRuntimeRoot !== nextRuntimeRoot
          ? `runtime ${preRuntimeRoot} -> ${nextRuntimeRoot}`
          : '',
      ].filter(Boolean);
      logMessage(
        `faster-whisper storage changed (${changes.join('; ')}), python engine restarted`,
        'info',
      );
    }
    // Rebuild app menu after language switch
    if (
      typeof sanitized?.language === 'string' &&
      sanitized.language !== preSettings?.language
    ) {
      rebuildAppMenu(sanitized.language);
    }
    return { rejectedKeys };
  });

  ipcMain.handle('getSettings', async () => {
    return store.get('settings');
  });

  ipcMain.handle('restart-app', async () => {
    const settings = store.get('settings');
    applyCudaDeviceSelection(settings?.selectedCudaDevice);
    app.relaunch();
    setImmediate(() => app.quit());
    return { success: true };
  });

  // Log handlers (stored in daily JSONL files, see logStorage.ts)
  ipcMain.handle(
    'addLog',
    async (event, logEntry: Omit<LogEntry, 'timestamp'>) => {
      const newLog: LogEntry = {
        ...logEntry,
        timestamp: Date.now(),
      };
      appendLog(newLog);
      event.sender.send('newLog', newLog);
    },
  );

  ipcMain.handle('getLogs', async (_event, query?: LogQuery) => {
    return queryLogs(query || {});
  });

  ipcMain.handle('getLogDates', async () => {
    return listLogDates();
  });

  ipcMain.handle('clearLogs', async (_event, projectId?: string) => {
    await clearLogs(projectId);
    return true;
  });

  // Clear config
  ipcMain.handle('clearConfig', async () => {
    store.clear();
    return true;
  });

  // Config import and export
  ipcMain.handle('exportConfig', async (_event, password: string) => {
    return exportConfig(password);
  });

  ipcMain.handle('importConfig', async (_event, password: string) => {
    return importConfig(password);
  });
}
