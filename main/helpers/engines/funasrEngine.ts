import fs from 'fs';
import path from 'path';
import type { EngineStatus } from '../../../types/engine';
import {
  getFunasrModelDir,
  getFunasrVadModelPath,
  isFunasrReady,
  getInstalledFunasrAsrModels,
  resolveFunasrAsrSelection,
} from '../funasrModelCatalog';
import { isSherpaLibInstalled } from '../sherpaOnnx/sherpaLibPaths';
import { getSherpaLibStatus } from '../sherpaOnnx/sherpaLibManager';
import {
  getSherpaFunasrRuntime,
  type SherpaModelRequest,
} from '../sherpaOnnx/sherpaFunasrRuntime';
import { formatSrtContent } from '../fileUtils';
import { logMessage, store } from '../storeManager';
import { getTaskContext, TaskCancelledError } from '../taskContext';
import {
  subtitleCueFromSegment,
  trimSubtitleTrailingSilence,
} from '../subtitleTiming';
import { resplitSubtitleCues } from '../subtitleSegmentation';
import { buildFunasrParams } from './funasrParams';
import { resolveEffectiveSettings } from './outcomePresets';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';

/** Set of in-flight transcription IDs: multiple tasks may exist concurrently (queued + running), so cancellation must target specific IDs. */
const activeTranscribeIds = new Set<string>();

type FunasrAsrSelection = NonNullable<
  ReturnType<typeof resolveFunasrAsrSelection>
>;

/** Build worker model request (excluding audio_file). Shared by transcribe and prewarm so cache keys match. */
function buildModelRequest(
  selection: FunasrAsrSelection,
  settings: Record<string, unknown>,
  sourceLanguage?: string,
): SherpaModelRequest {
  const asrDir = getFunasrModelDir(selection.id);
  return {
    asrModel: path.join(asrDir, 'model.int8.onnx'),
    tokens: path.join(asrDir, 'tokens.txt'),
    vadModel: getFunasrVadModelPath(),
    modelType: selection.modelType,
    params: buildFunasrParams(settings, sourceLanguage),
  };
}

/**
 * Batch prewarm: while audio is being extracted, have the worker preload the selected ASR/VAD models and populate the recognizer cache
 * so the first transcribe hits cache directly. Model loading runs on the worker thread without blocking the main/UI thread. Failures are non-fatal.
 */
function prewarmFunasr(formData: Record<string, unknown>): void {
  try {
    if (!isSherpaLibInstalled() || !isFunasrReady()) return;
    const installedAsr = getInstalledFunasrAsrModels();
    const selection = resolveFunasrAsrSelection(
      (formData as { model?: string })?.model,
      installedAsr,
    );
    if (!selection) return;
    const { sourceLanguage } = formData as { sourceLanguage?: string };
    // Derive VAD sensitivity from the same source as transcribe to ensure prewarm and actual transcription use matching VAD configs.
    const settings = resolveEffectiveSettings(
      formData,
      store.get('settings') as Record<string, unknown>,
    );
    getSherpaFunasrRuntime().prewarm(
      buildModelRequest(selection, settings, sourceLanguage),
    );
    logMessage('funasr (sherpa) prewarm started', 'info');
  } catch (error) {
    logMessage(`funasr prewarm error (non-fatal): ${error}`, 'warning');
  }
}

/**
 * Generate subtitles using the sherpa-onnx Node native addon (worker thread).
 * Cancellation follows the same AbortSignal pattern as faster-whisper: triggering the signal notifies the worker to cancel segment by segment.
 */
async function transcribeFunasr(ctx: TranscribeContext): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const { tempAudioFile, srtFile } = file;
  const { sourceLanguage } = formData as { sourceLanguage?: string };
  // Per-task runtime derivation (subtitle outcome preset -> VAD sensitivity), without writing back to global settings.
  const settings = resolveEffectiveSettings(
    formData,
    store.get('settings') as Record<string, unknown>,
  );

  if (!isSherpaLibInstalled()) {
    throw new Error(
      'sherpa runtime not installed. Download it from Resource Hub > Engines.',
    );
  }
  if (!isFunasrReady()) {
    throw new Error(
      'funasr models not installed. Download SenseVoice/Paraformer + silero-VAD from Resource Hub > Models.',
    );
  }

  const installedAsr = getInstalledFunasrAsrModels();
  const selection = resolveFunasrAsrSelection(
    (formData as { model?: string })?.model,
    installedAsr,
  );
  if (!selection) {
    throw new Error(
      'funasr ASR model not installed. Download SenseVoice or Paraformer from Resource Hub > Models.',
    );
  }

  const model = buildModelRequest(selection, settings, sourceLanguage);
  logMessage(`funasr(sherpa) model: ${JSON.stringify(model)}`, 'info');
  event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);

  const runtime = getSherpaFunasrRuntime();
  const { id, result } = runtime.transcribe(
    model,
    tempAudioFile,
    (percent) =>
      event.sender.send('taskProgressChange', file, 'extractSubtitle', percent),
    ctx.onActivity,
  );
  activeTranscribeIds.add(id);

  const signal = ctx.signal ?? getTaskContext()?.signal;
  const onAbort = () => {
    if (activeTranscribeIds.has(id)) runtime.cancel(id);
  };
  if (signal?.aborted) runtime.cancel(id);
  else signal?.addEventListener('abort', onAbort, { once: true });

  let transcription;
  try {
    transcription = await result;
  } catch (error) {
    if (signal?.aborted || (error as { code?: string })?.code === 'cancelled') {
      throw new TaskCancelledError();
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    activeTranscribeIds.delete(id);
  }

  if (signal?.aborted) throw new TaskCancelledError();
  ctx.onActivity?.({ phase: 'organizing', units: [] });

  ctx.onDiagnostics?.({
    vadAvailable: Array.isArray(transcription?.vadSegments),
    vadSegments: transcription?.vadSegments?.map((segment) => ({
      startMs: Number(segment.start) * 1000,
      endMs: Number(segment.end) * 1000,
    })),
  });

  const subtitles = trimSubtitleTrailingSilence(
    resplitSubtitleCues(
      (transcription?.segments || []).map(subtitleCueFromSegment),
      formData as Record<string, unknown>,
    ),
    tempAudioFile,
  );
  const formattedSrt = formatSrtContent(subtitles);
  ctx.onActivity?.({ phase: 'saving' });
  await fs.promises.writeFile(srtFile, formattedSrt);

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage('generate subtitle done (funasr/sherpa)', 'info');
  return srtFile;
}

export const funasrEngineAdapter: TranscriptionEngineAdapter = {
  id: 'funasr',
  displayName: 'FunASR (SenseVoice / Paraformer)',
  requiresRuntime: true,

  async isAvailable(): Promise<EngineStatus> {
    if (!isSherpaLibInstalled()) {
      return {
        state: 'not_installed',
        message: 'sherpa runtime not downloaded',
      };
    }
    if (!isFunasrReady()) {
      return {
        state: 'not_installed',
        message: 'funasr models not downloaded',
      };
    }
    return { state: 'ready', version: getSherpaLibStatus().version };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeFunasr(ctx);
  },

  cancelActive(): void {
    const runtime = getSherpaFunasrRuntime();
    activeTranscribeIds.forEach((id) => runtime.cancel(id));
    activeTranscribeIds.clear();
  },

  prewarm(formData: Record<string, unknown>): void {
    prewarmFunasr(formData);
  },
};
