import { cleanTaskStorage } from './taskRuns/storageRuntime';
import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
import { app, BrowserWindow, dialog, shell } from 'electron';
import os from 'os';
import { randomUUID } from 'crypto';
import { getModelsInstalled, getPath, deleteModel } from './whisper';
import {
  getFasterWhisperModelsInstalled,
  getFasterWhisperModelsPath,
  getCt2ModelCacheDir,
} from './modelCatalog';
import {
  validateModelLayout,
  validateCt2ModelSnapshot,
  CT2_REQUIRED_FILES,
  CT2_IMPORT_SNAPSHOT_REV,
} from './modelImport';
import { commitStagedDirectory } from './download/atomicDirectoryInstall';
import {
  isRuntimeInstalled,
  readEngineManifest,
  getEngineDownloadUrl,
  normalizePyEngineVariant,
  getEngineDir,
  getRuntimePythonPath,
  getEngineSitePackages,
  getEngineMainPy,
  getPyEnginesRoot,
} from './pythonRuntime/paths';
import { getHfHost, getModelScopeBase } from './config/downloadConfig';
import type { EngineStatus, PyEngineVariant } from '../../types/engine';
import { getModelDownloader } from './modelDownloader';
import {
  getCt2ProgressKey,
  getFasterWhisperModelDownloader,
  deleteCt2Model,
  getCt2DeleteTargets,
} from './fasterWhisperModelDownloader';
import {
  getFunasrModelDownloader,
  getFunasrProgressKey,
} from './funasrModelDownloader';
import {
  FUNASR_MODELS,
  FunasrModelId,
  isFunasrModelInstalled,
  isFunasrVadInstalled,
  isFunasrReady,
  deleteFunasrModel,
  getInstalledFunasrAsrModels,
  getFunasrModelsRoot,
} from './funasrModelCatalog';
import {
  getQwenModelDownloader,
  getQwenProgressKey,
} from './qwenModelDownloader';
import {
  QWEN_MODELS,
  QwenModelId,
  QWEN_DEFAULT_MODEL_ID,
  QwenModelSource,
  isQwenModelInstalled,
  isQwenVadInstalled,
  isQwenReady,
  deleteQwenModel,
  getInstalledQwenModels,
  getQwenModelsRoot,
  getQwenArchiveUrl,
  getQwenSupportedSources,
  validateQwenModelLayout,
} from './qwenModelCatalog';
import {
  getFireRedModelDownloader,
  getFireRedProgressKey,
} from './fireRedModelDownloader';
import {
  FIRERED_MODELS,
  FireRedModelId,
  FIRERED_DEFAULT_MODEL_ID,
  FireRedModelSource,
  isFireRedModelInstalled,
  isFireRedVadInstalled,
  isFireRedReady,
  deleteFireRedModel,
  getInstalledFireRedModels,
  getFireRedModelsRoot,
  getFireRedArchiveUrl,
} from './fireRedModelCatalog';
import {
  getParakeetModelDownloader,
  getParakeetProgressKey,
} from './parakeetModelDownloader';
import {
  PARAKEET_MODELS,
  ParakeetModelId,
  PARAKEET_DEFAULT_MODEL_ID,
  ParakeetModelSource,
  isParakeetModelInstalled,
  isParakeetVadInstalled,
  isParakeetReady,
  deleteParakeetModel,
  getInstalledParakeetModels,
  getParakeetModelsRoot,
  getParakeetArchiveUrl,
} from './parakeetModelCatalog';
import { getTtsModelDownloader, getTtsProgressKey } from './ttsModelDownloader';
import {
  TTS_MODELS,
  TtsModelId,
  TTS_DEFAULT_MODEL_ID,
  TtsModelSource,
  isTtsModelInstalled,
  deleteTtsModel,
  getTtsModelsRoot,
  getTtsArchiveUrl,
} from './ttsModelCatalog';
import { shutdownPythonRuntime } from './pythonRuntime';
import { isSherpaLibInstalled } from './sherpaOnnx/sherpaLibPaths';
import { getSherpaAsrRuntime } from './sherpaOnnx/sherpaFunasrRuntime';
import { getSherpaTtsRuntime } from './sherpaOnnx/ttsRuntime';
import fse from 'fs-extra';
import path from 'path';
import { getTempDir } from './fileUtils';
import { logMessage, store } from './storeManager';
import { resolveModelRoot, type StorageKind } from './storagePaths';
import { testTranslation } from '../translate';
import { recordProviderHealth } from './providerHealth';
import { getBuildInfo } from './buildInfo';
import { getSpeakerDiarizationModelDownloader } from './speakerDiarization/modelDownloader';
import {
  SPEAKER_DIARIZATION_EMBEDDING_FILE,
  SPEAKER_DIARIZATION_PROGRESS_KEY,
  type SpeakerDiarizationModelSource,
  deleteSpeakerDiarizationModel,
  getSpeakerDiarizationModelDir,
  getSpeakerDiarizationModelsRoot,
  isSpeakerDiarizationModelInstalled,
  validateSpeakerDiarizationModelDir,
} from './speakerDiarization/modelCatalog';
import { getSpeakerDiarizationRuntime } from './speakerDiarization/runtime';

let downloadingModels = new Set<string>();
export function isModelDownloadBusy() {
  return downloadingModels.size > 0;
}
let quickDownloadOwner: { senderId: number; requestId: string } | null = null;

/** Engine types that support folder import (builtin uses single-file import and is excluded). */
type FolderImportEngine =
  | 'funasr'
  | 'qwen'
  | 'fireRedAsr'
  | 'parakeet'
  | 'fasterWhisper'
  | 'tts'
  | 'speakerDiarization';

interface ImportPlan {
  /** Required files for the target model (relative to source/destination directory), used for pre/post-import layout validation. */
  requiredFiles: string[];
  /** Copy destination (absolute path). */
  destDir: string;
  /** Engine-specific extra content validation; defaults to checking requiredFiles only. */
  validate?: (dir: string) => { ok: boolean; missing: string[] };
}

function validateImportLayout(
  plan: ImportPlan,
  dir: string,
): { ok: boolean; missing: string[] } {
  return plan.validate
    ? plan.validate(dir)
    : validateModelLayout(dir, plan.requiredFiles);
}

/**
 * Resolve the validation set and destination for "Import from Folder" (disambiguated by engine + model slot).
 * - sherpa ASR engines: placed in `<engine root>/<dirName>`, validation set from catalog requiredFiles;
 * - fasterWhisper: placed in a synthetic snapshot directory so resolveCt2ModelSnapshotDir hits, validated against key CT2 files;
 *   placed under `<modelsPath>/hub/` consistently with downloads, avoiding new models--* directly under the user's model root (#519).
 * Returns null if the model id is invalid or missing.
 */
function resolveImportPlan(
  engine: FolderImportEngine,
  modelId: string | undefined,
): ImportPlan | null {
  if (engine === 'funasr') {
    const id = modelId as FunasrModelId | undefined;
    if (!id || !FUNASR_MODELS[id]) return null;
    return {
      requiredFiles: FUNASR_MODELS[id].requiredFiles,
      destDir: path.join(getFunasrModelsRoot(), FUNASR_MODELS[id].dirName),
    };
  }
  if (engine === 'qwen') {
    const id = (modelId as QwenModelId) || QWEN_DEFAULT_MODEL_ID;
    if (!QWEN_MODELS[id]) return null;
    return {
      requiredFiles: QWEN_MODELS[id].requiredFiles,
      destDir: path.join(getQwenModelsRoot(), QWEN_MODELS[id].dirName),
      validate: (dir) => validateQwenModelLayout(id, dir),
    };
  }
  if (engine === 'fireRedAsr') {
    const id = (modelId as FireRedModelId) || FIRERED_DEFAULT_MODEL_ID;
    if (!FIRERED_MODELS[id]) return null;
    return {
      requiredFiles: FIRERED_MODELS[id].requiredFiles,
      destDir: path.join(getFireRedModelsRoot(), FIRERED_MODELS[id].dirName),
    };
  }
  if (engine === 'parakeet') {
    const id = (modelId as ParakeetModelId) || PARAKEET_DEFAULT_MODEL_ID;
    if (!PARAKEET_MODELS[id]) return null;
    return {
      requiredFiles: PARAKEET_MODELS[id].requiredFiles,
      destDir: path.join(getParakeetModelsRoot(), PARAKEET_MODELS[id].dirName),
    };
  }
  if (engine === 'fasterWhisper') {
    if (!modelId) return null;
    return {
      requiredFiles: CT2_REQUIRED_FILES,
      destDir: path.join(
        getCt2ModelCacheDir(modelId),
        'snapshots',
        CT2_IMPORT_SNAPSHOT_REV,
      ),
      validate: (dir) => {
        const result = validateCt2ModelSnapshot(dir);
        return { ok: result.ok, missing: result.issues };
      },
    };
  }
  if (engine === 'tts') {
    const id = (modelId as TtsModelId) || TTS_DEFAULT_MODEL_ID;
    if (!TTS_MODELS[id]) return null;
    return {
      requiredFiles: TTS_MODELS[id].requiredFiles,
      destDir: path.join(getTtsModelsRoot(), TTS_MODELS[id].dirName),
    };
  }
  if (engine === 'speakerDiarization') {
    return {
      requiredFiles: [
        path.join('pyannote', 'model.onnx'),
        SPEAKER_DIARIZATION_EMBEDDING_FILE,
      ],
      destDir: getSpeakerDiarizationModelDir(),
      validate: validateSpeakerDiarizationModelDir,
    };
  }
  return null;
}

export function setupSystemInfoManager(mainWindow: BrowserWindow) {
  const modelDownloader = getModelDownloader(mainWindow);
  const ct2ModelDownloader = getFasterWhisperModelDownloader(mainWindow);
  const funasrModelDownloader = getFunasrModelDownloader(mainWindow);
  const qwenModelDownloader = getQwenModelDownloader(mainWindow);
  const fireRedModelDownloader = getFireRedModelDownloader(mainWindow);
  const parakeetModelDownloader = getParakeetModelDownloader(mainWindow);
  const ttsModelDownloader = getTtsModelDownloader(mainWindow);
  const speakerDiarizationModelDownloader =
    getSpeakerDiarizationModelDownloader(mainWindow);

  ipcMain.handle('getSystemInfo', async () => {
    // faster-whisper self-contained runtime: on disk -> ready (with manifest version);
    // otherwise not_installed (downloadable from Resource Center). Runtime liveness check is deferred until actual transcription.
    const pythonEngineStatus: EngineStatus = isRuntimeInstalled(
      'faster-whisper',
    )
      ? {
          state: 'ready',
          version: readEngineManifest('faster-whisper')?.version,
        }
      : { state: 'not_installed' };
    // Source of each model directory (default / unified directory / custom), for engine page badges and restoring inheritance (design D8)
    const settingsSnapshot = store.get('settings');
    const userDataPath = app.getPath('userData');
    const sourceOf = (kind: StorageKind) =>
      resolveModelRoot(kind, settingsSnapshot, userDataPath).source;

    let logsDir = '';
    try {
      logsDir = app.getPath('logs');
    } catch {
      logsDir = path.join(userDataPath, 'logs');
    }

    const fasterWhisperDir = getEngineDir('faster-whisper');
    const fasterWhisperInstalled = isRuntimeInstalled('faster-whisper');
    const fasterWhisperManifest = readEngineManifest('faster-whisper');
    const fasterWhisperVariant = normalizePyEngineVariant(
      fasterWhisperManifest?.variant,
    );
    const isGpuVariantSupported =
      process.platform === 'win32' || process.platform === 'linux';

    const ttsModelsPath = resolveModelRoot(
      'tts',
      settingsSnapshot,
      userDataPath,
    ).path;
    const tempDir = getTempDir();
    const cpus = os.cpus() || [];

    return {
      modelsInstalled: getModelsInstalled(),
      modelsPath: getPath('modelsPath'),
      userDataPath,
      storageRoot: settingsSnapshot?.storageRoot?.trim() || '',
      modelPathSources: {
        ggml: sourceOf('ggml'),
        ct2: sourceOf('ct2'),
        funasr: sourceOf('funasr'),
        qwen: sourceOf('qwen'),
        firered: sourceOf('firered'),
        parakeet: sourceOf('parakeet'),
      },
      downloadingModels: Array.from(downloadingModels),
      buildInfo: getBuildInfo(),
      totalMemoryGB: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
      fasterWhisperModelsInstalled: getFasterWhisperModelsInstalled(),
      fasterWhisperModelsPath: getFasterWhisperModelsPath(),
      pythonEngineStatus,
      funasrEngineInstalled: isSherpaLibInstalled(),
      funasrVadInstalled: isFunasrVadInstalled(),
      funasrAsrModelsInstalled: getInstalledFunasrAsrModels(),
      funasrModelsPath: getFunasrModelsRoot(),
      qwenEngineInstalled: isSherpaLibInstalled(),
      qwenVadInstalled: isQwenVadInstalled(),
      qwenModelsInstalled: getInstalledQwenModels(),
      qwenModelsPath: getQwenModelsRoot(),
      fireRedEngineInstalled: isSherpaLibInstalled(),
      fireRedVadInstalled: isFireRedVadInstalled(),
      fireRedModelsInstalled: getInstalledFireRedModels(),
      fireRedModelsPath: getFireRedModelsRoot(),
      parakeetEngineInstalled: isSherpaLibInstalled(),
      parakeetVadInstalled: isParakeetVadInstalled(),
      parakeetModelsInstalled: getInstalledParakeetModels(),
      parakeetModelsPath: getParakeetModelsRoot(),
      speakerDiarizationModelInstalled: isSpeakerDiarizationModelInstalled(),
      speakerDiarizationRuntimeInstalled: isSherpaLibInstalled(),
      speakerDiarizationModelsPath: getSpeakerDiarizationModelsRoot(),
      // Enhanced topology structure for comprehensive reflection by AI assistant, automation tools, and troubleshooting
      storageTopology: {
        userData: userDataPath,
        storageRoot: settingsSnapshot?.storageRoot?.trim() || null,
        pyEnginesRoot: getPyEnginesRoot(),
        logsDir,
        tempDir,
        modelsDirs: {
          whisper: getPath('modelsPath'),
          fasterWhisper: getFasterWhisperModelsPath(),
          funasr: getFunasrModelsRoot(),
          qwen: getQwenModelsRoot(),
          firered: getFireRedModelsRoot(),
          parakeet: getParakeetModelsRoot(),
          speakerDiarization: getSpeakerDiarizationModelsRoot(),
          tts: ttsModelsPath,
        },
      },
      engineRuntimes: {
        fasterWhisper: {
          engineType: 'python-portable',
          engineDir: fasterWhisperDir,
          pythonExecutable: getRuntimePythonPath(fasterWhisperDir),
          sitePackages: getEngineSitePackages('faster-whisper'),
          mainScript: getEngineMainPy('faster-whisper'),
          installed: fasterWhisperInstalled,
          version: fasterWhisperManifest?.version || null,
          activeVariant: fasterWhisperVariant,
          supportedVariants: isGpuVariantSupported ? ['cpu', 'cuda'] : ['cpu'],
          requiresExternalPython: false,
          notes:
            'Isolated self-contained portable Python runtime. Does not depend on system Python. CUDA GPU acceleration is supported only on Windows and Linux with NVIDIA drivers. Inactive variants are parked locally in .parked/ for offline switching.',
        },
        sherpaOnnx: {
          engineType: 'sherpa-onnx-native',
          engines: ['funasr', 'qwen', 'firered', 'parakeet'],
          installed: isSherpaLibInstalled(),
          requiresExternalPython: false,
          notes:
            'Native C++ dynamic addon bindings via sherpa-onnx. Completely offline and requires no Python.',
        },
        whisperCpp: {
          engineType: 'whisper-cpp-native',
          requiresExternalPython: false,
          notes: 'Native C/C++ binary runtime loading GGML models.',
        },
      },
      hardwareEnvironment: {
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        totalMemoryGB: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
        freeMemoryGB: Math.round(os.freemem() / (1024 * 1024 * 1024)),
        cpuCount: cpus.length,
        cpuModel: cpus[0]?.model || 'unknown',
        gpuAcceleration:
          process.platform === 'darwin'
            ? 'Apple Silicon (Metal/CoreML acceleration available, NVIDIA CUDA not available on macOS)'
            : 'NVIDIA CUDA acceleration available for faster-whisper when NVIDIA GPU and driver are present; CPU fallback supported',
      },
      architectureNotes: {
        storageRule:
          'Settings storageRoot takes precedence over userData for all model, runtime, and temp directories. Modifying storageRoot changes where new files are saved and looked up, but does not move existing files automatically.',
        qualityRules:
          'Reading speed (CPS) calculates non-whitespace characters / duration. Standard reference thresholds are 8 CPS for Chinese and 20 CPS for English/other languages. A 15% tolerance buffer is applied before warning (Chinese warns at >9.2 CPS, English at >23.0 CPS).',
        pipelineStages:
          'Pipeline order: Media -> Extract Audio -> VAD Speech Detection -> ASR Transcription -> AI Refine/Segmentation -> Translation -> Dubbing -> Video Composition. ASR works completely offline with local engines. AI Refinement and Translation require a configured cloud or local LLM translation provider. Standard tasks pause at review gates for user proofreading before downstream steps.',
        troubleshootingTips: {
          downloadFailed:
            'Switch download source to mirror in Settings -> Advanced Download Sources, or configure a network proxy.',
          cudaOnMac:
            'macOS hardware does not have NVIDIA CUDA support; faster-whisper on macOS always runs in CPU mode with Apple Silicon optimizations.',
          modelMissingAfterPathChange:
            'If models disappeared after setting a unified storage root, either move existing model folders into the new storage directory or re-download them.',
        },
      },
    };
  });

  ipcMain.handle('deleteModel', async (event, modelName) => {
    await deleteModel(modelName?.toLowerCase());
    return true;
  });

  // Delete confirmation dialog preview: read-only, lists directories that deleteCt2Model will remove.
  ipcMain.handle('getCt2DeleteTargets', (_event, modelId) =>
    getCt2DeleteTargets(modelId),
  );

  ipcMain.handle('deleteCt2Model', async (_event, modelId) => {
    deleteCt2Model(modelId);
    await shutdownPythonRuntime();
    return true;
  });

  ipcMain.handle(
    'downloadModel',
    async (event, { model, source, needsCoreML, requestId }) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }

      downloadingModels.add(model);
      quickDownloadOwner =
        typeof requestId === 'string'
          ? { senderId: event.sender.id, requestId }
          : null;
      try {
        await modelDownloader.download(
          model?.toLowerCase(),
          source,
          needsCoreML,
        );
        downloadingModels.delete(model);
        return { success: true };
      } catch (error) {
        logMessage(`Model download error: ${error}`, 'error');
        downloadingModels.delete(model);
        return { success: false, error: String(error) };
      } finally {
        quickDownloadOwner = null;
      }
    },
  );

  ipcMain.handle('downloadCt2Model', async (_event, { model, source }) => {
    if (downloadingModels.size > 0) {
      return { success: false, error: 'anotherDownloadInProgress' };
    }

    const progressKey = getCt2ProgressKey(model);
    downloadingModels.add(progressKey);
    try {
      await ct2ModelDownloader.download(model, source || 'hf-mirror');
      downloadingModels.delete(progressKey);
      return { success: true };
    } catch (error) {
      logMessage(`CT2 model download error: ${error}`, 'error');
      downloadingModels.delete(progressKey);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle(
    'downloadFunasrModel',
    async (
      _event,
      { model, source }: { model: FunasrModelId; source?: string },
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      const progressKey = getFunasrProgressKey(model);
      downloadingModels.add(progressKey);
      try {
        await funasrModelDownloader.download(model, source || 'hf-mirror');
        downloadingModels.delete(progressKey);
        return { success: true };
      } catch (error) {
        logMessage(`funasr model download error: ${error}`, 'error');
        downloadingModels.delete(progressKey);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getFunasrModelStatus', async () => ({
    success: true,
    baseReady: isSherpaLibInstalled(),
    engineInstalled: isSherpaLibInstalled(),
    ready: isFunasrReady(),
    models: (Object.keys(FUNASR_MODELS) as FunasrModelId[]).map((id) => ({
      id,
      installed: isFunasrModelInstalled(id),
    })),
  }));

  ipcMain.handle(
    'deleteFunasrModel',
    async (_event, modelId: FunasrModelId) => {
      try {
        deleteFunasrModel(modelId);
        await shutdownPythonRuntime();
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'downloadQwenModel',
    async (
      _event,
      { model, source }: { model: QwenModelId; source?: QwenModelSource },
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      const progressKey = getQwenProgressKey(model);
      downloadingModels.add(progressKey);
      try {
        await qwenModelDownloader.download(model, source);
        downloadingModels.delete(progressKey);
        return { success: true };
      } catch (error) {
        logMessage(`qwen model download error: ${error}`, 'error');
        downloadingModels.delete(progressKey);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getQwenModelStatus', async () => ({
    success: true,
    engineInstalled: isSherpaLibInstalled(),
    vadInstalled: isQwenVadInstalled(),
    ready: isQwenReady(),
    models: (Object.keys(QWEN_MODELS) as QwenModelId[]).map((id) => ({
      id,
      installed: isQwenModelInstalled(id),
      sources: getQwenSupportedSources(id),
    })),
  }));

  ipcMain.handle('deleteQwenModel', async (_event, modelId: QwenModelId) => {
    try {
      // Qwen and funasr share the same sherpa worker: dispose the worker before deleting to prevent
      // rm failures on Windows caused by loaded large model files being locked (worker auto-rebuilds on next transcribe/prewarm).
      getSherpaAsrRuntime().dispose();
      deleteQwenModel(modelId);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle(
    'downloadSpeakerDiarizationModel',
    async (
      _event,
      { source }: { source?: SpeakerDiarizationModelSource } = {},
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      downloadingModels.add(SPEAKER_DIARIZATION_PROGRESS_KEY);
      try {
        await speakerDiarizationModelDownloader.download(source);
        downloadingModels.delete(SPEAKER_DIARIZATION_PROGRESS_KEY);
        return { success: true };
      } catch (error) {
        logMessage(
          `speaker diarization model download error: ${error}`,
          'error',
        );
        downloadingModels.delete(SPEAKER_DIARIZATION_PROGRESS_KEY);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getSpeakerDiarizationModelStatus', async () => ({
    success: true,
    installed: isSpeakerDiarizationModelInstalled(),
    runtimeInstalled: isSherpaLibInstalled(),
    modelsPath: getSpeakerDiarizationModelsRoot(),
  }));

  ipcMain.handle('deleteSpeakerDiarizationModel', async () => {
    try {
      getSpeakerDiarizationRuntime().dispose();
      deleteSpeakerDiarizationModel();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle(
    'downloadFireRedModel',
    async (
      _event,
      { model, source }: { model: FireRedModelId; source?: FireRedModelSource },
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      const progressKey = getFireRedProgressKey(model);
      downloadingModels.add(progressKey);
      try {
        await fireRedModelDownloader.download(model, source);
        downloadingModels.delete(progressKey);
        return { success: true };
      } catch (error) {
        logMessage(`firered model download error: ${error}`, 'error');
        downloadingModels.delete(progressKey);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getFireRedModelStatus', async () => ({
    success: true,
    engineInstalled: isSherpaLibInstalled(),
    vadInstalled: isFireRedVadInstalled(),
    ready: isFireRedReady(),
    models: (Object.keys(FIRERED_MODELS) as FireRedModelId[]).map((id) => ({
      id,
      installed: isFireRedModelInstalled(id),
    })),
  }));

  ipcMain.handle(
    'deleteFireRedModel',
    async (_event, modelId: FireRedModelId) => {
      try {
        // fireRed shares the same sherpa worker with funasr/qwen: dispose the worker before deleting to prevent
        // rm failures on Windows caused by loaded large model files being locked (worker auto-rebuilds on next transcribe/prewarm).
        getSherpaAsrRuntime().dispose();
        deleteFireRedModel(modelId);
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'downloadParakeetModel',
    async (
      _event,
      {
        model,
        source,
      }: {
        model: ParakeetModelId;
        source?: ParakeetModelSource;
      },
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      const progressKey = getParakeetProgressKey(model);
      downloadingModels.add(progressKey);
      try {
        await parakeetModelDownloader.download(model, source);
        downloadingModels.delete(progressKey);
        return { success: true };
      } catch (error) {
        logMessage(`parakeet model download error: ${error}`, 'error');
        downloadingModels.delete(progressKey);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getParakeetModelStatus', async () => ({
    success: true,
    engineInstalled: isSherpaLibInstalled(),
    vadInstalled: isParakeetVadInstalled(),
    ready: isParakeetReady(),
    models: (Object.keys(PARAKEET_MODELS) as ParakeetModelId[]).map((id) => ({
      id,
      installed: isParakeetModelInstalled(id),
    })),
  }));

  ipcMain.handle(
    'deleteParakeetModel',
    async (_event, modelId: ParakeetModelId) => {
      try {
        getSherpaAsrRuntime().dispose();
        deleteParakeetModel(modelId);
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'downloadTtsModel',
    async (
      _event,
      { model, source }: { model: TtsModelId; source?: TtsModelSource },
    ) => {
      if (downloadingModels.size > 0) {
        return { success: false, error: 'anotherDownloadInProgress' };
      }
      const progressKey = getTtsProgressKey(model);
      downloadingModels.add(progressKey);
      try {
        await ttsModelDownloader.download(model, source);
        downloadingModels.delete(progressKey);
        return { success: true };
      } catch (error) {
        logMessage(`tts model download error: ${error}`, 'error');
        downloadingModels.delete(progressKey);
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle('getTtsModelStatus', async () => ({
    success: true,
    engineInstalled: isSherpaLibInstalled(),
    models: (Object.keys(TTS_MODELS) as TtsModelId[]).map((id) => {
      const spec = TTS_MODELS[id];
      return {
        id,
        installed: isTtsModelInstalled(id),
        displayName: spec.displayName,
        languages: spec.languages,
        approxInstallBytes: spec.approxInstallBytes,
        sampleRate: spec.sampleRate,
        defaultVoiceId: spec.defaultVoiceId,
        voices: spec.voices,
        // Cloned models: voice pool = My Voices; renderer fetches from voiceClone:list accordingly.
        cloneOnly: spec.cloneOnly ?? false,
      };
    }),
  }));

  ipcMain.handle('deleteTtsModel', async (_event, modelId: TtsModelId) => {
    try {
      // TTS worker is separate from ASR worker: dispose its own instance before deletion to avoid Windows file locks.
      getSherpaTtsRuntime().dispose();
      deleteTtsModel(modelId);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // Dedicated to "Copy Download Link": resolves a copyable download/repo URL by engine domain + model + active mirror.
  // Reuses each catalog's existing URL builder so the renderer doesn't duplicate logic and drift from actual download URLs.
  // - funasr (per-file HF repo) / qwen & firered (per-file ModelScope) have no single direct link -> copy repo page URL;
  // - qwen & firered ghproxy/github sources are full archives -> copy tar.bz2 direct link;
  // - pyEngine is a platform runtime archive -> copy release asset direct link.
  ipcMain.handle(
    'resolveModelDownloadUrl',
    async (
      _event,
      {
        scope,
        modelId,
        source,
        variant,
      }: {
        scope: 'funasr' | 'qwen' | 'firered' | 'parakeet' | 'pyEngine' | 'tts';
        modelId?: string;
        source: string;
        variant?: PyEngineVariant;
      },
    ): Promise<{ success: boolean; url?: string; error?: string }> => {
      try {
        if (scope === 'funasr') {
          const spec = FUNASR_MODELS[modelId as FunasrModelId];
          if (!spec?.repo) return { success: false, error: 'noRepo' };
          return { success: true, url: `${getHfHost(source)}/${spec.repo}` };
        }
        if (scope === 'qwen') {
          const spec = QWEN_MODELS[modelId as QwenModelId];
          if (!spec) return { success: false, error: 'unknownModel' };
          if (source === 'modelscope') {
            return {
              success: true,
              url: `${getModelScopeBase()}/models/${spec.modelScopeRepo}`,
            };
          }
          const url = getQwenArchiveUrl(
            spec,
            source === 'github' ? 'github' : 'ghproxy',
          );
          return url
            ? { success: true, url }
            : { success: false, error: 'sourceUnavailable' };
        }
        if (scope === 'firered') {
          const spec = FIRERED_MODELS[modelId as FireRedModelId];
          if (!spec) return { success: false, error: 'unknownModel' };
          if (source === 'modelscope') {
            return {
              success: true,
              url: `${getModelScopeBase()}/models/${spec.modelScopeRepo}`,
            };
          }
          return {
            success: true,
            url: getFireRedArchiveUrl(
              spec,
              source === 'github' ? 'github' : 'ghproxy',
            ),
          };
        }
        if (scope === 'parakeet') {
          const spec = PARAKEET_MODELS[modelId as ParakeetModelId];
          if (!spec) return { success: false, error: 'unknownModel' };
          return {
            success: true,
            url: getParakeetArchiveUrl(
              spec,
              source === 'github' ? 'github' : 'ghproxy',
            ),
          };
        }
        if (scope === 'pyEngine') {
          const s =
            source === 'github' || source === 'gitcode' ? source : 'ghproxy';
          return {
            success: true,
            url: getEngineDownloadUrl(
              s,
              'faster-whisper',
              normalizePyEngineVariant(variant),
            ),
          };
        }
        if (scope === 'tts') {
          const spec = TTS_MODELS[modelId as TtsModelId];
          if (!spec) return { success: false, error: 'unknownModel' };
          return {
            success: true,
            url: getTtsArchiveUrl(
              spec,
              source === 'github' ? 'github' : 'ghproxy',
            ),
          };
        }
        return { success: false, error: 'unknownScope' };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'cancelModelDownload',
    async (event, request?: { requestId?: string }) => {
      // Quick-install cancellation must never abort another window's download.
      if (request?.requestId) {
        if (
          quickDownloadOwner?.senderId === event.sender.id &&
          quickDownloadOwner.requestId === request.requestId
        )
          modelDownloader.cancel();
        return true;
      }
      modelDownloader.cancel();
      ct2ModelDownloader.cancel();
      funasrModelDownloader.cancel();
      qwenModelDownloader.cancel();
      fireRedModelDownloader.cancel();
      ttsModelDownloader.cancel();
      speakerDiarizationModelDownloader.cancel();
      // Wait for the current Parakeet session to actually exit and finish finally cleanup, preventing
      // an old task from clearing the new task's progress key/mutex state when retrying immediately after cancel.
      await parakeetModelDownloader.cancel();
      // Do not clear download locks prematurely: each download session removes its key after responding to abort and exiting.
      // Otherwise the UI could start a new task immediately, causing the old async chain to reuse the new controller or interleave progress/files.
      return true;
    },
  );

  ipcMain.handle(
    'importModel',
    async (
      _event,
      options?: {
        engine?: 'builtin' | FolderImportEngine;
        modelId?: string;
        sourcePath?: string;
      },
    ) => {
      const engine = options?.engine;

      // builtin (default/no args): keep single-file import (.bin / .mlmodelc -> builtin models directory)
      if (!engine || engine === 'builtin') {
        const result = options?.sourcePath
          ? { canceled: false, filePaths: [options.sourcePath] }
          : await dialog.showOpenDialog(dialogWindow(mainWindow), {
              properties: ['openFile'],
              filters: [
                { name: 'Model Files', extensions: ['bin', 'mlmodelc'] },
              ],
            });

        if (!result.canceled && result.filePaths.length > 0) {
          const sourcePath = result.filePaths[0];
          const fileName = path.basename(sourcePath);
          const destPath = path.join(getPath('modelsPath'), fileName);

          try {
            await fse.copy(sourcePath, destPath);
            return { success: true };
          } catch (error) {
            console.error('Failed to import model:', error);
            return { success: false, error: String(error) };
          }
        }

        return { success: false, canceled: true };
      }

      // Other engines: import from local folder into the specified model slot
      const plan = resolveImportPlan(engine, options?.modelId);
      if (!plan) {
        return { success: false, reason: 'invalid-model' };
      }

      const picked = options?.sourcePath
        ? { canceled: false, filePaths: [options.sourcePath] }
        : await dialog.showOpenDialog(dialogWindow(mainWindow), {
            properties: ['openDirectory'],
          });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { success: false, canceled: true };
      }
      const srcDir = picked.filePaths[0];

      // Validate layout before importing: reject immediately if key files are missing without writing to disk
      const pre = validateImportLayout(plan, srcDir);
      if (!pre.ok) {
        return {
          success: false,
          reason: 'invalid-layout',
          missing: pre.missing,
        };
      }

      const transactionId = randomUUID();
      const stagedDir = `${plan.destDir}.import-${transactionId}`;
      const backupDir = `${plan.destDir}.backup-${transactionId}`;
      try {
        // Copy to staging in the same parent directory and re-validate first; existing model is untouched on failure.
        await fse.copy(srcDir, stagedDir, { overwrite: true });
        const post = validateImportLayout(plan, stagedDir);
        if (!post.ok) {
          return {
            success: false,
            reason: 'invalid-layout',
            missing: post.missing,
          };
        }

        // Dispose worker and atomically swap only after staging is complete; restore old directory automatically if commit fails.
        if (engine === 'tts') {
          getSherpaTtsRuntime().dispose();
        } else if (engine === 'speakerDiarization') {
          getSpeakerDiarizationRuntime().dispose();
        } else if (engine !== 'fasterWhisper') {
          getSherpaAsrRuntime().dispose();
        }
        await commitStagedDirectory({
          stagedDir,
          destDir: plan.destDir,
          backupDir,
          onCleanupWarning: (message) => logMessage(message, 'warning'),
        });
        return { success: true };
      } catch (error) {
        logMessage(`import model error: ${error}`, 'error');
        return { success: false, error: String(error) };
      } finally {
        // After a successful commit, staging has been renamed; on failure, clean up new contents. Backup is not deleted here,
        // because in an extreme rollback failure it is the only copy of the user's old model.
        await fse.remove(stagedDir).catch(() => {});
      }
    },
  );

  ipcMain.handle(
    'openModelsFolder',
    async (
      _event,
      options?: {
        pathType?:
          | 'ggml'
          | 'ct2'
          | 'funasr'
          | 'qwen'
          | 'firered'
          | 'parakeet'
          | 'tts'
          | 'speakerDiarization';
      },
    ) => {
      const modelsPath =
        options?.pathType === 'ct2'
          ? getFasterWhisperModelsPath()
          : options?.pathType === 'funasr'
            ? getFunasrModelsRoot()
            : options?.pathType === 'qwen'
              ? getQwenModelsRoot()
              : options?.pathType === 'firered'
                ? getFireRedModelsRoot()
                : options?.pathType === 'parakeet'
                  ? getParakeetModelsRoot()
                  : options?.pathType === 'tts'
                    ? getTtsModelsRoot()
                    : options?.pathType === 'speakerDiarization'
                      ? getSpeakerDiarizationModelsRoot()
                      : (getPath('modelsPath') as string);
      try {
        await fse.ensureDir(modelsPath);
        const err = await shell.openPath(modelsPath);
        if (err) {
          return { success: false, error: err };
        }
        return { success: true };
      } catch (error) {
        logMessage(`Failed to open models folder: ${error}`, 'error');
        return { success: false, error: String(error) };
      }
    },
  );

  // Get temporary directory path
  ipcMain.handle('getTempDir', async () => {
    return getTempDir();
  });

  // Open any local directory (used by "Open old directory" in storage path change dialog; errors instead of creating if missing)
  ipcMain.handle(
    'openDirectoryPath',
    async (_event, options?: { path?: string }) => {
      const target = (options?.path || '').trim();
      if (!target || !fse.existsSync(target)) {
        return { success: false, error: 'directory not found' };
      }
      const err = await shell.openPath(target);
      return err ? { success: false, error: err } : { success: true };
    },
  );

  // Open unified storage root directory (opens userData default base if not configured)
  ipcMain.handle('openStorageRoot', async () => {
    const root =
      (store.get('settings')?.storageRoot || '').trim() ||
      app.getPath('userData');
    try {
      await fse.ensureDir(root);
      const err = await shell.openPath(root);
      if (err) {
        return { success: false, error: err };
      }
      return { success: true };
    } catch (error) {
      logMessage(`Failed to open storage root: ${error}`, 'error');
      return { success: false, error: String(error) };
    }
  });

  // Clear cache
  ipcMain.handle('clearCache', async () => {
    try {
      const taskCleanup = await cleanTaskStorage();
      if (taskCleanup.errors.length)
        throw new Error(taskCleanup.errors.join('; '));
      const tempDir = getTempDir();
      const files = await fse.readdir(tempDir);

      // Delete temporary audio/subtitle cache and subtitle save backups while keeping directory structure
      for (const file of files) {
        if (
          file.endsWith('.wav') ||
          file.endsWith('.srt') ||
          file.endsWith('.bak')
        ) {
          const filePath = path.join(tempDir, file);
          await fse.unlink(filePath);
          logMessage(`Deleted cache file: ${filePath}`, 'info');
        }
      }

      return true;
    } catch (error) {
      logMessage(`Failed to clear cache: ${error}`, 'error');
      return false;
    }
  });

  ipcMain.handle('testTranslation', async (_, args) => {
    const { provider, sourceLanguage, targetLanguage } = args;
    try {
      const result = await testTranslation(
        provider,
        sourceLanguage,
        targetLanguage,
      );
      recordProviderHealth(
        'translation',
        provider,
        Boolean(result?.translation),
      );
      return result;
    } catch (error) {
      recordProviderHealth('translation', provider, false);
      throw error;
    }
  });
}
