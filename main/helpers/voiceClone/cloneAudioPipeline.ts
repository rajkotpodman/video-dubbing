/**
 * Reference audio orchestration layer: ffmpeg extract/trim/gain/resample + VAD speech segments + frame analysis,
 * chaining the pure functions in referenceAudio.ts into three phases (analyze / inspect / prepare).
 *
 * Decision logic does not live here (all in referenceAudio.ts, unit-testable); this file only performs IO.
 * ffmpeg cancellation follows the runSave pattern from audioPipeline.
 */
import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { TaskCancelledError } from '../taskContext';
import { stderrTail } from '../ffmpegErrorUtils';
import { FIRST_AUDIO_STREAM } from '../audioStreamSelection';
import {
  readWavInfo,
  probeMediaDurationMs,
  transcodeToPcm16Wav,
} from '../dubbing/audioPipeline';
import type {
  CloneAnalysisView,
  CloneSegmentSuggestion,
  CloneTargetRange,
  VoiceQualityReport,
} from '../../../types/voiceClone';
import { CLONE_TARGET_RANGES } from '../../../types/voiceClone';
import {
  analyzeSampleFrames,
  buildQualityReport,
  clipSegmentsToRange,
  computeGainDb,
  energyEnvelope,
  energySegmentsFromFrames,
  planSilenceCompression,
  sliceFrameAnalysis,
  speechRmsDb,
  suggestCloneSegment,
  type FrameAnalysis,
  type SpeechSegmentMs,
} from './referenceAudio';

const FFMPEG_BIN = (ffmpegStatic as unknown as string).replace(
  'app.asar',
  'app.asar.unpacked',
);
ffmpeg.setFfmpegPath(FFMPEG_BIN);

function runSave(
  command: ReturnType<typeof ffmpeg>,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanupPartial = () => {
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        /* ignore */
      }
    };
    const onAbort = () => {
      try {
        command.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    if (signal?.aborted) {
      cleanupPartial();
      reject(new TaskCancelledError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    command
      .on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      })
      .on('error', (err, _stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        cleanupPartial();
        if (signal?.aborted) {
          reject(new TaskCancelledError());
          return;
        }
        const tail = stderrTail(stderr);
        reject(
          new Error(
            `${err?.message ?? err}${tail ? `\nffmpeg stderr:\n${tail}` : ''}`,
          ),
        );
      })
      .save(outPath);
  });
}

/** Read 16-bit PCM mono wav as Float32Array (analysis copy is produced by us, so format is trusted). */
function readWavSamples(file: string): {
  samples: Float32Array;
  sampleRate: number;
} {
  const info = readWavInfo(file);
  if (info.bitsPerSample !== 16 || info.channels !== 1) {
    throw new Error(
      `analysis wav must be 16-bit mono, got ${info.bitsPerSample}bit/${info.channels}ch`,
    );
  }
  const buf = fs.readFileSync(file);
  const count = Math.floor(info.dataBytes / 2);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = buf.readInt16LE(info.dataOffset + i * 2) / 32768;
  }
  return { samples, sampleRate: info.sampleRate };
}

// -- Analysis session (kept in main process memory during wizard; frame-level data does not cross IPC) --

export interface CloneAnalysisSession {
  id: string;
  sourcePath: string;
  analysisWavPath: string;
  durationMs: number;
  segments: SpeechSegmentMs[];
  frames: FrameAnalysis;
  suggestion: CloneSegmentSuggestion | null;
  envelope: number[];
}

const sessions = new Map<string, CloneAnalysisSession>();

export function getCloneAnalysisSession(
  id: string,
): CloneAnalysisSession | undefined {
  return sessions.get(id);
}

export function disposeCloneAnalysisSession(id: string): void {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  for (const p of [s.analysisWavPath, denoisePreviewPath(s)]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}

function denoisePreviewPath(session: CloneAnalysisSession): string {
  return session.analysisWavPath.replace(/\.wav$/i, '.dn-preview.wav');
}

/** Minimal structural type for silero VAD dependency (lazy require; avoids typeof import—
 * prevents pulling the storeManager/electron dependency chain into standalone compilation of smoke scripts). */
interface SherpaVadRuntimeLike {
  detectSpeech(
    audioFile: string,
    vadModel: string,
    params: Record<string, number>,
  ): {
    id: string;
    result: Promise<{ segments: Array<{ start: number; end: number }> }>;
  };
}

/**
 * Log when falling back to frame-energy detection: previously a silent catch left zero hints or logs
 * when Silero was unavailable (e.g. model failing to open under a Chinese Windows path), leaving only
 * degraded segmentation with no clues during troubleshooting.
 * Lazy require keeps this module pure-Node importable (skips logging when no app context exists in unit tests / scripts).
 */
function logVadFallback(error: unknown): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { logMessage } = require('../storeManager') as {
      logMessage: (message: string, level: 'warning') => void;
    };
    const reason = error instanceof Error ? error.message : String(error);
    logMessage(
      `voice clone: Silero VAD unavailable, falling back to energy-based speech detection: ${reason}`,
      'warning',
    );
  } catch {
    // No app context: skip logging
  }
}

/**
 * VAD speech segments (ms): prefers Silero (bundled, via persistent ASR worker; lazy require
 * keeps this module pure-Node importable), falling back to frame energy (pure function, zero inference).
 */
async function detectSpeechSegmentsMs(
  analysisWavPath: string,
  frames: FrameAnalysis,
): Promise<SpeechSegmentMs[]> {
  try {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { getSherpaFunasrRuntime } =
      require('../sherpaOnnx/sherpaFunasrRuntime') as {
        getSherpaFunasrRuntime: () => SherpaVadRuntimeLike;
      };
    const { resolveBundledVadPath } = require('../modelImport') as {
      resolveBundledVadPath: (root: string) => string;
    };
    const { getExtraResourcesPath } = require('../utils') as {
      getExtraResourcesPath: () => string;
    };
    /* eslint-enable @typescript-eslint/no-var-requires */
    const vadModel = resolveBundledVadPath(getExtraResourcesPath());
    if (!fs.existsSync(vadModel)) throw new Error('bundled vad missing');
    const { result } = getSherpaFunasrRuntime().detectSpeech(
      analysisWavPath,
      vadModel,
      {
        vad_threshold: 0.5,
        // Split on 300ms silence: silence compression planning needs finer boundaries than an 800ms threshold.
        vad_min_silence_duration_ms: 300,
        vad_min_speech_duration_ms: 200,
        vad_max_speech_duration_s: 0,
      },
    );
    const { segments } = await result;
    return segments.map((s) => ({
      startMs: Math.round(s.start * 1000),
      endMs: Math.round(s.end * 1000),
    }));
  } catch (error) {
    logVadFallback(error);
    return energySegmentsFromFrames(frames);
  }
}

/**
 * Phase 1 analyze: source media (audio or video) -> 16k mono analysis copy -> VAD speech segments +
 * frame analysis -> suggested selection. Session stays in main (range re-check/finalization does not re-analyze).
 */
export async function analyzeCloneSource(
  sourcePath: string,
  engine: keyof typeof CLONE_TARGET_RANGES,
  opts?: { signal?: AbortSignal; tempDir: string },
): Promise<CloneAnalysisSession> {
  const tempDir = opts?.tempDir ?? path.join(process.cwd(), '.cache');
  fs.mkdirSync(tempDir, { recursive: true });
  const analysisWavPath = path.join(
    tempDir,
    `clone-analysis-${randomUUID()}.wav`,
  );
  const command = ffmpeg(sourcePath)
    .noVideo()
    .audioFrequency(16000)
    .audioChannels(1)
    .audioCodec('pcm_s16le')
    .outputOptions(['-map', FIRST_AUDIO_STREAM, '-y']);
  await runSave(command, analysisWavPath, opts?.signal);

  const { samples, sampleRate } = readWavSamples(analysisWavPath);
  const durationMs = Math.round((samples.length / sampleRate) * 1000);
  const frames = analyzeSampleFrames(samples, sampleRate);
  const segments = await detectSpeechSegmentsMs(analysisWavPath, frames);
  // Pass frame data for energy-aware selection (avoids weak regions misclassified as speech by VAD).
  const suggestion = suggestCloneSegment(
    segments,
    durationMs,
    CLONE_TARGET_RANGES[engine],
    frames,
  );

  const session: CloneAnalysisSession = {
    id: randomUUID(),
    sourcePath,
    analysisWavPath,
    durationMs,
    segments,
    frames,
    suggestion,
    envelope: energyEnvelope(frames),
  };
  sessions.set(session.id, session);
  return session;
}

export function analysisView(session: CloneAnalysisSession): CloneAnalysisView {
  return {
    analysisWavPath: session.analysisWavPath,
    durationMs: session.durationMs,
    speechSegments: session.segments,
    suggestion: session.suggestion,
    envelope: session.envelope,
  };
}

/**
 * Denoised range preview (instant feedback in wizard quality check step): trim range from analysis copy ->
 * gtcrn denoise -> session-scoped temp wav (played via media://; disposed with session). Returns post-denoise SNR for scorecard comparison.
 */
export async function denoiseRangePreview(
  session: CloneAnalysisSession,
  startMs: number,
  endMs: number,
): Promise<{ wavPath: string; snrDb: number }> {
  const from = Math.max(0, Math.min(startMs, session.durationMs));
  const to = Math.max(from, Math.min(endMs, session.durationMs));
  const rangeWav = session.analysisWavPath.replace(/\.wav$/i, '.dn-range.wav');
  const command = ffmpeg(session.analysisWavPath)
    .setStartTime(from / 1000)
    .setDuration(Math.max(0.1, (to - from) / 1000))
    .audioCodec('pcm_s16le')
    .outputOptions('-y');
  await runSave(command, rangeWav);

  const outWav = denoisePreviewPath(session);
  try {
    await denoiseWavToFile(rangeWav, outWav);
  } finally {
    fs.rmSync(rangeWav, { force: true });
  }

  // Post-denoise SNR (energy segments + quality check pipeline estimate, matching the scorecard baseline).
  const { samples, sampleRate } = readWavSamples(outWav);
  const frames = analyzeSampleFrames(samples, sampleRate);
  const segments = energySegmentsFromFrames(frames);
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: Math.round((samples.length / sampleRate) * 1000),
    segments,
    frames,
  });
  return { wavPath: outWav, snrDb: report.snrDb };
}

/** Phase 2 inspect: range quality check (reuses session frame data, zero IO). */
export function inspectCloneRange(
  session: CloneAnalysisSession,
  startMs: number,
  endMs: number,
  target: CloneTargetRange,
): VoiceQualityReport {
  const from = Math.max(0, Math.min(startMs, session.durationMs));
  const to = Math.max(from, Math.min(endMs, session.durationMs));
  return buildQualityReport({
    rangeStartMs: from,
    rangeEndMs: to,
    segments: clipSegmentsToRange(session.segments, from, to),
    frames: sliceFrameAnalysis(session.frames, from, to),
    target,
  });
}

/** Local denoise to target file (bundled gtcrn model, via persistent ASR worker; outputs 16k). */
async function denoiseWavToFile(srcWav: string, outWav: string): Promise<void> {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { getSherpaFunasrRuntime } =
    require('../sherpaOnnx/sherpaFunasrRuntime') as {
      getSherpaFunasrRuntime: () => {
        denoise: (
          audioFile: string,
          denoiseModel: string,
          outFile: string,
        ) => { id: string; result: Promise<void> };
      };
    };
  const { resolveBundledDenoisePath } = require('../modelImport') as {
    resolveBundledDenoisePath: (root: string) => string;
  };
  const { getExtraResourcesPath } = require('../utils') as {
    getExtraResourcesPath: () => string;
  };
  /* eslint-enable @typescript-eslint/no-var-requires */
  const model = resolveBundledDenoisePath(getExtraResourcesPath());
  if (!fs.existsSync(model)) throw new Error('Bundled denoise model is missing');
  await getSherpaFunasrRuntime().denoise(srcWav, model, outWav).result;
}

/** Denoise finalized artifact in place (gtcrn 16k output -> resample back to 24k mono 16-bit contract). */
async function denoiseWavInPlace(
  wavPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const denoised = wavPath.replace(/\.wav$/i, '.denoised.wav');
  await denoiseWavToFile(wavPath, denoised);
  const resampled = wavPath.replace(/\.wav$/i, '.dn24k.wav');
  await transcodeToPcm16Wav(denoised, resampled, {
    sampleRate: 24000,
    signal,
  });
  fs.copyFileSync(resampled, wavPath);
  fs.rmSync(denoised, { force: true });
  fs.rmSync(resampled, { force: true });
}

/**
 * Phase 3 prepare: finalize reference audio by range from the "raw source media" (not the 16k analysis copy,
 * preserving source quality) -- silence compression intervals -> single-pass filter_complex (atrim concat +
 * optional gain + resample 24k mono 16-bit) -> optional local denoise (gtcrn; final re-check uses the
 * denoised artifact). Returns the artifact path and final quality report.
 */
export async function prepareCloneReference(
  session: CloneAnalysisSession,
  startMs: number,
  endMs: number,
  target: CloneTargetRange,
  outWavPath: string,
  opts?: { signal?: AbortSignal; denoise?: boolean },
): Promise<{ refWavPath: string; report: VoiceQualityReport }> {
  const from = Math.max(0, Math.min(startMs, session.durationMs));
  const to = Math.max(from, Math.min(endMs, session.durationMs));
  const rangeSegments = clipSegmentsToRange(session.segments, from, to);
  // Speech segments in range-relative coordinates -> retention interval plan.
  const relative = rangeSegments.map((s) => ({
    startMs: s.startMs - from,
    endMs: s.endMs - from,
  }));
  const keeps = planSilenceCompression(relative, to - from);
  if (keeps.length === 0) {
    throw new Error('No usable speech content in the selected range');
  }

  const rangeFrames = sliceFrameAnalysis(session.frames, from, to);
  const rmsDb = speechRmsDb(rangeFrames, rangeSegments, from);
  const gainDb = computeGainDb(rmsDb, rangeFrames.peakDb);

  // filter_complex: atrim per retention interval (absolute time = from + relative interval) -> concat ->
  // optional volume gain. Output is uniformly 24kHz mono 16-bit (zipvoice model sample rate).
  const parts: string[] = [];
  const labels: string[] = [];
  keeps.forEach((iv, i) => {
    const s = ((from + iv.startMs) / 1000).toFixed(3);
    const e = ((from + iv.endMs) / 1000).toFixed(3);
    parts.push(
      `[${FIRST_AUDIO_STREAM}]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[k${i}]`,
    );
    labels.push(`[k${i}]`);
  });
  const gainFilter = gainDb > 0 ? `,volume=${gainDb}dB` : '';
  parts.push(
    `${labels.join('')}concat=n=${keeps.length}:v=0:a=1${gainFilter}[out]`,
  );

  fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
  const command = ffmpeg(session.sourcePath)
    .complexFilter(parts, 'out')
    .audioFrequency(24000)
    .audioChannels(1)
    .audioCodec('pcm_s16le')
    .outputOptions('-y');
  await runSave(command, outWavPath, opts?.signal);

  // Optional local denoise (fallback for yellow-card noisy material; slightly reduces similarity, explicitly enabled by user).
  if (opts?.denoise) {
    await denoiseWavInPlace(outWavPath, opts.signal);
  }

  // Final re-check: recompute report from final artifact (duration/silence changed; re-estimate speech segments locally via energy).
  const final = readWavSamples(outWavPath);
  const finalDurationMs = Math.round(
    (final.samples.length / final.sampleRate) * 1000,
  );
  const finalFrames = analyzeSampleFrames(final.samples, final.sampleRate);
  const finalSegments: SpeechSegmentMs[] =
    energySegmentsFromFrames(finalFrames);
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: finalDurationMs,
    segments: clipSegmentsToRange(finalSegments, 0, finalDurationMs),
    frames: finalFrames,
    target,
  });
  return { refWavPath: outWavPath, report };
}

export { probeMediaDurationMs };
