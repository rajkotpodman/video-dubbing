import fs from 'fs';
import type { EngineStatus } from '../../../types/engine';
import {
  getQwenModelFiles,
  getQwenVadModelPath,
  isQwenReady,
  getInstalledQwenModels,
  resolveQwenSelection,
} from '../qwenModelCatalog';
import { isSherpaLibInstalled } from '../sherpaOnnx/sherpaLibPaths';
import { getSherpaLibStatus } from '../sherpaOnnx/sherpaLibManager';
import {
  getSherpaAsrRuntime,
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
import {
  buildQwenParams,
  findQwenOverBudgetSegments,
  type QwenAddonParams,
  type QwenOverBudget,
} from './qwenParams';
import { sanitizeQwenAsrText } from './qwenText';
import { resolveEffectiveSettings } from './outcomePresets';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';

/** In-flight transcription IDs: with task-level concurrency, multiple jobs may be queued or running at once, so cancellation must target a specific ID. */
const activeTranscribeIds = new Set<string>();

type QwenSelection = NonNullable<ReturnType<typeof resolveQwenSelection>>;

/** Build the worker model request (excluding audio_file). Shared by transcribe and prewarm so cache keys match. */
function buildModelRequest(
  selection: QwenSelection,
  settings: Record<string, unknown>,
): SherpaModelRequest {
  return {
    modelType: 'qwen3_asr',
    qwen: getQwenModelFiles(selection.id),
    vadModel: getQwenVadModelPath(),
    params: buildQwenParams(settings),
  };
}

/** Log body for decoding-budget warnings: states facts and actionable steps without altering transcription results. */
function describeOverBudget(
  overBudget: QwenOverBudget,
  params: QwenAddonParams,
): string {
  const { count, total, longest, fitSeconds } = overBudget;
  return (
    `qwen(sherpa): ${count} of ${total} VAD segments exceed the decoding budget ` +
    `(max_total_len=${params.max_total_len}, max_new_tokens=${params.max_new_tokens}); ` +
    `longest ${longest.start.toFixed(1)}s-${longest.end.toFixed(1)}s needs ~${longest.tokens} tokens, ` +
    `segments up to ~${fitSeconds}s fit. Longer segments can be truncated or come back empty; ` +
    `lower "Maximum speech" (More settings > Expert > Manual tuning) to split them.`
  );
}

/**
 * Batch prewarm: while audio extraction runs, preload the 4 Qwen model files + shared VAD in the worker
 * and populate the recognizer cache so the first transcribe hits immediately. Runs in the worker thread
 * without blocking the main/UI thread. Failures are non-fatal.
 */
function prewarmQwen(formData: Record<string, unknown>): void {
  try {
    if (!isSherpaLibInstalled() || !isQwenReady()) return;
    const selection = resolveQwenSelection(
      (formData as { model?: string })?.model,
      getInstalledQwenModels(),
    );
    if (!selection) return;
    // Derive VAD sensitivity from the same source as transcribe so prewarm and transcription use identical VAD settings.
    const settings = resolveEffectiveSettings(
      formData,
      store.get('settings') as Record<string, unknown>,
    );
    getSherpaAsrRuntime().prewarm(buildModelRequest(selection, settings));
    logMessage('qwen (sherpa) prewarm started', 'info');
  } catch (error) {
    logMessage(`qwen prewarm error (non-fatal): ${error}`, 'warning');
  }
}

/**
 * Run Qwen3-ASR via the sherpa-onnx native Node addon (worker thread) to generate subtitles.
 * Segment-level timestamps come from silero VAD boundaries; cancellation uses AbortSignal like faster-whisper.
 */
async function transcribeQwen(ctx: TranscribeContext): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const { tempAudioFile, srtFile } = file;
  // Derive per-task runtime settings (subtitle outcome preset -> VAD sensitivity) without writing back globally.
  const settings = resolveEffectiveSettings(
    formData,
    store.get('settings') as Record<string, unknown>,
  );

  if (!isSherpaLibInstalled()) {
    throw new Error(
      'sherpa runtime not installed. Download it from Resource Hub > Engines.',
    );
  }
  if (!isQwenReady()) {
    throw new Error(
      'qwen model not installed. Download Qwen3-ASR + silero-VAD from Resource Hub > Models.',
    );
  }

  const selection = resolveQwenSelection(
    (formData as { model?: string })?.model,
    getInstalledQwenModels(),
  );
  if (!selection) {
    throw new Error(
      'qwen ASR model not installed. Download Qwen3-ASR from Resource Hub > Models.',
    );
  }

  const model = buildModelRequest(selection, settings);
  logMessage(`qwen(sherpa) model: ${JSON.stringify(model)}`, 'info');
  event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);

  const runtime = getSherpaAsrRuntime();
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

  // Decoding budget check: VAD segments exceeding max_total_len may have text silently truncated or return empty (sherpa does not error).
  // Parameters come from the same source as the worker request above (buildQwenParams is pure); only log a summary without altering results.
  const decodeBudget = buildQwenParams(settings);
  const overBudget = findQwenOverBudgetSegments(
    decodeBudget,
    transcription?.vadSegments,
  );
  if (overBudget) {
    logMessage(describeOverBudget(overBudget, decodeBudget), 'warning');
  }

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
      (transcription?.segments || [])
        .map((segment) => ({
          ...segment,
          text: sanitizeQwenAsrText(segment.text),
        }))
        .filter((segment) => Boolean(segment.text))
        .map(subtitleCueFromSegment),
      formData as Record<string, unknown>,
    ),
    tempAudioFile,
  );
  const formattedSrt = formatSrtContent(subtitles);
  ctx.onActivity?.({ phase: 'saving' });
  await fs.promises.writeFile(srtFile, formattedSrt);

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage('generate subtitle done (qwen/sherpa)', 'info');
  return srtFile;
}

export const qwenEngineAdapter: TranscriptionEngineAdapter = {
  id: 'qwen',
  displayName: 'Qwen3-ASR',
  requiresRuntime: true,

  async isAvailable(): Promise<EngineStatus> {
    if (!isSherpaLibInstalled()) {
      return {
        state: 'not_installed',
        message: 'sherpa runtime not downloaded',
      };
    }
    if (!isQwenReady()) {
      return {
        state: 'not_installed',
        message: 'qwen model not downloaded',
      };
    }
    return { state: 'ready', version: getSherpaLibStatus().version };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeQwen(ctx);
  },

  cancelActive(): void {
    const runtime = getSherpaAsrRuntime();
    activeTranscribeIds.forEach((id) => runtime.cancel(id));
    activeTranscribeIds.clear();
  },

  prewarm(formData: Record<string, unknown>): void {
    prewarmQwen(formData);
  },
};
