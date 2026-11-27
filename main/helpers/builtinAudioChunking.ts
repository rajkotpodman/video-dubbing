/**
 * Pure logic for built-in whisper.cpp engine "long-audio chunked transcription" (no electron / fs / ffmpeg, for easy unit testing via test:engines).
 *
 * Background (12-hour video crashes immediately during transcription, EXC_BREAKPOINT @ operator new): the addon runs
 * `pcmf32.resize(totalSamples)` in one shot in the Electron main process — at 16kHz f32 mono, ~9.3 hours already triggers a >=2GiB single allocation,
 * which Chromium PartitionAlloc unconditionally SIGTRAPs (by security design, cannot be disabled, regardless of free RAM);
 * whisper's internal VAD also duplicates the whole audio buffer, multiplying memory usage on long files.
 *
 * Solution: audio exceeding the activation threshold is split on the JS side by "balanced target duration + silence alignment", each chunk is passed to the addon,
 * and tokens / VAD segments / segment-level results are stitched back with offsets before feeding the same downstream sentence-segmentation pipeline (transparent to downstream).
 * Cut points are placed at the "midpoint of the longest silence run" within target ±CUT_SEARCH_WINDOW_SECONDS,
 * ensuring a complete utterance is not split in two; if no usable silence exists in the window (continuous speech, very rare) -> fall back to the target position.
 */
import {
  formatTime,
  parseTime,
  type NativeToken,
  type TokenTriple,
} from './subtitleSegmentation';

/** Target duration per chunk (seconds): 1 hour ≈ 230MB float buffer, memory-safe with negligible model reload overhead. */
export const BUILTIN_CHUNK_TARGET_SECONDS = 3600;
/**
 * Chunking activation threshold (seconds): 4 hours. Common long content (movies/podcasts/lectures/sports, <=3.5h) uses
 * <=~3GB memory in a single transcription pass and has always worked reliably, keeping zero behavioral change on that path; >4h (livestream recordings/full courses) is where memory pressure
 * actually occurs, and leaves a 2.3x safety margin before the ~9.3h PartitionAlloc 2GiB crash limit
 * (safe even if a corrupted WAV header causes byte-size duration estimation drift).
 */
export const BUILTIN_CHUNK_ACTIVATE_SECONDS = 14400;
/** Cut-point search window radius (seconds): search for silence within ±45s of target cut; offset is negligible relative to 1h chunk length. */
export const CUT_SEARCH_WINDOW_SECONDS = 45;
/** Minimum silence run duration (seconds): shorter gaps are treated as intra-word pauses and excluded as cut candidates. */
export const MIN_SILENCE_RUN_SECONDS = 0.3;

export interface ChunkPlanOptions {
  targetSeconds?: number;
  activateSeconds?: number;
}

/**
 * Balanced cut-point target positions (seconds): duration <= activation threshold -> empty array (no chunking);
 * otherwise split evenly into `ceil(duration/target)` chunks (avoiding a tiny trailing chunk from greedy splitting),
 * returning count-1 internal cut points for subsequent silence-alignment refinement.
 */
export function planEvenChunkTargets(
  durationSec: number,
  options: ChunkPlanOptions = {},
): number[] {
  const target = options.targetSeconds ?? BUILTIN_CHUNK_TARGET_SECONDS;
  const activate = options.activateSeconds ?? BUILTIN_CHUNK_ACTIVATE_SECONDS;
  if (!Number.isFinite(durationSec) || durationSec <= activate || target <= 0) {
    return [];
  }
  const count = Math.ceil(durationSec / target);
  if (count < 2) return [];
  const even = durationSec / count;
  const targets: number[] = [];
  for (let k = 1; k < count; k += 1) {
    targets.push(k * even);
  }
  return targets;
}

/**
 * Window silence detection threshold (dB): the quietest 5% of frames in the window are treated as true silence noise floor, frames within 9dB above it count as silent,
 * capped at -38dB — if the whole window is continuous speech (so p5 is also speech level), the cap prevents misclassifying softer speech frames
 * as silence and cutting mid-sentence; in that case no qualifying silence run is found and pickSilenceCut falls back to the target position.
 */
export function silenceThresholdDb(frameDb: number[]): number {
  const sorted = (frameDb ?? [])
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!sorted.length) return -55;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round((sorted.length - 1) * 0.05)),
  );
  return Math.min(sorted[idx] + 9, -38);
}

export interface SilenceCutOptions {
  /** Minimum silence run duration (seconds), defaults to MIN_SILENCE_RUN_SECONDS. */
  minRunSeconds?: number;
  /** Explicit silence threshold (dB); defaults to adaptive silenceThresholdDb(frameDb). */
  thresholdDb?: number;
}

/**
 * Pick a silence cut point within the energy-frame window (returns absolute seconds): collect silence runs below threshold with duration >= minRun,
 * pick the midpoint of the longest run (ties broken by closest to target) — cuts right in the middle of an inter-sentence pause so words on both sides stay intact.
 * No qualifying run -> return targetSec (falls back to exact cut, very rare).
 */
export function pickSilenceCut(
  frameDb: number[],
  frameDurationSec: number,
  windowStartSec: number,
  targetSec: number,
  options: SilenceCutOptions = {},
): number {
  if (!frameDb?.length || !(frameDurationSec > 0)) return targetSec;
  const threshold = options.thresholdDb ?? silenceThresholdDb(frameDb);
  const minRun = options.minRunSeconds ?? MIN_SILENCE_RUN_SECONDS;
  const minFrames = Math.max(1, Math.round(minRun / frameDurationSec));

  interface Run {
    start: number;
    end: number; // Frame index range [start, end)
  }
  const runs: Run[] = [];
  let runStart = -1;
  for (let i = 0; i < frameDb.length; i += 1) {
    const silent = frameDb[i] < threshold;
    if (silent && runStart < 0) runStart = i;
    else if (!silent && runStart >= 0) {
      runs.push({ start: runStart, end: i });
      runStart = -1;
    }
  }
  if (runStart >= 0) runs.push({ start: runStart, end: frameDb.length });

  let best: Run | null = null;
  let bestLen = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const run of runs) {
    const len = run.end - run.start;
    if (len < minFrames) continue;
    const midSec =
      windowStartSec + ((run.start + run.end) / 2) * frameDurationSec;
    const dist = Math.abs(midSec - targetSec);
    if (len > bestLen || (len === bestLen && dist < bestDist)) {
      best = run;
      bestLen = len;
      bestDist = dist;
    }
  }
  if (!best) return targetSec;
  return windowStartSec + ((best.start + best.end) / 2) * frameDurationSec;
}

/**
 * Cut points -> contiguous chunk boundaries: filter out invalid/out-of-bounds cuts, sort and deduplicate, skip cuts that would produce <1s fragments,
 * and pad ends to [0, durationSec].
 */
export function boundariesFromCuts(
  durationSec: number,
  cuts: number[],
): Array<{ start: number; end: number }> {
  if (!(durationSec > 0)) return [];
  const valid = Array.from(
    new Set(
      (cuts ?? []).filter(
        (c) => Number.isFinite(c) && c > 0 && c < durationSec,
      ),
    ),
  ).sort((a, b) => a - b);
  const boundaries: Array<{ start: number; end: number }> = [];
  let prev = 0;
  for (const cut of valid) {
    if (cut - prev < 1 || durationSec - cut < 1) continue;
    boundaries.push({ start: prev, end: cut });
    prev = cut;
  }
  boundaries.push({ start: prev, end: durationSec });
  return boundaries;
}

/** Raw VAD segment shape exposed free of charge by the addon (milliseconds). */
export interface RawVadSegment {
  t0: number;
  t1: number;
}

/** Offset per-token output globally (milliseconds); tokens with invalid timestamps are preserved as-is (handled downstream as untimed, no dropped words). */
export function offsetNativeTokens(
  tokens: NativeToken[] | undefined,
  offsetMs: number,
): NativeToken[] {
  return (tokens ?? []).map((tok) => {
    const t0 = Number(tok?.t0);
    const t1 = Number(tok?.t1);
    return {
      ...tok,
      t0: Number.isFinite(t0) ? t0 + offsetMs : tok?.t0,
      t1: Number.isFinite(t1) ? t1 + offsetMs : tok?.t1,
    };
  });
}

/** Offset VAD segments globally (milliseconds); invalid segments are preserved as-is (vadSegmentsToSpeech filters them). */
export function offsetVadSegments(
  segments: RawVadSegment[] | undefined,
  offsetMs: number,
): RawVadSegment[] {
  return (segments ?? []).map((seg) => {
    const t0 = Number(seg?.t0);
    const t1 = Number(seg?.t1);
    return {
      t0: Number.isFinite(t0) ? t0 + offsetMs : seg?.t0,
      t1: Number.isFinite(t1) ? t1 + offsetMs : seg?.t1,
    };
  });
}

/**
 * Offset segment-level results ([startStr, endStr, text], used by legacy accelerator fallback path) globally (seconds);
 * entries with unparseable timestamps keep their text as-is.
 */
export function offsetSegmentCues(
  cues: TokenTriple[] | undefined,
  offsetSec: number,
): TokenTriple[] {
  return (cues ?? []).map((cue): TokenTriple => {
    const start = parseTime(cue?.[0]);
    const end = parseTime(cue?.[1]);
    if (start === null || end === null) {
      return [cue?.[0] ?? '', cue?.[1] ?? '', cue?.[2] ?? ''];
    }
    return [
      formatTime(start + offsetSec),
      formatTime(end + offsetSec),
      cue?.[2] ?? '',
    ];
  });
}

/**
 * Chunk progress -> overall progress (0–99): scale per-chunk progress (0–100) linearly by chunk order;
 * 100 is reserved for the status transition after transcription finishes.
 */
export function chunkedProgressPercent(
  chunkIndex: number,
  chunkCount: number,
  progress: number,
): number {
  if (!(chunkCount > 0)) return 0;
  const p = Math.min(100, Math.max(0, Number(progress) || 0));
  const overall = ((chunkIndex + p / 100) / chunkCount) * 100;
  return Math.min(99, Math.max(0, Math.floor(overall)));
}
