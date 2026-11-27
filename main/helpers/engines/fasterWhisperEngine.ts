import fs from 'fs';
import path from 'node:path';
import type { EngineStatus, PyEngineManifest } from '../../../types/engine';
import {
  isRuntimeInstalled,
  readEngineManifest,
  normalizePyEngineVariant,
  getParkedVariant,
} from '../pythonRuntime/paths';
import {
  getFasterWhisperModelsPath,
  inspectCt2ModelSnapshot,
  resolveCt2ModelSnapshotDir,
} from '../modelCatalog';
import { formatSrtContent } from '../fileUtils';
import { logMessage, store } from '../storeManager';
import { getPythonRuntimeManager } from '../pythonRuntime';
import {
  subtitleCueFromSegment,
  trimSubtitleTrailingSilence,
} from '../subtitleTiming';
import {
  composeWordCues,
  getSubtitleCueOptions,
  wordsToTriples,
  resplitSubtitleCues,
  type TokenTriple,
  type TimedWord,
} from '../subtitleSegmentation';
import { writeWordTimelineSidecar } from '../wordTimelineSidecar';
import { refineWordsFromTimedWords } from '../subtitleRefine';
import {
  getTaskContext,
  isTaskCancelledError,
  TaskCancelledError,
} from '../taskContext';
import { toFasterWhisperModel } from './modelMap';
import {
  getNumericSetting,
  getWhisperLanguage,
  getFasterWhisperAntiRepetitionParams,
} from './transcribeShared';
import { resolveEffectiveSettings } from './outcomePresets';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';
import { buildFasterWhisperAdvancedParams } from '../../../types/transcriptionParams';

/**
 * Determine whether the error is a missing or unloadable CUDA runtime library error (cuBLAS/cuDNN/cudart).
 * Typical example: CTranslate2 throws "Library cublas64_12.dll is not found or cannot be loaded".
 */
function isCudaRuntimeError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error ?? '')
  ).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('cublas') ||
    msg.includes('cudnn') ||
    msg.includes('cudart') ||
    msg.includes('cuda')
  );
}

/**
 * Actionable user-facing hint when CUDA runtime libraries are unavailable: guides the user to switch to CPU or another engine.
 */
function formatCudaRuntimeHint(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return `Required runtime libraries (cuBLAS/cuDNN) for faster-whisper GPU (CUDA) acceleration are missing or cannot be loaded, so CUDA cannot be used. Please switch "Compute Device" to CPU in "Resource Hub > Engines > faster-whisper", or use another transcription engine. Original error: ${raw}`;
}

/** Set of in-flight transcription IDs: multiple tasks may exist concurrently (queued + running), so cancellation must target specific IDs. */
const activeFasterWhisperTranscribeIds = new Set<string>();

function cancelFasterWhisperTranscription(): void {
  const manager = getPythonRuntimeManager();
  activeFasterWhisperTranscribeIds.forEach((id) => manager.cancel(id));
  activeFasterWhisperTranscribeIds.clear();
}

/**
 * Display installed version: prefer the actual engineVersion; for legacy installations (version='latest'), fall back to the short sha256 hash
 * to avoid showing a meaningless "vlatest".
 */
function formatInstalledVersion(
  manifest: PyEngineManifest | null,
): string | undefined {
  if (!manifest) return undefined;
  if (manifest.engineVersion) return manifest.engineVersion;
  if (manifest.version && manifest.version !== 'latest')
    return manifest.version;
  if (manifest.sha256) return manifest.sha256.slice(0, 7);
  return undefined;
}

/**
 * Batch prewarm: while audio is being extracted, have the sidecar preload the selected CT2 model and populate _model_cache
 * so the first transcribe hits cache directly. The sidecar loads the model before emitting progress(0%), and heavy dependencies
 * (ctranslate2/av/tokenizers) are lazily deferred until the first transcribe/preload; without prewarming, the first file
 * bears the full cold-start cost of imports + model loading on the critical path, appearing "stuck at 0% with no progress"
 * for a long time (and cancel/retry recovers due to cache hit). Prewarming runs in parallel with ffmpeg extraction, and failures are always non-fatal.
 *
 * Parameters (model/device/compute_type/download_root) must match transcribe exactly,
 * otherwise the _get_model cache key will not match and prewarming is wasted.
 */
function prewarmFasterWhisper(formData: Record<string, unknown>): void {
  try {
    if (!isRuntimeInstalled('faster-whisper')) return;
    const { model } = formData as { model?: string };
    const modelId = toFasterWhisperModel(model);
    const modelSnapshotDir = resolveCt2ModelSnapshotDir(modelId);
    if (!modelSnapshotDir) return;
    const settings = store.get('settings');
    const params = {
      engine: 'faster_whisper',
      model: modelSnapshotDir,
      local_files_only: true,
      download_root: getFasterWhisperModelsPath(),
      device: settings.fasterWhisperDevice || 'auto',
      compute_type: settings.fasterWhisperComputeType || 'auto',
    };
    const manager = getPythonRuntimeManager();
    // taskProcessor only calls this function after ensureStarted('faster-whisper') succeeds;
    // double-check here that the sidecar is still running and serving faster-whisper to avoid sending requests after switching engines.
    if (manager.activeEngineId !== 'faster-whisper' || !manager.isRunning)
      return;
    // Preloading runs on the sidecar worker thread with a generous timeout; swallow any errors (including legacy engine
    // method_not_found) -- the first transcribe will still load on demand, as prewarming is purely an optimization.
    manager
      .request('preload', params, { timeoutMs: 10 * 60_000 })
      .then(() => logMessage('faster-whisper model prewarm done', 'info'))
      .catch((error) =>
        logMessage(`faster-whisper model prewarm skipped: ${error}`, 'warning'),
      );
    logMessage('faster-whisper model prewarm started', 'info');
  } catch (error) {
    logMessage(`faster-whisper prewarm error (non-fatal): ${error}`, 'warning');
  }
}

/**
 * Generate subtitles using faster-whisper in the Python sidecar.
 * Cancellation follows the same AbortSignal pattern as built-in whisper: triggering the signal notifies the sidecar to cancel segment by segment.
 */
async function transcribeFasterWhisper(
  ctx: TranscribeContext,
): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const { tempAudioFile, srtFile } = file;
  const { model, sourceLanguage, prompt } = formData as {
    model?: string;
    sourceLanguage?: string;
    prompt?: string;
  };
  // Per-task runtime derivation (subtitle outcome preset -> useVAD / anti-repetition parameter bundle), without writing back to global settings.
  const settings = resolveEffectiveSettings(
    formData,
    store.get('settings') as Record<string, unknown>,
  );

  const manager = getPythonRuntimeManager();
  let engineInfo;
  try {
    engineInfo = await manager.ensureStarted('faster-whisper');
  } catch (error) {
    throw new Error(
      `faster-whisper engine unavailable: ${error?.message || error}`,
    );
  }
  if (!engineInfo?.engines?.faster_whisper) {
    throw new Error(
      'faster-whisper is not available in the python engine runtime',
    );
  }

  const modelId = toFasterWhisperModel(model);
  const modelInspection = inspectCt2ModelSnapshot(modelId);
  const modelSnapshotDir = modelInspection.snapshotDir;
  if (!modelSnapshotDir) {
    if (modelInspection.incompleteSnapshotDir) {
      throw new Error(
        `faster-whisper model "${modelId}" is incomplete (${modelInspection.issues.join(', ')}). Download it again from Resource Hub > Models to repair the missing files; deleting it first is not required.`,
      );
    }
    throw new Error(
      `faster-whisper model "${modelId}" not found in ${getFasterWhisperModelsPath()}. Download it from Resource Hub > Models.`,
    );
  }
  const configuredDevice = (settings.fasterWhisperDevice || 'auto') as
    | 'auto'
    | 'cpu'
    | 'cuda';
  // Inject device per attempt so we can fall back to CPU retry when CUDA runtime libraries are missing; other params remain identical across devices.
  const baseParams = {
    engine: 'faster_whisper',
    audio_file: tempAudioFile,
    model: modelSnapshotDir,
    local_files_only: true,
    download_root: getFasterWhisperModelsPath(),
    language: getWhisperLanguage(sourceLanguage),
    compute_type: settings.fasterWhisperComputeType || 'auto',
    initial_prompt: prompt || '',
    // faster-whisper #1119: enable word-level timestamps so segment.end aligns to the actual last word,
    // preventing segment end times from being stretched to the start of the next segment when VAD is enabled. Harmless if ignored by older sidecars.
    word_timestamps: true,
    speech_review: true,
    vad: settings.useVAD !== false,
    vad_threshold: getNumericSetting(settings.vadThreshold, 0.5),
    vad_min_speech_duration_ms: getNumericSetting(
      settings.vadMinSpeechDuration,
      250,
    ),
    vad_min_silence_duration_ms: getNumericSetting(
      settings.vadMinSilenceDuration,
      100,
    ),
    // SmartSub convention: 0 = unlimited; sidecar maps this to faster-whisper's inf.
    vad_max_speech_duration_s: getNumericSetting(
      settings.vadMaxSpeechDuration,
      0,
    ),
    vad_speech_pad_ms: getNumericSetting(settings.vadSpeechPad, 200),
    // Anti-hallucination / anti-repetition params (injected only when enabled; omitted when disabled so sidecar uses defaults).
    ...getFasterWhisperAntiRepetitionParams(settings),
    // Per-task advanced decoding params: only send explicit values supported by the newer sidecar contract that pass type/range validation;
    // unset or invalid values omit the keys, preserving faster-whisper defaults. Older runtimes may
    // ignore new fields; the UI explicitly prompts the user to update first.
    ...buildFasterWhisperAdvancedParams(formData),
  };

  const signal = ctx.signal ?? getTaskContext()?.signal;

  // Single transcription attempt: dispatches with the specified device, handling progress reporting and cancellation.
  const runAttempt = async (device: 'auto' | 'cpu' | 'cuda') => {
    const params = { ...baseParams, device };
    logMessage(
      `fasterWhisperParams: ${JSON.stringify(params, null, 2)}`,
      'info',
    );
    ctx.onActivity?.({
      phase: 'preparing',
      units: [],
      processedSeconds: undefined,
    });
    event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);

    // Diagnostics: record wall-clock latency from "dispatch transcribe -> first sidecar progress". When the first task stalls at 0%,
    // this interval represents sidecar import of heavy deps + model loading (or waiting for a model lock held by preload);
    // pair with sidecar [py-engine] logs to pinpoint where it stalled.
    const dispatchAt = Date.now();
    logMessage(
      `faster-whisper: dispatching transcribe to sidecar (device=${device})`,
      'info',
    );
    let firstProgressLogged = false;
    const { id, result } = manager.transcribe(params, {
      onSegment: (segment) => {
        if (!signal?.aborted && Number.isFinite(segment.end))
          ctx.onActivity?.({
            phase: 'recognizing',
            processedSeconds: segment.end,
            durationSeconds: (file as any).duration,
          });
      },
      onReview: ({ stage, completed, total }) => {
        if (signal?.aborted) return;
        ctx.onActivity?.({
          phase: 'reviewing',
          completed,
          total,
          unit: 'chunks',
        });
        file.speechReviewStage = stage;
        event.sender.send('taskFileChange', { ...file });
      },
      onProgress: (percent) => {
        if (signal?.aborted) return;
        // During speech review (especially long VAD scans on long audio), the sidecar only emits progress and not review,
        // so refresh activity here too; otherwise the UI will warn "no new progress received" after 60s.
        ctx.onActivity?.({
          phase: file.speechReviewStage ? 'reviewing' : 'recognizing',
        });
        if (!firstProgressLogged) {
          firstProgressLogged = true;
          logMessage(
            `faster-whisper: first progress from sidecar after ${Date.now() - dispatchAt}ms`,
            'info',
          );
        }
        event.sender.send(
          'taskProgressChange',
          file,
          'extractSubtitle',
          percent,
        );
      },
    });
    activeFasterWhisperTranscribeIds.add(id);

    const onAbort = () => {
      if (activeFasterWhisperTranscribeIds.has(id)) manager.cancel(id);
    };
    if (signal?.aborted) {
      manager.cancel(id);
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      return await result;
    } catch (error) {
      // User cancellation: sidecar returns {code:'cancelled'}. Convert to cancellation semantics so it is not marked as a transcription error.
      if (
        signal?.aborted ||
        (error as { code?: string })?.code === 'cancelled'
      ) {
        throw new TaskCancelledError();
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      activeFasterWhisperTranscribeIds.delete(id);
    }
  };

  let transcription;
  try {
    transcription = await runAttempt(configuredDevice);
  } catch (error) {
    if (isTaskCancelledError(error)) throw error;
    // CUDA runtime libraries (cuBLAS/cuDNN) missing or failed to load:
    // automatically fall back to CPU retry once when device=auto; if cuda was explicitly selected, show an actionable hint.
    if (isCudaRuntimeError(error)) {
      if (configuredDevice === 'auto') {
        logMessage(
          `faster-whisper: CUDA runtime library failed to load, automatically falling back to CPU retry (original error: ${
            error instanceof Error ? error.message : String(error)
          })`,
          'warning',
        );
        try {
          transcription = await runAttempt('cpu');
        } catch (cpuError) {
          if (isTaskCancelledError(cpuError)) throw cpuError;
          throw new Error(formatCudaRuntimeHint(cpuError));
        }
      } else {
        throw new Error(formatCudaRuntimeHint(error));
      }
    } else {
      throw error;
    }
  }

  // Edge case: transcription returned normally but was already cancelled by now; treat as cancelled to avoid writing partial subtitles.
  if (signal?.aborted) {
    throw new TaskCancelledError();
  }

  // Explicit task limits use real word times when available. Legacy defaults
  // retain native segment boundaries; missing word times use segment fallback.
  ctx.onActivity?.({ phase: 'organizing', units: [] });
  const segments = transcription?.segments || [];
  file.speechReviewStage = undefined;
  const review = transcription?.speechReview;
  if (review && transcription.beforeReviewSegments) {
    // Different tasks can share the same extracted WAV. Keep each task's
    // original recognition available when a later task uses another model.
    const reviewBase = getTaskContext()?.stageOutputDirectory
      ? path.join(getTaskContext()!.stageOutputDirectory!, 'speech')
      : `${tempAudioFile}.${file.uuid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const reviewPath = `${reviewBase}.review.json`;
    try {
      await fs.promises.writeFile(
        reviewPath,
        JSON.stringify({
          version: 1,
          engine: 'fasterWhisper',
          originalSegments: transcription.beforeReviewSegments,
          review,
        }),
      );
      file.speechReviewFile = reviewPath;
      if (review.recovered || review.retimed) {
        const originalPath = `${reviewBase}.before-review.srt`;
        await fs.promises.writeFile(
          originalPath,
          formatSrtContent(
            transcription.beforeReviewSegments.map(subtitleCueFromSegment),
          ),
        );
        file.speechReviewOriginalFile = originalPath;
      }
    } catch (error) {
      logMessage(`speech review audit save failed: ${error}`, 'warning');
    }
  }
  file.speechReviewSummary = review
    ? {
        status: review.status,
        checked: review.checked,
        recovered: review.recovered,
        retimed: review.retimed,
        pending: review.pending,
        changes: review.changes?.map(({ start, end, original, text }) => ({
          start,
          end,
          original,
          text,
        })),
      }
    : undefined;
  ctx.onDiagnostics?.({
    vadAvailable: false,
    reviewSpeechSegments: transcription?.reviewSpeechSegments?.map((s) => ({
      startMs: s.start * 1000,
      endMs: s.end * 1000,
    })),
    reviewCompleted: review?.status === 'complete',
    reviewPending: review?.unresolved?.map((s) => ({
      startMs: s.start * 1000,
      endMs: s.end * 1000,
      suggestedText: s.suggestedText,
      originalText: s.originalText,
      issue: s.issue,
    })),
    wordSegments: segments.flatMap((segment: any) =>
      (segment?.words || []).map((word: any) => ({
        startMs: Number(word.start) * 1000,
        endMs: Number(word.end) * 1000,
      })),
    ),
  });
  const cueOptions = getSubtitleCueOptions(formData as Record<string, unknown>);
  let subtitles;
  if (
    cueOptions &&
    (Number.isFinite(cueOptions.maxWidth) ||
      cueOptions.maxDurationSeconds !== undefined ||
      cueOptions.maxGapSeconds !== undefined ||
      formData.preserveSpeechPauses === true)
  ) {
    const config = formData as Record<string, unknown>;
    let pendingWords: TokenTriple[] = [];
    subtitles = [] as TokenTriple[];
    const flushWords = () => {
      subtitles.push(...composeWordCues(pendingWords, config));
      pendingWords = [];
    };
    for (const segment of segments) {
      const triples = wordsToTriples(segment?.words);
      if (triples.length) pendingWords.push(...triples);
      else {
        flushWords();
        subtitles.push(
          ...resplitSubtitleCues([subtitleCueFromSegment(segment)], config),
        );
      }
    }
    flushWords();
  } else {
    subtitles = segments.map(subtitleCueFromSegment);
  }
  subtitles = trimSubtitleTrailingSilence(subtitles, tempAudioFile);
  const formattedSrt = formatSrtContent(subtitles);
  ctx.onActivity?.({ phase: 'saving' });
  await fs.promises.writeFile(srtFile, formattedSrt);

  // Word-level timeline sidecar (openspec: add-ai-subtitle-refine D6): word_timestamps is always enabled;
  // if segments[].words is missing (legacy sidecar / abnormal response), skip writing so refinement falls back to approximate mode.
  const timelineWords = segments.flatMap(
    (segment: { words?: Array<TimedWord & { probability?: number }> }) =>
      segment?.words ?? [],
  );
  file.wordTimelineFile =
    timelineWords.length > 0
      ? writeWordTimelineSidecar(
          tempAudioFile,
          'fasterWhisper',
          refineWordsFromTimedWords(timelineWords),
        )
      : undefined;

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage(
    `generate subtitle done (faster-whisper, language=${transcription?.language})`,
    'info',
  );
  return srtFile;
}

export const fasterWhisperEngineAdapter: TranscriptionEngineAdapter = {
  id: 'fasterWhisper',
  displayName: 'faster-whisper',
  requiresRuntime: true,
  pyEngineId: 'faster-whisper',

  async isAvailable(): Promise<EngineStatus> {
    // Installation status is determined by "self-contained runtime on disk (embedded interpreter + main.py + site-packages) + manifest present";
    // runtime liveness probe (cold-start ping) is deferred until actual transcription so a slow first cold start
    // exceeding the probe timeout is not misreported as "installation error / ping timeout" when installation actually succeeded.
    if (!isRuntimeInstalled('faster-whisper')) {
      return {
        state: 'not_installed',
        message: 'faster-whisper runtime not installed',
      };
    }
    const manifest = readEngineManifest('faster-whisper');
    return {
      state: 'ready',
      version: formatInstalledVersion(manifest),
      variant: normalizePyEngineVariant(manifest?.variant),
      parkedVariant: getParkedVariant('faster-whisper') ?? undefined,
    };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeFasterWhisper(ctx);
  },

  cancelActive(): void {
    cancelFasterWhisperTranscription();
  },

  prewarm(formData: Record<string, unknown>): void {
    prewarmFasterWhisper(formData);
  },
};
