import path from 'path';
import fs from 'fs';
import type { EngineStatus } from '../../../types/engine';
import { getPath, loadWhisperAddon } from '../whisper';
import { logMessage, store } from '../storeManager';
import { withCrashContext } from '../crash/crashContext';
import { formatSrtContent } from '../fileUtils';
import {
  trimSubtitleTrailingSilence,
  energySpeechSegments,
} from '../subtitleTiming';
import {
  tokensToTriples,
  groupTokenCues,
  mergeShortCues,
  enforceMinDisplayDuration,
  getMinDisplayDurationOptions,
  getSubtitleCueOptions,
  getMergeShortCueOptions,
  resplitSubtitleCues,
  clampTriplesToSpeechSegments,
  clampCuesToDominantSegments,
  dropCuesInDeepSilence,
  vadSegmentsToSpeech,
} from '../subtitleSegmentation';
import { getExtraResourcesPath } from '../utils';
import {
  getTaskContext,
  isWhisperAbortError,
  isWhisperCancelledResult,
  TaskCancelledError,
  throwIfTaskCancelled,
} from '../taskContext';
import {
  getWhisperLanguage,
  getVadSettings,
  isReduceRepetitionEnabled,
  getNumericSetting,
  shouldUseFlashAttn,
} from './transcribeShared';
import { resolveEffectiveSettings } from './outcomePresets';
import {
  prepareBuiltinChunks,
  cleanupCloudChunks,
  type CloudAudioChunk,
} from '../audioProcessor';
import {
  offsetNativeTokens,
  offsetVadSegments,
  offsetSegmentCues,
  chunkedProgressPercent,
  type RawVadSegment,
} from '../builtinAudioChunking';
import type { NativeToken, TokenTriple } from '../subtitleSegmentation';
import { writeWordTimelineSidecar } from '../wordTimelineSidecar';
import { refineWordsFromNativeTokens } from '../subtitleRefine';
import { PCM_INPUT_CHUNK_PLAN, needsPcmInput } from './whisperAudioInput';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';

/**
 * Generate subtitles using the built-in whisper.cpp library. Cancellation interrupts natively via whisperParams.signal.
 */
async function transcribeBuiltin(ctx: TranscribeContext): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  try {
    const { tempAudioFile, srtFile } = file;
    const { model, sourceLanguage, prompt } = formData as {
      model?: string;
      sourceLanguage?: string;
      prompt?: string;
    };
    const whisperModel = model?.toLowerCase();
    // Per-task runtime derivation (subtitle outcome preset -> underlying parameters, differentiated by engine), without writing back to global settings.
    const settings = resolveEffectiveSettings(
      formData,
      store.get('settings') as Record<string, unknown>,
    );

    // Loading chain automatically selects and falls back step by step based on gpuMode + environment (see addonLoader)
    const { whisperAsync, backend, variant } =
      await loadWhisperAddon(whisperModel);
    const backendLabels: Record<string, string> = {
      vulkan: 'Vulkan',
      cpu: 'CPU',
      metal: 'Metal',
      coreml: 'CoreML',
      custom: 'Custom',
    };
    const whisperBackend =
      backend === 'cuda' && variant !== null && variant !== 'vulkan'
        ? `CUDA ${variant}`
        : backendLabels[backend] || backend;
    // Push the actual backend to the task card (useIpcCommunication performs generic merge)
    event.sender.send('taskFileChange', {
      ...file,
      extractSubtitle: 'loading',
      whisperBackend,
    });
    const modelPath = `${getPath('modelsPath')}/ggml-${whisperModel}.bin`;

    // VAD model path - uses built-in VAD model
    const vadModelPath = path.join(
      getExtraResourcesPath(),
      'ggml-silero-v6.2.0.bin',
    );

    const vad = getVadSettings(settings as Record<string, unknown>);
    const signal = ctx.signal ?? getTaskContext()?.signal;

    // First CoreML run for this model: macOS must perform ANE compilation specialization (can take tens of minutes for medium/large),
    // with no progress callbacks and non-interruptible; notify the user in advance to avoid force-quitting (which leaves incomplete cache).
    const coremlFirstRun =
      backend === 'coreml' &&
      !!whisperModel &&
      !(store.get('coremlCompiledModels') || []).includes(whisperModel);
    if (coremlFirstRun) {
      logMessage(
        `CoreML first run for model ${whisperModel}: system (ANE) compilation may take minutes to tens of minutes, progress will stay at the start meanwhile`,
        'info',
      );
      ctx.onActivity?.({ phase: 'preparing', coremlFirstRun: true });
      event.sender.send('message', 'coremlFirstRunHint');
    }

    // Transcription watchdog: long unresponsiveness before the first progress callback -> only prompt the user, do not auto-fallback.
    // whisper progress callbacks only fire inside the decode loop; if model initialization (including CoreML load/compile) hangs,
    // no callback will ever arrive, which is the exact stall location in issue #381.
    const WATCHDOG_NO_PROGRESS_MS = 5 * 60 * 1000;
    let watchdogTimer: NodeJS.Timeout | null = null;
    const clearWatchdog = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };
    const startWatchdog = () => {
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (signal?.aborted) return;
        logMessage(
          `transcribe watchdog: no progress callback within ${WATCHDOG_NO_PROGRESS_MS / 60000} min (backend=${backend}, model=${whisperModel})`,
          'warning',
        );
        event.sender.send(
          'message',
          backend === 'coreml'
            ? 'transcribeStallCoremlHint'
            : 'transcribeStallHint',
        );
      }, WATCHDOG_NO_PROGRESS_MS);
    };
    const whisperParams = {
      language: getWhisperLanguage(sourceLanguage),
      model: modelPath,
      fname_inp: tempAudioFile,
      use_gpu: backend !== 'cpu',
      flash_attn: shouldUseFlashAttn(backend),
      no_prints: false,
      comma_in_time: false,
      translate: false,
      no_timestamps: false,
      audio_ctx: 0,
      // Native segment-aware token timeline: token_timestamps=true + max_len=0 lets the addon output per-token
      // { text, t0, t1, p } (in ms, already mapped back to the original timeline, so inter-segment pauses naturally appear as token gaps).
      // Legacy acceleration packs without token output -> result.tokens is empty, and the consumer automatically falls back to segment-level transcription.
      token_timestamps: true,
      max_len: 0,
      print_progress: true,
      prompt,
      // max_context is derived from the "subtitle outcome preset" (clean = 0; accurate/balanced = -1; custom
      // falls back to the user's existing maxContext + reduceRepetition semantics). This is the key lever for whisper.cpp to break repetition /
      // hallucination cascades, no longer silently overridden by standalone toggles (see outcomePresets / design D4).
      max_context: isReduceRepetitionEnabled(settings)
        ? 0
        : getNumericSetting(settings.maxContext, -1),
      // VAD parameters
      vad: vad.useVAD,
      vad_model: vadModelPath,
      vad_threshold: vad.vadThreshold,
      vad_min_speech_duration_ms: vad.vadMinSpeechDuration,
      vad_min_silence_duration_ms: vad.vadMinSilenceDuration,
      vad_max_speech_duration_s: vad.vadMaxSpeechDuration,
      vad_speech_pad_ms: vad.vadSpeechPad,
      vad_samples_overlap: vad.vadSamplesOverlap,
      progress_callback: (progress: number) => {
        clearWatchdog();
        if (signal?.aborted) return;
        ctx.onActivity?.({ phase: 'recognizing', coremlFirstRun: false });
        event.sender.send(
          'taskProgressChange',
          file,
          'extractSubtitle',
          progress,
        );
      },
      signal,
    };

    logMessage(
      `whisperParams: ${JSON.stringify({ ...whisperParams, signal: whisperParams.signal ? '[AbortSignal]' : undefined }, null, 2)}`,
      'info',
    );
    event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);
    throwIfTaskCancelled();

    // Chunk-by-chunk transcription + offset reassembly (ms for token/VAD segments, seconds for segment-level fallback), isomorphic to single-call output,
    // transparent to the downstream cue-composition pipeline. Cancelling any chunk -> returns cancelled result and follows unified cancellation cleanup.
    const transcribeChunked = async (chunkList: CloudAudioChunk[]) => {
      const merged = {
        tokens: [] as NativeToken[],
        vadSegments: [] as RawVadSegment[],
        transcription: [] as TokenTriple[],
      };
      for (let i = 0; i < chunkList.length; i += 1) {
        const chunk = chunkList[i];
        throwIfTaskCancelled();
        logMessage(
          `builtin chunk ${i + 1}/${chunkList.length}: ${chunk.startOffsetSec.toFixed(1)}s -> ${chunk.endOffsetSec.toFixed(1)}s`,
          'info',
        );
        ctx.onActivity?.({
          phase: 'recognizing',
          completed: i,
          total: chunkList.length,
          unit: 'chunks',
        });
        const chunkParams = {
          ...whisperParams,
          fname_inp: chunk.path,
          progress_callback: (progress: number) => {
            clearWatchdog();
            if (signal?.aborted) return;
            ctx.onActivity?.({ phase: 'recognizing', coremlFirstRun: false });
            event.sender.send(
              'taskProgressChange',
              file,
              'extractSubtitle',
              chunkedProgressPercent(i, chunkList.length, progress),
            );
          },
        };
        startWatchdog();
        let chunkResult;
        try {
          chunkResult = await withCrashContext(
            {
              engine: 'whisper-builtin',
              backend: whisperBackend,
              model: whisperModel,
              phase: 'transcribe-chunk',
            },
            () => whisperAsync(chunkParams),
          );
        } finally {
          clearWatchdog();
        }
        if (isWhisperCancelledResult(chunkResult) || signal?.aborted) {
          return { cancelled: true };
        }
        const offsetMs = Math.round(chunk.startOffsetSec * 1000);
        merged.tokens.push(
          ...offsetNativeTokens(chunkResult?.tokens, offsetMs),
        );
        merged.vadSegments.push(
          ...offsetVadSegments(chunkResult?.vadSegments, offsetMs),
        );
        merged.transcription.push(
          ...offsetSegmentCues(
            chunkResult?.transcription,
            chunk.startOffsetSec,
          ),
        );
      }
      return merged;
    };

    // Long audio (>4h) is split on silence before transcription: the addon resizes the entire f32 buffer at once inside the Electron main process,
    // which inevitably crashes above ~9.3h when exceeding PartitionAlloc's 2GiB single-allocation limit
    // (SIGTRAP @ operator new, regardless of free RAM); whisper's internal VAD also copies the full audio.
    // Normal durations return null -> original single-call path, zero behavior change.
    // On Windows, when the audio path contains non-ASCII characters, whisperAsync feeds a PCM buffer to the addon (native decoding cannot open
    // the path, see whisperAudioInput.ts), copying the buffer several times, so chunking starts earlier (from 1 hour).
    const chunks = await prepareBuiltinChunks(tempAudioFile, {
      signal,
      plan: needsPcmInput(tempAudioFile) ? PCM_INPUT_CHUNK_PLAN : undefined,
    });

    let result;
    if (chunks) {
      try {
        result = await transcribeChunked(chunks);
      } finally {
        cleanupCloudChunks(chunks, tempAudioFile);
      }
    } else {
      startWatchdog();
      try {
        result = await withCrashContext(
          {
            engine: 'whisper-builtin',
            backend: whisperBackend,
            model: whisperModel,
            phase: 'transcribe',
          },
          () => whisperAsync(whisperParams),
        );
      } finally {
        clearWatchdog();
      }
    }

    if (isWhisperCancelledResult(result) || signal?.aborted) {
      if (file.srtFile && fs.existsSync(file.srtFile)) {
        try {
          fs.unlinkSync(file.srtFile);
        } catch {
          /* ignore partial srt cleanup failure */
        }
      }
      logMessage(`generate subtitle cancelled for ${file.fileName}`, 'warning');
      throw new TaskCancelledError();
    }

    ctx.onActivity?.({ phase: 'organizing', units: [], coremlFirstRun: false });
    // Once CoreML succeeds once, compilation is considered complete; subsequent runs of this model no longer show the "first compilation time" hint
    if (coremlFirstRun && whisperModel) {
      const compiled: string[] = store.get('coremlCompiledModels') || [];
      if (!compiled.includes(whisperModel)) {
        store.set('coremlCompiledModels', [...compiled, whisperModel]);
      }
    }

    // Fine-grained timeline: consume native per-token output first (result.tokens, t0/t1 in ms, already segment-aware
    // mapped back to the original timeline). Pause restoration branches on whether whisper internal VAD is enabled (eliminating external Silero double VAD):
    //   - VAD on (balanced/cleanest): tokens fall inside internal VAD segments -> clamp per-token back to speech segments (clampTriplesToSpeechSegments)
    //     -> groupTokenCues -> mergeShortCues. Pauses are stably restored regardless of model.
    //   - VAD off (most accurate text): token timestamps are linear throughout without inter-segment pauses, so per-token clamping would split words -> use energy-based
    //     speech segment estimation instead, then perform cue-level dominant-segment clamping + deep-silence dropping (clampCuesToDominantSegments / dropCuesInDeepSilence).
    //   Both branches share enforceMinDisplayDuration (minimum readable guardrail) -> trimSubtitleTrailingSilence (trailing-silence trim fallback) at the end.
    //
    // Capability detection compatibility: legacy acceleration packs do not output result.tokens (empty array) -> fall back to segment-level result.transcription
    // (full-sentence timeline mapped by whisper internal VAD), applying only trailing trim to ensure crash-free usability (~pre-fine-grained pipeline behavior).
    const nativeTokens = (result?.tokens ?? []) as Array<{
      text: string;
      t0: number;
      t1: number;
      p?: number;
    }>;
    // whisper internal VAD speech segments (exposed for free by the addon; empty when VAD is off or on legacy acceleration packs).
    const vadSegments = (result?.vadSegments ?? []) as Array<{
      t0: number;
      t1: number;
    }>;
    ctx.onDiagnostics?.({
      vadAvailable: vad.useVAD && Array.isArray(result?.vadSegments),
      vadSegments:
        vad.useVAD && Array.isArray(result?.vadSegments)
          ? vadSegments.map((segment) => ({
              startMs: Number(segment.t0),
              endMs: Number(segment.t1),
            }))
          : undefined,
    });
    const cueOptions = getSubtitleCueOptions(
      formData as Record<string, unknown>,
    );
    const mergeOptions = getMergeShortCueOptions(
      formData as Record<string, unknown>,
    );
    let subtitles;
    if (nativeTokens.length > 0) {
      const triples = tokensToTriples(nativeTokens);
      const internalSpeech = vadSegmentsToSpeech(vadSegments);
      let refined;
      if (internalSpeech.length > 0) {
        // VAD on: tokens already fall within whisper internal VAD segments (segment-aware mapping) -> clamping per-token back to speech segments is stable,
        // restoring inter-segment pauses independently of the model (eliminating medium smearing tokens across artificial silence).
        refined = mergeShortCues(
          groupTokenCues(
            clampTriplesToSpeechSegments(triples, internalSpeech),
            cueOptions,
          ),
          mergeOptions,
        );
      } else {
        // VAD off (most accurate text preset): token timestamps are linear throughout without inter-segment pauses, so per-token clamping would split words and
        // produce zero-duration fragments. Use energy-based speech segment estimation instead, then apply cue-level "dominant segment" clamping + deep-silence hallucination dropping --
        // restoring pauses regardless of model without splitting words. Energy unavailable -> cue composition only (graceful fallback, same as original behavior).
        const energy = energySpeechSegments(tempAudioFile);
        const grouped = groupTokenCues(triples, cueOptions);
        refined = energy.length
          ? dropCuesInDeepSilence(
              mergeShortCues(
                clampCuesToDominantSegments(grouped, energy),
                mergeOptions,
              ),
              energy,
            )
          : mergeShortCues(grouped, mergeOptions);
      }
      // Do not apply text-level resplit on the word-level path: width limits are already enforced by groupTokenCues (including hard-split backtracking) on real
      // token timestamps; layering proportional interpolation would degrade the timeline (resplit is kept only for the segment-level fallback below).
      const spaced = enforceMinDisplayDuration(
        refined,
        getMinDisplayDurationOptions(formData as Record<string, unknown>),
      );
      subtitles = trimSubtitleTrailingSilence(spaced, tempAudioFile);
    } else {
      logMessage(
        'Built-in acceleration pack did not return token-level timestamps (legacy pack): falling back to segment-level timeline; consider updating the acceleration pack to enable fine-grained subtitles',
        'warning',
      );
      subtitles = trimSubtitleTrailingSilence(
        resplitSubtitleCues(
          result?.transcription || [],
          formData as Record<string, unknown>,
        ),
        tempAudioFile,
      );
    }
    const formattedSrt = formatSrtContent(subtitles);
    ctx.onActivity?.({ phase: 'saving' });
    await fs.promises.writeFile(srtFile, formattedSrt);

    // Word-level timeline sidecar (openspec: add-ai-subtitle-refine D6): consumed by AI semantic segmentation for exact
    // alignment. Not written when legacy acceleration packs produce no token output -- the refine stage automatically uses approximate mode.
    file.wordTimelineFile =
      nativeTokens.length > 0
        ? writeWordTimelineSidecar(
            tempAudioFile,
            'builtin',
            refineWordsFromNativeTokens(nativeTokens),
          )
        : undefined;

    event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
    logMessage(`generate subtitle done!`, 'info');

    return srtFile;
  } catch (error) {
    const aborted =
      isWhisperAbortError(error) ||
      Boolean(ctx.signal?.aborted) ||
      Boolean(getTaskContext()?.signal?.aborted);
    if (aborted) {
      if (file.srtFile && fs.existsSync(file.srtFile)) {
        try {
          fs.unlinkSync(file.srtFile);
        } catch {
          /* ignore partial srt cleanup failure */
        }
      }
      logMessage(`generate subtitle cancelled for ${file.fileName}`, 'warning');
      throw new TaskCancelledError();
    }
    logMessage(`generate subtitle error: ${error}`, 'error');
    throw error;
  }
}

export const builtinEngineAdapter: TranscriptionEngineAdapter = {
  id: 'builtin',
  displayName: 'whisper.cpp (builtin)',
  requiresRuntime: false,

  async isAvailable(): Promise<EngineStatus> {
    return { state: 'ready' };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    return transcribeBuiltin(ctx);
  },

  cancelActive(): void {
    // builtin interrupts natively via whisperParams.signal; no extra action needed.
  },
};
