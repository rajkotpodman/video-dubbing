import { app } from 'electron';
import path from 'path';
import { isAppleSilicon } from './utils';
import { BrowserWindow, DownloadItem } from 'electron';
import decompress from 'decompress';
import fs from 'fs-extra';
import { store, logMessage } from './storeManager';
import { resolveModelRoot } from './storagePaths';
import { getEffectivePlatform } from './cudaUtils';
import { loadBestAddon } from './addonLoader';
import { getHfHost } from './config/downloadConfig';
import type { GpuMode, MacAccelMode } from '../../types/addon';

export const getPath = (key?: string) => {
  const userDataPath = app.getPath('userData');
  // Resolution chain: per-model override > unified storage root > userData default (storagePaths.ts)
  const modelsPath = resolveModelRoot(
    'ggml',
    store.get('settings'),
    userDataPath,
  ).path;
  if (!fs.existsSync(modelsPath)) {
    fs.mkdirSync(modelsPath, { recursive: true });
  }
  const res = {
    userDataPath,
    modelsPath,
  };
  if (key) return res[key];
  return res;
};

export const getModelsInstalled = () => {
  const modelsPath = getPath('modelsPath');
  try {
    const models = fs
      .readdirSync(modelsPath)
      ?.filter((file) => file.startsWith('ggml-') && file.endsWith('.bin'));
    return models.map((model) =>
      model.replace('ggml-', '').replace('.bin', ''),
    );
  } catch (e) {
    return [];
  }
};

export const deleteModel = async (model) => {
  const modelsPath = getPath('modelsPath');
  const modelPath = path.join(modelsPath, `ggml-${model}.bin`);
  const coreMLModelPath = path.join(
    modelsPath,
    `ggml-${model}-encoder.mlmodelc`,
  );

  return new Promise((resolve, reject) => {
    try {
      if (fs.existsSync(modelPath)) {
        fs.unlinkSync(modelPath);
      }
      if (fs.existsSync(coreMLModelPath)) {
        fs.removeSync(coreMLModelPath); // Recursively delete directory
      }
      resolve('ok');
    } catch (error) {
      console.error('Failed to delete model:', error);
      reject(error);
    }
  });
};

export const downloadModelSync = async (
  model: string,
  source: string,
  onProcess: (progress: number, message: string) => void,
  needsCoreML = true,
) => {
  const modelsPath = getPath('modelsPath');
  const modelPath = path.join(modelsPath, `ggml-${model}.bin`);
  const coreMLModelPath = path.join(
    modelsPath,
    `ggml-${model}-encoder.mlmodelc`,
  );

  // Check if the model file already exists
  if (fs.existsSync(modelPath)) {
    // Return immediately if CoreML is not needed, not on Apple Silicon, or CoreML files already exist
    if (!needsCoreML || !isAppleSilicon() || fs.existsSync(coreMLModelPath)) {
      return;
    }
  }

  const baseUrl = `${getHfHost(source)}/ggerganov/whisper.cpp/resolve/main`;
  const url = `${baseUrl}/ggml-${model}.bin`;

  // Only download CoreML model when CoreML is needed and running on Apple Silicon
  const needDownloadCoreML = needsCoreML && isAppleSilicon();
  const coreMLUrl = needDownloadCoreML
    ? `${baseUrl}/ggml-${model}-encoder.mlmodelc.zip`
    : '';

  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({ show: false });
    let downloadCount = 0;
    const totalDownloads = needDownloadCoreML ? 2 : 1;
    let totalBytes = { normal: 0, coreML: 0 };
    let receivedBytes = { normal: 0, coreML: 0 };

    const willDownloadHandler = (event, item: DownloadItem) => {
      const isCoreML = item.getFilename().includes('-encoder.mlmodelc');

      // Check if the download item belongs to the current model
      if (!item.getFilename().includes(`ggml-${model}`)) {
        return; // Ignore mismatched download items
      }

      // Cancel download if it is a CoreML file but CoreML download is not needed
      if (isCoreML && !needDownloadCoreML) {
        item.cancel();
        return;
      }

      const savePath = isCoreML
        ? path.join(modelsPath, `ggml-${model}-encoder.mlmodelc.zip`)
        : modelPath;
      item.setSavePath(savePath);

      const type = isCoreML ? 'coreML' : 'normal';
      totalBytes[type] = item.getTotalBytes();

      item.on('updated', (event, state) => {
        if (state === 'progressing' && !item.isPaused()) {
          receivedBytes[type] = item.getReceivedBytes();
          const totalProgress =
            (receivedBytes.normal + receivedBytes.coreML) /
            (totalBytes.normal + totalBytes.coreML);
          const percent = totalProgress * 100;
          onProcess(totalProgress, `${percent.toFixed(2)}%`);
        }
      });

      item.once('done', async (event, state) => {
        if (state === 'completed') {
          downloadCount++;

          if (isCoreML) {
            try {
              const zipPath = path.join(
                modelsPath,
                `ggml-${model}-encoder.mlmodelc.zip`,
              );
              await decompress(zipPath, modelsPath);
              fs.unlinkSync(zipPath); // Delete zip file
              onProcess(1, `Core ML ${model} extraction complete`);
            } catch (error) {
              console.error('Failed to extract Core ML model:', error);
              reject(new Error(`Failed to extract Core ML model: ${error.message}`));
            }
          }

          if (downloadCount === totalDownloads) {
            onProcess(1, `${model} download complete`);
            cleanup();
            resolve(1);
          }
        } else {
          cleanup();
          reject(new Error(`${model} download error: ${state}`));
        }
      });
    };

    const cleanup = () => {
      win.webContents.session.removeListener(
        'will-download',
        willDownloadHandler,
      );
      win.destroy();
    };

    win.webContents.session.on('will-download', willDownloadHandler);
    win.webContents.downloadURL(url);

    // Only download CoreML model when needed
    if (needDownloadCoreML) {
      win.webContents.downloadURL(coreMLUrl);
    }
  });
};

export const reinstallWhisper = async () => {
  const whisperPath = getPath('whisperPath');

  // Remove existing whisper.cpp directory
  try {
    await fs.remove(whisperPath);
    return true;
  } catch (error) {
    console.error('Failed to delete whisper.cpp directory:', error);
    throw new Error('Failed to delete whisper.cpp directory');
  }
};

// Check whether the model is a quantized model
export const isQuantizedModel = (model) => {
  return model.includes('-q5_') || model.includes('-q8_');
};

/**
 * Validate .mlmodelc directory integrity (interrupted downloads/extractions or force-quits leave partial directories,
 * and passing a partial model to CoreML can hang indefinitely — see issue #381).
 * Compiled artifacts must contain root coremldata.bin + weights (mlprogram: model.mil + weights/weight.bin;
 * legacy espresso: model.espresso.net/.weights).
 */
export function isValidMlmodelc(dirPath: string): boolean {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    if (!fs.existsSync(path.join(dirPath, 'coremldata.bin'))) return false;
    const hasMlProgram =
      fs.existsSync(path.join(dirPath, 'model.mil')) &&
      fs.existsSync(path.join(dirPath, 'weights', 'weight.bin'));
    const hasEspresso =
      fs.existsSync(path.join(dirPath, 'model.espresso.net')) &&
      fs.existsSync(path.join(dirPath, 'model.espresso.weights'));
    return hasMlProgram || hasEspresso;
  } catch {
    return false;
  }
}

// Check whether the encoder model exists and is complete (treat incomplete directory as missing and fall back to Metal to avoid CoreML load hang)
export const hasEncoderModel = (model) => {
  const encoderModelPath = path.join(
    getPath('modelsPath'),
    `ggml-${model}-encoder.mlmodelc`,
  );
  if (!fs.existsSync(encoderModelPath)) return false;
  if (!isValidMlmodelc(encoderModelPath)) {
    logMessage(
      `CoreML encoder for ${model} is incomplete/corrupted (${encoderModelPath}), falling back to Metal. Re-download the model to restore CoreML.`,
      'warning',
    );
    return false;
  }
  return true;
};

/**
 * Load the Whisper addon suitable for the current system
 *
 * See addonLoader.resolveCandidates for actual selection and fallback chain;
 * this only assembles LoadContext (gpuMode + CoreML availability).
 * Explicitly skips CoreML candidates when macAccelMode=metal (selected by user in Engine Management).
 */
export async function loadWhisperAddon(model: string) {
  const settings = store.get('settings');
  const gpuMode: GpuMode = settings?.gpuMode || 'auto';
  const macAccelMode: MacAccelMode = settings?.macAccelMode || 'auto';
  const coremlEligible =
    getEffectivePlatform() === 'darwin' &&
    isAppleSilicon() &&
    macAccelMode !== 'metal' &&
    hasEncoderModel(model);

  return loadBestAddon({ gpuMode, coremlEligible });
}
