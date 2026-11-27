/**
 * Pure function layer for the reference audio quality inspection pipeline (zero fs / electron / ffmpeg dependencies; covered by test:dubbing unit tests).
 *
 * Decision logic for all three stages lives here:
 *  1. analyze  — frame energy + speech segments -> quality report (buildQualityReport / estimateSnrDb)
 *  2. suggest  — sliding-window scoring over speech segments -> recommended segment (suggestCloneSegment)
 *  3. prepare  — silence compression interval planning + auto gain (planSilenceCompression / computeGainDb)
 *
 * File/ffmpeg orchestration is in cloneAudioPipeline.ts; the two layers use the data structures exported from this file as their contract.
 */
import type {
  CloneSegmentSuggestion,
  CloneTargetRange,
  VoiceQualityIssue,
  VoiceQualityReport,
} from '../../../types/voiceClone';

export interface SpeechSegmentMs {
  startMs: number;
  endMs: number;
}

/**
 * Frame-level analysis (20ms granularity), computed by the caller from PCM samples.
 * Frame-level arrays allow re-checking a selected range without re-reading samples (sliced directly via sliceFrameAnalysis).
 */
export interface FrameAnalysis {
  frameMs: number;
  /** Per-frame RMS level (dBFS). */
  frameDb: number[];
  /** Per-frame peak level (dBFS). */
  framePeakDb: number[];
  /** Per-frame near-full-scale (|s| >= 0.985) sample count. */
  frameClipped: number[];
  /** Full-frame sample count (the final frame may be partial). */
  frameSamples: number;
  /** Global peak level (dBFS). */
  peakDb: number;
  /** Near-full-scale sample ratio 0..1. */
  clippingRatio: number;
}

// ── Thresholds (single source of truth for quality grading and auto-processing) ─────

/** Hard lower bound for effective speech (ms): shared minimum across both engines; creation is blocked below this. */
export const CLONE_MIN_SPEECH_MS = 3000;
/** SNR warning threshold (dB): warn "unclear audio" if energy difference between speech and noise frames is below this. */
export const CLONE_SNR_WARN_DB = 15;
/** Clipping warning threshold (ratio of near-full-scale samples). */
export const CLONE_CLIPPING_WARN_RATIO = 0.01;
/** Low-volume threshold (mean speech frame dBFS): prepare applies auto gain below this. */
export const CLONE_LOW_VOLUME_DB = -30;
/** Target speech level (dBFS) and peak protection ceiling for auto gain. */
export const CLONE_GAIN_TARGET_DB = -20;
export const CLONE_GAIN_PEAK_CEILING_DB = -1;
export const CLONE_GAIN_MAX_DB = 20;
/** Speech ratio warning threshold. */
export const CLONE_SPEECH_RATIO_WARN = 0.6;
/** Long silence warning threshold (ms) and compression parameters. */
export const CLONE_LONG_SILENCE_MS = 1500;
export const CLONE_SILENCE_COMPRESS_ABOVE_MS = 800;
export const CLONE_SILENCE_KEEP_MS = 300;
export const CLONE_EDGE_PAD_MS = 150;

// ── Frame analysis ──────────────────────────────────────────────────────────

/** Float32 samples -> frame-level analysis (RMS dB / peak / clipping). */
export function analyzeSampleFrames(
  samples: Float32Array,
  sampleRate: number,
  frameMs = 20,
): FrameAnalysis {
  const samplesPerFrame = Math.max(
    1,
    Math.round((sampleRate * frameMs) / 1000),
  );
  const frameCount = Math.ceil(samples.length / samplesPerFrame);
  const frameDb: number[] = [];
  const framePeakDb: number[] = [];
  const frameClipped: number[] = [];
  let peak = 0;
  let clipped = 0;
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * samplesPerFrame;
    const end = Math.min(samples.length, start + samplesPerFrame);
    let sumSquares = 0;
    let framePeak = 0;
    let frameClip = 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i];
      const abs = Math.abs(s);
      if (abs > framePeak) framePeak = abs;
      if (abs >= 0.985) frameClip += 1;
      sumSquares += s * s;
    }
    if (framePeak > peak) peak = framePeak;
    clipped += frameClip;
    const rms = Math.sqrt(sumSquares / Math.max(1, end - start));
    frameDb.push(20 * Math.log10(Math.max(rms, 1e-8)));
    framePeakDb.push(20 * Math.log10(Math.max(framePeak, 1e-8)));
    frameClipped.push(frameClip);
  }
  return {
    frameMs,
    frameDb,
    framePeakDb,
    frameClipped,
    frameSamples: samplesPerFrame,
    peakDb: 20 * Math.log10(Math.max(peak, 1e-8)),
    clippingRatio: samples.length > 0 ? clipped / samples.length : 0,
  };
}

/**
 * Slice frame analysis (for re-checking a selected range): slice frame-level arrays by interval and recompute peak/clipping over the slice.
 * Range coordinates = timeline of the source audio analyzed (full-file coordinates in the analyze stage).
 */
export function sliceFrameAnalysis(
  frames: FrameAnalysis,
  startMs: number,
  endMs: number,
): FrameAnalysis {
  const from = Math.max(0, Math.floor(startMs / frames.frameMs));
  const to = Math.min(frames.frameDb.length, Math.ceil(endMs / frames.frameMs));
  const frameDb = frames.frameDb.slice(from, to);
  const framePeakDb = frames.framePeakDb.slice(from, to);
  const frameClipped = frames.frameClipped.slice(from, to);
  // Avoid Math.max(...arr): hour-long audio frame count exceeds the function argument limit and causes a stack overflow.
  let peakDb = -160;
  let clipped = 0;
  for (let i = 0; i < framePeakDb.length; i += 1) {
    if (framePeakDb[i] > peakDb) peakDb = framePeakDb[i];
    clipped += frameClipped[i];
  }
  const totalSamples = frameDb.length * frames.frameSamples;
  return {
    frameMs: frames.frameMs,
    frameDb,
    framePeakDb,
    frameClipped,
    frameSamples: frames.frameSamples,
    peakDb,
    clippingRatio: totalSamples > 0 ? clipped / totalSamples : 0,
  };
}

/**
 * Frame energy -> normalized envelope (one bin per binMs, 0..1; linear mapping from a -60dB floor,
 * then re-normalized by the full-clip peak) -- for overall quiet recordings (e.g., far-field lecture recordings
 * measured at -21dB speech), without peak normalization the waveform bars only reach ~60% height and silent
 * regions are barely visible, making range fine-tuning difficult.
 */
export function energyEnvelope(frames: FrameAnalysis, binMs = 100): number[] {
  const perBin = Math.max(1, Math.round(binMs / frames.frameMs));
  const bins: number[] = [];
  let peak = 0;
  for (let i = 0; i < frames.frameDb.length; i += perBin) {
    let max = -Infinity;
    for (let j = i; j < Math.min(frames.frameDb.length, i + perBin); j += 1) {
      if (frames.frameDb[j] > max) max = frames.frameDb[j];
    }
    const v = Math.min(1, Math.max(0, (max + 60) / 60));
    if (v > peak) peak = v;
    bins.push(v);
  }
  if (peak > 0.05 && peak < 1) {
    for (let i = 0; i < bins.length; i += 1) bins[i] = bins[i] / peak;
  }
  return bins;
}

// ── Speech segment utilities ────────────────────────────────────────────────

/**
 * Frame energy -> speech segments (energy-based fallback when silero VAD is unavailable):
 * adaptive threshold (15th-percentile noise floor + 12dB, capped at speech peak - 6dB), bridge short silences <200ms,
 * drop speech fragments <120ms -- same parameters as subtitleTiming.energySpeechSegments,
 * but taking FrameAnalysis as input (pure function, zero fs / electron).
 */
export function energySegmentsFromFrames(
  frames: FrameAnalysis,
): SpeechSegmentMs[] {
  const sorted = frames.frameDb
    .filter((v) => Number.isFinite(v))
    .slice()
    .sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const pick = (ratio: number) =>
    sorted[
      Math.min(
        sorted.length - 1,
        Math.max(0, Math.round((sorted.length - 1) * ratio)),
      )
    ];
  const threshold = Math.max(Math.min(pick(0.15) + 12, pick(0.95) - 6), -55);

  const raw: SpeechSegmentMs[] = [];
  let runStart = -1;
  for (let i = 0; i < frames.frameDb.length; i += 1) {
    const isSpeech = frames.frameDb[i] >= threshold;
    if (isSpeech && runStart < 0) runStart = i;
    else if (!isSpeech && runStart >= 0) {
      raw.push({
        startMs: runStart * frames.frameMs,
        endMs: i * frames.frameMs,
      });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    raw.push({
      startMs: runStart * frames.frameMs,
      endMs: frames.frameDb.length * frames.frameMs,
    });
  }

  const bridged: SpeechSegmentMs[] = [];
  for (const seg of raw) {
    const last = bridged[bridged.length - 1];
    if (last && seg.startMs - last.endMs < 200) last.endMs = seg.endMs;
    else bridged.push({ ...seg });
  }
  return bridged.filter((s) => s.endMs - s.startMs >= 120);
}

/** Clip speech segments to a range and normalize (input must be sorted by start ascending). */
export function clipSegmentsToRange(
  segments: SpeechSegmentMs[],
  startMs: number,
  endMs: number,
): SpeechSegmentMs[] {
  const out: SpeechSegmentMs[] = [];
  for (const seg of segments) {
    const s = Math.max(seg.startMs, startMs);
    const e = Math.min(seg.endMs, endMs);
    if (e > s) out.push({ startMs: s, endMs: e });
  }
  return out;
}

function sumSpeechMs(segments: SpeechSegmentMs[]): number {
  return segments.reduce((acc, s) => acc + (s.endMs - s.startMs), 0);
}

/** Longest silence within the range (including leading and trailing silence). */
export function longestSilenceMs(
  segments: SpeechSegmentMs[],
  startMs: number,
  endMs: number,
): number {
  if (segments.length === 0) return Math.max(0, endMs - startMs);
  let longest = segments[0].startMs - startMs;
  for (let i = 1; i < segments.length; i += 1) {
    longest = Math.max(longest, segments[i].startMs - segments[i - 1].endMs);
  }
  longest = Math.max(longest, endMs - segments[segments.length - 1].endMs);
  return Math.max(0, longest);
}

// ── SNR estimation ──────────────────────────────────────────────────────────

/**
 * SNR estimation (dB): mean speech frame energy - mean non-speech frame energy (averaged in energy domain then converted to dB).
 * Approximate value, sufficient for "clear/noisy" grading: clean recording >25dB, noisy <15dB.
 * Returns snrCeiling when there are no non-speech frames (continuous speaking; cannot estimate noise floor, treated as passing).
 */
export function estimateSnrDb(
  frames: FrameAnalysis,
  segments: SpeechSegmentMs[],
  rangeStartMs: number,
  snrCeiling = 40,
): number {
  let speechEnergy = 0;
  let speechCount = 0;
  let noiseEnergy = 0;
  let noiseCount = 0;
  for (let i = 0; i < frames.frameDb.length; i += 1) {
    const t = rangeStartMs + i * frames.frameMs + frames.frameMs / 2;
    const inSpeech = segments.some((s) => t >= s.startMs && t < s.endMs);
    const energy = Math.pow(10, frames.frameDb[i] / 10);
    if (inSpeech) {
      speechEnergy += energy;
      speechCount += 1;
    } else {
      noiseEnergy += energy;
      noiseCount += 1;
    }
  }
  if (speechCount === 0) return 0;
  if (noiseCount === 0) return snrCeiling;
  const speechDb = 10 * Math.log10(speechEnergy / speechCount);
  const noiseDb = 10 * Math.log10(noiseEnergy / noiseCount);
  return Math.min(snrCeiling, Math.max(0, speechDb - noiseDb));
}

/** Mean speech frame level (dBFS): input for auto-gain decisions (silent frames do not dilute the mean). */
export function speechRmsDb(
  frames: FrameAnalysis,
  segments: SpeechSegmentMs[],
  rangeStartMs: number,
): number {
  let energy = 0;
  let count = 0;
  for (let i = 0; i < frames.frameDb.length; i += 1) {
    const t = rangeStartMs + i * frames.frameMs + frames.frameMs / 2;
    if (!segments.some((s) => t >= s.startMs && t < s.endMs)) continue;
    energy += Math.pow(10, frames.frameDb[i] / 10);
    count += 1;
  }
  if (count === 0) return -80;
  return 10 * Math.log10(energy / count);
}

// ── Quality report ──────────────────────────────────────────────────────────

export interface QualityReportInput {
  rangeStartMs: number;
  rangeEndMs: number;
  /** Speech segments clipped to the range. */
  segments: SpeechSegmentMs[];
  /** Frame analysis within the range. */
  frames: FrameAnalysis;
  /** Engine recommended range (omit to suppress short-for-engine warnings). */
  target?: CloneTargetRange;
}

/** Range quality inspection: single implementation of grading thresholds (error blocks / warning allows / info auto-handled). */
export function buildQualityReport(
  input: QualityReportInput,
): VoiceQualityReport {
  const { rangeStartMs, rangeEndMs, segments, frames, target } = input;
  const durationMs = Math.max(0, rangeEndMs - rangeStartMs);
  const speechMs = sumSpeechMs(segments);
  const speechRatio = durationMs > 0 ? speechMs / durationMs : 0;
  const silenceMs = longestSilenceMs(segments, rangeStartMs, rangeEndMs);
  const rmsDb = speechRmsDb(frames, segments, rangeStartMs);
  const snrDb = estimateSnrDb(frames, segments, rangeStartMs);

  const issues: VoiceQualityIssue[] = [];
  if (speechMs === 0) {
    issues.push({ code: 'no-speech', severity: 'error' });
  } else if (speechMs < CLONE_MIN_SPEECH_MS) {
    issues.push({ code: 'too-short', severity: 'error', value: speechMs });
  } else if (target && speechMs < target.idealMinMs) {
    issues.push({
      code: 'short-for-engine',
      severity: 'warning',
      value: speechMs,
    });
  }
  if (speechMs > 0 && snrDb < CLONE_SNR_WARN_DB) {
    issues.push({
      code: 'low-snr',
      severity: 'warning',
      value: Math.round(snrDb),
    });
  }
  if (frames.clippingRatio > CLONE_CLIPPING_WARN_RATIO) {
    issues.push({
      code: 'clipping',
      severity: 'warning',
      value: Math.round(frames.clippingRatio * 1000) / 1000,
    });
  }
  if (speechMs > 0 && rmsDb < CLONE_LOW_VOLUME_DB) {
    issues.push({
      code: 'low-volume',
      severity: 'info',
      value: Math.round(rmsDb),
    });
  }
  if (speechMs > 0 && speechRatio < CLONE_SPEECH_RATIO_WARN) {
    issues.push({
      code: 'low-speech-ratio',
      severity: 'warning',
      value: Math.round(speechRatio * 100) / 100,
    });
  }
  if (silenceMs > CLONE_LONG_SILENCE_MS) {
    issues.push({ code: 'long-silence', severity: 'info', value: silenceMs });
  }

  const verdict = issues.some((i) => i.severity === 'error')
    ? 'poor'
    : issues.some((i) => i.severity === 'warning')
      ? 'fair'
      : 'good';

  return {
    durationMs,
    speechMs,
    speechRatio: Math.round(speechRatio * 1000) / 1000,
    longestSilenceMs: silenceMs,
    rmsDb: Math.round(rmsDb * 10) / 10,
    peakDb: Math.round(frames.peakDb * 10) / 10,
    clippingRatio: Math.round(frames.clippingRatio * 10000) / 10000,
    snrDb: Math.round(snrDb * 10) / 10,
    verdict,
    issues,
  };
}

// ── Auto segment selection ──────────────────────────────────────────────────

/**
 * High-percentile speech frame level baseline across the full file (90th percentile dB): reference for energy-aware segment selection.
 * Relative reference (instead of an absolute threshold) adapts to overall quiet recordings -- the loudest speaking areas still get full score.
 */
export function speechLevelReferenceDb(
  frames: FrameAnalysis,
  segments: SpeechSegmentMs[],
): number {
  const values: number[] = [];
  for (const seg of segments) {
    const from = Math.max(0, Math.floor(seg.startMs / frames.frameMs));
    const to = Math.min(
      frames.frameDb.length,
      Math.ceil(seg.endMs / frames.frameMs),
    );
    for (let i = from; i < to; i += 1) values.push(frames.frameDb[i]);
  }
  if (values.length === 0) return -30;
  values.sort((a, b) => a - b);
  return values[
    Math.min(values.length - 1, Math.round((values.length - 1) * 0.9))
  ];
}

/**
 * Sliding-window scoring to recommend the best segment: anchor window at each speech segment start, absorb speech forward until reaching
 * the engine's recommended duration (idealMax) or hitting the hard upper limit; align window end to speech segment boundaries (without splitting words;
 * if a single segment itself exceeds the max, truncate within the segment to the recommended upper limit -- continuous speech has no boundary to align to).
 * Score = speechRatio * speechSufficiency * energyTerm - longSilencePenalty:
 * - sufficiency = min(1, speechMs / idealMax), ensuring "more speech" beats "compact but short";
 * - energyTerm (when frames provided) = attenuation of window speech level relative to full-file 90th percentile
 *   (full score within -4dB, drops to 0 at -16dB) -- VAD also marks breathy/faint far-field voice as speech,
 *   so ratio alone picks inaudible regions (observed in a 2.4h lecture recording); energyTerm pulls selection back to
 *   loud, clear speaking regions. Returns null if there are no speech segments.
 */
export function suggestCloneSegment(
  segments: SpeechSegmentMs[],
  totalMs: number,
  target: CloneTargetRange,
  frames?: FrameAnalysis,
): CloneSegmentSuggestion | null {
  if (segments.length === 0) return null;
  const referenceDb = frames ? speechLevelReferenceDb(frames, segments) : null;

  let best: CloneSegmentSuggestion | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const startMs = Math.max(0, segments[i].startMs - CLONE_EDGE_PAD_MS);
    let speech = 0;
    let endMs = segments[i].endMs;
    for (let j = i; j < segments.length; j += 1) {
      const segLen = segments[j].endMs - segments[j].startMs;
      const candidateEnd = Math.min(
        segments[j].endMs + CLONE_EDGE_PAD_MS,
        totalMs,
      );
      const windowLen = candidateEnd - startMs;
      if (windowLen > target.maxMs) {
        if (j > i) break;
        // First segment alone exceeds max length: truncate within the segment to the recommended upper limit.
        endMs = Math.min(startMs + target.idealMaxMs, totalMs);
        speech = Math.max(0, endMs - segments[j].startMs);
        break;
      }
      speech += segLen;
      endMs = candidateEnd;
      // Stop once speech duration reaches the recommended range (do not over-extend: overly long reference degrades clone quality).
      if (speech >= target.idealMaxMs) break;
    }
    const windowMs = endMs - startMs;
    if (windowMs <= 0) continue;
    const clipped = clipSegmentsToRange(segments, startMs, endMs);
    const windowSpeech = sumSpeechMs(clipped);
    const ratio = windowSpeech / windowMs;
    const silence = longestSilenceMs(clipped, startMs, endMs);
    const sufficiency = Math.min(1, windowSpeech / target.idealMaxMs);
    let energyTerm = 1;
    if (frames && referenceDb !== null) {
      const windowFrames = sliceFrameAnalysis(frames, startMs, endMs);
      const windowDb = speechRmsDb(windowFrames, clipped, startMs);
      energyTerm = Math.min(
        1,
        Math.max(0, (windowDb - (referenceDb - 16)) / 12),
      );
    }
    const score =
      ratio * sufficiency * energyTerm -
      Math.max(0, silence - CLONE_SILENCE_COMPRESS_ABOVE_MS) / 10000;
    if (!best || score > best.score + 1e-6) {
      best = {
        startMs: Math.round(startMs),
        endMs: Math.round(endMs),
        score: Math.round(score * 1000) / 1000,
      };
    }
  }
  return best;
}

// ── Finalization processing plan (prepare) ──────────────────────────────────

export interface KeepInterval {
  startMs: number;
  endMs: number;
}

/**
 * Silence compression interval planning: takes speech segments within the selected range (range-relative coordinates) and outputs keep intervals --
 * leading/trailing silence is trimmed to edgePad, and internal silences > compressAbove are compressed to keep
 * (leaving half after the end of speech and half before the next speech segment). Concatenating them yields the final reference audio.
 */
export function planSilenceCompression(
  segments: SpeechSegmentMs[],
  rangeMs: number,
  opts?: {
    compressAboveMs?: number;
    keepMs?: number;
    edgePadMs?: number;
  },
): KeepInterval[] {
  const compressAbove =
    opts?.compressAboveMs ?? CLONE_SILENCE_COMPRESS_ABOVE_MS;
  const keep = opts?.keepMs ?? CLONE_SILENCE_KEEP_MS;
  const edgePad = opts?.edgePadMs ?? CLONE_EDGE_PAD_MS;
  if (segments.length === 0) {
    return rangeMs > 0 ? [{ startMs: 0, endMs: rangeMs }] : [];
  }

  const intervals: KeepInterval[] = [];
  let cursor = Math.max(0, segments[0].startMs - edgePad);
  let openStart = cursor;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const next = segments[i + 1];
    const segEnd = Math.min(rangeMs, seg.endMs);
    if (!next) {
      intervals.push({
        startMs: openStart,
        endMs: Math.min(rangeMs, segEnd + edgePad),
      });
      break;
    }
    const gap = next.startMs - segEnd;
    if (gap > compressAbove) {
      // Split: leave keep/2 after speech end and keep/2 before the next speech segment.
      intervals.push({ startMs: openStart, endMs: segEnd + keep / 2 });
      openStart = next.startMs - keep / 2;
    }
    cursor = segEnd;
  }
  return intervals
    .map((iv) => ({
      startMs: Math.max(0, Math.round(iv.startMs)),
      endMs: Math.min(rangeMs, Math.round(iv.endMs)),
    }))
    .filter((iv) => iv.endMs > iv.startMs);
}

/**
 * Auto gain (dB): boosts speech level to the target level when below CLONE_LOW_VOLUME_DB,
 * doubly clamped by peak protection (post-gain peak <= ceiling) and max gain; returns 0 if no gain is needed.
 */
export function computeGainDb(rmsDb: number, peakDb: number): number {
  if (rmsDb >= CLONE_LOW_VOLUME_DB) return 0;
  const wanted = CLONE_GAIN_TARGET_DB - rmsDb;
  const peakRoom = CLONE_GAIN_PEAK_CEILING_DB - peakDb;
  const gain = Math.min(wanted, peakRoom, CLONE_GAIN_MAX_DB);
  return gain > 0 ? Math.round(gain * 10) / 10 : 0;
}
