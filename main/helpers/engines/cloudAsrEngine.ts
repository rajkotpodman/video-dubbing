import type { ActivityUnit } from '../../../types/taskActivity';
import fs from 'fs';
import type { EngineStatus } from '../../../types/engine';
import { getAsrProviderById, getAsrProviders } from '../asrProviderManager';
import {
  getAsrProviderType,
  isAsrProviderConfigured,
  parseAsrModels,
  resolveAudioLimits,
  shouldPreChunkAsr,
} from '../../../types/asrProvider';
import { getAsrTranscriber } from '../../service/asr';
import type { AsrTranscribeResult } from '../../service/asr/types';
import {
  prepareCloudAudio,
  splitBySilence,
  cleanupCloudChunks,
  CLOUD_MAX_UPLOAD_BYTES,
  CLOUD_MAX_CHUNK_SECONDS,
  type CloudAudioChunk,
} from '../audioProcessor';
import { formatSrtContent } from '../fileUtils';
import { logMessage } from '../storeManager';
import {
  getTaskContext,
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../taskContext';
import { trimSubtitleTrailingSilence } from '../subtitleTiming';
import type { SubtitleCue } from '../subtitleTiming';
import {
  wordCuesFromResult,
  wordTimelineTokens,
  segmentCuesFromSegments,
  singleCueFromText,
  offsetWords,
} from './cloudAsrShared';
import { resplitSubtitleCues } from '../subtitleSegmentation';
import type { NativeToken } from '../subtitleSegmentation';
import { writeWordTimelineSidecar } from '../wordTimelineSidecar';
import { refineWordsFromNativeTokens } from '../subtitleRefine';
import type { AsrWord } from '../../service/asr/types';
import { getCloudProviderGate } from './cloudProviderGate';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';

/** When degrading without timestamps (text-only models), use finer silence chunks in exchange for a finer coarse-grained timeline. */
const COARSE_DEGRADE_CHUNK_SECONDS = 20;
const DEFAULT_CONCURRENCY = 4;

/** Bounded-concurrency map returning results in order; rejects as a whole if any worker fails. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= items.length) break;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Uniformly assemble subtitles from chunk results: word-level first, then segment-level, finally full-chunk text (coarse-grained).
 * Task-level maxSubtitleChars: word-level uses composeWordCues (segmentation on real word timestamps);
 * segment-level / full-text without word timestamps -> text-level resplit fallback (proportional interpolation).
 */
function assembleChunkedCues(
  chunks: CloudAudioChunk[],
  results: AsrTranscribeResult[],
  config?: Record<string, unknown>,
): { cues: SubtitleCue[]; wordTokens: NativeToken[] | null } {
  // Mixed chunk capabilities must not be presented as a complete word timeline:
  // missing words in one chunk would look like a false omission to diagnostics.
  const useWordPath =
    results.length > 0 &&
    results.every((r) => r.hasWordTimestamps && (r.words?.length ?? 0) > 0);
  if (useWordPath) {
    const allWords: AsrWord[] = [];
    let allText = '';
    chunks.forEach((chunk, i) => {
      const r = results[i];
      if (r?.words?.length) {
        allWords.push(...offsetWords(r.words, chunk.startOffsetSec));
      }
      if (r?.text) allText += (allText ? ' ' : '') + r.text;
    });
    const merged = { words: allWords, text: allText };
    return {
      cues: wordCuesFromResult(merged, config),
      wordTokens: wordTimelineTokens(merged),
    };
  }

  const cues: SubtitleCue[] = [];
  chunks.forEach((chunk, i) => {
    const r = results[i];
    if (!r) return;
    if (r.segments?.length) {
      cues.push(...segmentCuesFromSegments(r.segments, chunk.startOffsetSec));
    } else if (r.text) {
      cues.push(
        ...singleCueFromText(r.text, chunk.startOffsetSec, chunk.endOffsetSec),
      );
    }
  });
  return { cues: resplitSubtitleCues(cues, config), wordTokens: null };
}

async function transcribeCloud(ctx: TranscribeContext): Promise<string> {
  const { event, file, formData } = ctx;
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  const { tempAudioFile, srtFile } = file;
  const signal = ctx.signal ?? getTaskContext()?.signal;

  const f = formData as {
    asrProviderId?: string;
    model?: string;
    sourceLanguage?: string;
  };
  const provider = getAsrProviderById(f.asrProviderId);
  if (!provider) {
    throw new Error(
      `Cloud ASR provider not found: ${f.asrProviderId || '(none selected)'}. Configure it in Cloud Transcription settings.`,
    );
  }
  if (!isAsrProviderConfigured(provider)) {
    throw new Error(
      `Cloud ASR provider "${provider.name}" is not fully configured (missing API key / base URL / model).`,
    );
  }
  const transcriber = getAsrTranscriber(provider.type);
  if (!transcriber) {
    throw new Error(`Unknown cloud ASR provider type: ${provider.type}`);
  }

  const models = parseAsrModels(provider);
  const model = String(f.model || models[0] || 'whisper-1');
  const language = f.sourceLanguage ? String(f.sourceLanguage) : undefined;
  const concurrency = Math.max(
    1,
    Math.floor(Number(provider.concurrency) || DEFAULT_CONCURRENCY),
  );
  const intervalMs = Math.max(0, Number(provider.requestInterval) || 0) * 1000;
  // Provider-level global gate (shared across tasks): once task-level concurrency is enabled, total in-flight requests for the same provider
  // remain <= concurrency and request start intervals >= requestInterval, preventing concurrent tasks from exhausting quotas.
  const gate = getCloudProviderGate(provider.id);
  gate.setLimits(concurrency, intervalMs);

  logMessage(
    `cloud ASR start: provider=${provider.name} type=${provider.type} model=${model} lang=${language ?? 'auto'}`,
    'info',
  );
  event.sender.send('taskProgressChange', file, 'extractSubtitle', 0);
  throwIfSignalCancelled(signal);

  let cues: SubtitleCue[] = [];
  // Word-level timeline (for sidecar): produced only on the word-level path; null on segment/full-text fallback (refine uses approximate mode).
  let wordTokens: NativeToken[] | null = null;
  // Upload constraints: provider-type declared values take precedence (e.g., Volcengine direct base64 upload needs stricter limits); falls back to global defaults.
  const providerType = getAsrProviderType(provider.type);
  const limits = resolveAudioLimits(providerType, {
    maxUploadBytes: CLOUD_MAX_UPLOAD_BYTES,
    maxChunkSeconds: CLOUD_MAX_CHUNK_SECONDS,
  });
  if (shouldPreChunkAsr(providerType)) {
    logMessage(
      `cloud ASR: ${provider.name} has no native timestamps, using silence chunks for coarse timing`,
      'info',
    );
    ({ cues, wordTokens } = await transcribeChunkedDegrade(ctx, {
      transcriber,
      provider,
      model,
      language,
      signal,
      concurrency,
      gate,
      chunkSeconds: COARSE_DEGRADE_CHUNK_SECONDS,
    }));
  } else {
    const prepared = await prepareCloudAudio(tempAudioFile, {
      maxBytes: limits.maxUploadBytes,
      signal,
    });
    try {
      if (
        prepared.sizeBytes > 0 &&
        prepared.sizeBytes <= limits.maxUploadBytes
      ) {
        // Single-request path: upload whole audio. The entire transcriber call occupies one provider slot
        // (order-based providers include polling wait, corresponding to their "concurrent transcription channels" quota).
        event.sender.send('taskProgressChange', file, 'extractSubtitle', 10);
        ctx.onActivity?.({ phase: 'queued' });
        const releaseSlot = await gate.acquire(signal);
        ctx.onActivity?.({ phase: 'requesting' });
        let result: AsrTranscribeResult;
        try {
          result = await transcriber(provider, {
            audioPath: prepared.path,
            model,
            language,
            signal,
          });
        } finally {
          releaseSlot();
        }
        throwIfSignalCancelled(signal);

        if (result.hasWordTimestamps && (result.words?.length ?? 0) > 0) {
          cues = wordCuesFromResult(
            result,
            formData as Record<string, unknown>,
          );
          wordTokens = wordTimelineTokens(result);
        } else if (result.segments?.length) {
          cues = resplitSubtitleCues(
            segmentCuesFromSegments(result.segments, 0),
            formData as Record<string, unknown>,
          );
        } else {
          // Plain-text model (no word/segment timestamps): split finely by silence for a coarse-grained timeline (design degradation path).
          logMessage(
            `cloud ASR: model ${model} returned no timestamps, degrading via silence chunking for coarse timing`,
            'warning',
          );
          ({ cues, wordTokens } = await transcribeChunkedDegrade(ctx, {
            transcriber,
            provider,
            model,
            language,
            signal,
            concurrency,
            gate,
            chunkSeconds: COARSE_DEGRADE_CHUNK_SECONDS,
          }));
        }
      } else {
        // Exceeds limit: split by silence, transcribe concurrently, and reassemble with offsets.
        logMessage(
          `cloud ASR: prepared audio ${(prepared.sizeBytes / 1048576).toFixed(1)}MB exceeds limit, chunking by silence`,
          'info',
        );
        ({ cues, wordTokens } = await transcribeChunkedDegrade(ctx, {
          transcriber,
          provider,
          model,
          language,
          signal,
          concurrency,
          gate,
          chunkSeconds: limits.maxChunkSeconds,
        }));
      }
    } finally {
      prepared.cleanup();
    }
  }

  throwIfSignalCancelled(signal);
  ctx.onActivity?.({ phase: 'organizing', units: [] });
  // Uniformly apply one "trailing-silence trim" guardrail on word/segment paths (based on original 16kHz WAV energy).
  ctx.onDiagnostics?.({
    vadAvailable: false,
    wordSegments: wordTokens
      ?.filter((word) => word.text.trim())
      .map((word) => ({
        startMs: word.t0,
        endMs: word.t1,
      })),
  });
  const subtitles = trimSubtitleTrailingSilence(cues, tempAudioFile);
  const formattedSrt = formatSrtContent(subtitles);
  ctx.onActivity?.({ phase: 'saving', units: [] });
  await fs.promises.writeFile(srtFile, formattedSrt);

  // Word-level timeline sidecar (openspec: add-ai-subtitle-refine D6): written only on the word-level path;
  // segment/full-text fallback has no word timestamps -- the refine stage automatically uses approximate mode.
  file.wordTimelineFile = wordTokens?.length
    ? writeWordTimelineSidecar(
        tempAudioFile,
        `cloud:${provider.type}`,
        refineWordsFromNativeTokens(wordTokens),
      )
    : undefined;

  event.sender.send('taskProgressChange', file, 'extractSubtitle', 100);
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'done' });
  logMessage(`cloud ASR: generate subtitle done (${file.fileName})`, 'info');
  return srtFile;
}

interface ChunkTranscribeOptions {
  transcriber: ReturnType<typeof getAsrTranscriber>;
  provider: NonNullable<ReturnType<typeof getAsrProviderById>>;
  model: string;
  language?: string;
  signal?: AbortSignal;
  /** Max chunk workers within this task (global in-flight total is further constrained by gate). */
  concurrency: number;
  /** Provider-level global gate (concurrency + rate limit, shared across tasks). */
  gate: ReturnType<typeof getCloudProviderGate>;
  chunkSeconds: number;
}

/** Silence chunking -> concurrent transcription -> reassembly with offsets. Temporary chunk files are cleaned up after finish/failure (without deleting the original WAV). */
async function transcribeChunkedDegrade(
  ctx: TranscribeContext,
  opts: ChunkTranscribeOptions,
): Promise<{ cues: SubtitleCue[]; wordTokens: NativeToken[] | null }> {
  const { event, file } = ctx;
  const { tempAudioFile } = file;
  const chunks = await splitBySilence(tempAudioFile, {
    maxChunkSeconds: opts.chunkSeconds,
    signal: opts.signal,
  });
  let completed = 0;
  const active = new Map<number, ActivityUnit>();
  const publish = () =>
    ctx.onActivity?.({
      phase: 'recognizing',
      completed,
      total: chunks.length,
      unit: 'chunks',
      units: [...active.values()],
    });
  publish();

  try {
    const results = await mapWithConcurrency(
      chunks,
      opts.concurrency,
      async (chunk) => {
        throwIfSignalCancelled(opts.signal);
        const id = chunks.indexOf(chunk) + 1;
        active.set(id, { id, phase: 'queued', startedAt: Date.now() });
        publish();
        const releaseSlot = await opts.gate.acquire(opts.signal);
        active.set(id, {
          id,
          phase: 'requesting',
          startedAt: Date.now(),
          requestStartedAt: Date.now(),
        });
        publish();
        let r: AsrTranscribeResult;
        try {
          r = await opts.transcriber!(opts.provider, {
            audioPath: chunk.path,
            model: opts.model,
            language: opts.language,
            signal: opts.signal,
          });
        } finally {
          releaseSlot();
        }
        completed += 1;
        active.delete(id);
        publish();
        const percent = Math.min(
          99,
          Math.round((completed / chunks.length) * 100),
        );
        event.sender.send(
          'taskProgressChange',
          file,
          'extractSubtitle',
          percent,
        );
        return r;
      },
    );
    return assembleChunkedCues(
      chunks,
      results,
      ctx.formData as Record<string, unknown>,
    );
  } finally {
    cleanupCloudChunks(chunks, tempAudioFile);
  }
}

export const cloudAsrEngineAdapter: TranscriptionEngineAdapter = {
  id: 'cloud',
  displayName: 'Cloud ASR',
  requiresRuntime: false,

  async isAvailable(): Promise<EngineStatus> {
    const providers = getAsrProviders();
    const anyReady = providers.some((p) => isAsrProviderConfigured(p));
    if (!anyReady) {
      return {
        state: 'not_installed',
        message:
          'No cloud ASR provider configured. Add one in Cloud Transcription settings.',
      };
    }
    return { state: 'ready' };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    try {
      return await transcribeCloud(ctx);
    } catch (error) {
      const aborted =
        Boolean(ctx.signal?.aborted) ||
        Boolean(getTaskContext()?.signal?.aborted);
      if (aborted || error instanceof TaskCancelledError) {
        if (ctx.file.srtFile && fs.existsSync(ctx.file.srtFile)) {
          try {
            fs.unlinkSync(ctx.file.srtFile);
          } catch {
            /* ignore partial srt cleanup failure */
          }
        }
        logMessage(`cloud ASR cancelled for ${ctx.file.fileName}`, 'warning');
        throw new TaskCancelledError();
      }
      logMessage(`cloud ASR error: ${error}`, 'error');
      throw error;
    }
  },

  cancelActive(): void {
    // Cloud engine interrupts in-flight HTTP / ffmpeg via the task AbortSignal (see signal passthrough in transcribe); no extra action needed.
  },
};
