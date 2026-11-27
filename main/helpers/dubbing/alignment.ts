import type {
  AlignmentPlan,
  AlignmentPlanItem,
  AlignmentSpeedAction,
} from '../../../types/dubbing';
import {
  ALIGN_ONESHOT_THRESHOLD,
  ALIGN_OVERLONG_THRESHOLD,
} from '../../../types/dubbing';
import type { TtsSpeedControl } from '../../../types/ttsProvider';

/** Original subtitle windows govern automatic fitting; silence borrowing is explicit. */

// ── Input shape (compatible with DubbingCue in types/dubbing.ts to avoid tight main→types coupling) ──

export interface AlignCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  borrowedMs?: number;
}

// ── Slot calculation (Layer 3: gap borrowing + overlap detection) ─────────────

export interface CueSlot {
  index: number;
  /** Original subtitle start time (ms). */
  startMs: number;
  /** Original subtitle end time (ms) — mix mode assigns lanes by original intervals. */
  endMs: number;
  /** Original window plus explicitly approved, still-valid silence borrowing. */
  slotMs: number;
  availableGapMs: number;
  /** Overlaps with the next cue on the timeline (next start is earlier than this end). */
  overlapNext: boolean;
}

/** Trailing padding (ms) for the final slot when total media duration is unknown. */
export const DEFAULT_TAIL_PADDING_MS = 0;

/**
 * Compute the available slot for each cue. Input does not need to be sorted;
 * output is sorted ascending by startMs (ties broken by index).
 * O(n log n), including nested/unsorted overlaps. Unknown media tails are not
 * assumed silent. Prefix maxima exclude the current cue when checking a gap.
 */
export function computeSlots(
  cues: AlignCue[],
  opts?: { mediaDurationMs?: number; tailPaddingMs?: number },
): CueSlot[] {
  const ordered = [...cues].sort(
    (a, b) => a.startMs - b.startMs || a.index - b.index,
  );
  const mediaEnd = opts?.mediaDurationMs;
  if (mediaEnd !== undefined && (!Number.isFinite(mediaEnd) || mediaEnd < 0))
    throw new Error('Invalid media duration');
  const boundedEnd = (cue: AlignCue) =>
    Math.max(cue.startMs, Math.min(cue.endMs, mediaEnd ?? Infinity));
  const prefix: Array<Array<{ index: number; end: number }>> = [[]];
  const indexes = new Set<number>();
  for (const cue of ordered) {
    if (
      !Number.isFinite(cue.startMs) ||
      !Number.isFinite(cue.endMs) ||
      cue.startMs < 0 ||
      cue.endMs < cue.startMs ||
      indexes.has(cue.index)
    )
      throw new Error('Invalid dubbing subtitle interval');
    indexes.add(cue.index);
    prefix.push(
      [
        ...prefix[prefix.length - 1],
        {
          index: cue.index,
          end:
            boundedEnd(cue) +
            (Number.isFinite(cue.borrowedMs)
              ? Math.max(0, cue.borrowedMs!)
              : 0),
        },
      ]
        .sort((a, b) => b.end - a.end)
        .slice(0, 2),
    );
  }
  return ordered.map((cue, i) => {
    const end = boundedEnd(cue);
    const ownDuration = end - cue.startMs;
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ordered[mid].startMs < end) low = mid + 1;
      else high = mid;
    }
    const occupied = prefix[low].some(
      (entry) => entry.index !== cue.index && entry.end > end,
    );
    const nextStart = Math.min(
      ordered[low]?.startMs ?? Infinity,
      mediaEnd ?? Infinity,
    );
    const availableGapMs =
      ownDuration > 0 && !occupied && Number.isFinite(nextStart)
        ? Math.max(0, nextStart - end)
        : 0;
    const borrowed = cue.borrowedMs ?? 0;
    return {
      index: cue.index,
      startMs: cue.startMs,
      endMs: cue.endMs,
      slotMs:
        ownDuration +
        (Number.isFinite(borrowed) && borrowed > 0 && borrowed <= availableGapMs
          ? borrowed
          : 0),
      availableGapMs,
      overlapNext: i < ordered.length - 1 && ordered[i + 1].startMs < cue.endMs,
    };
  });
}

// ── Duration estimation & calibration (Layer 1 inputs) ────────────────────────

/** Speech rate baseline (chars/sec). Initial values from Phase 0 kokoro benchmark (speed-curve.mjs). */
export interface SpeechRates {
  /** CJK speech rate (chars/sec). */
  cjkCharsPerSec: number;
  /** Other (Latin, etc.) speech rate (chars/sec, spaces counted as characters). */
  latinCharsPerSec: number;
}

export const DEFAULT_SPEECH_RATES: SpeechRates = {
  cjkCharsPerSec: 4.1,
  latinCharsPerSec: 17.3,
};

const CJK_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;

/**
 * Estimate synthesized duration (ms): convert CJK and other characters separately
 * using their speech rate baselines and sum them (mixed Chinese/English is common,
 * and a single baseline causes systematic bias). Whitespace is ignored.
 */
export function estimateDurationMs(
  text: string,
  rates: SpeechRates = DEFAULT_SPEECH_RATES,
): number {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (CJK_RE.test(ch)) cjk++;
    else latin++;
  }
  const sec = cjk / rates.cjkCharsPerSec + latin / rates.latinCharsPerSec;
  return Math.round(sec * 1000);
}

/**
 * Runtime calibration: adjust subsequent estimates using sum(measured) / sum(estimated)
 * from already-synthesized lines. Pure data object + pure functions; state is held by the caller (processor).
 */
export interface RateCalibration {
  totalEstimatedMs: number;
  totalMeasuredMs: number;
}

export function createCalibration(): RateCalibration {
  return { totalEstimatedMs: 0, totalMeasuredMs: 0 };
}

/** Record result after synthesizing a line (measured should be the 1.0x equivalent duration: measured * appliedSpeed). */
export function updateCalibration(
  cal: RateCalibration,
  estimatedMs: number,
  measuredMs: number,
): RateCalibration {
  return {
    totalEstimatedMs: cal.totalEstimatedMs + estimatedMs,
    totalMeasuredMs: cal.totalMeasuredMs + measuredMs,
  };
}

/** Calibrated estimate: returns the raw estimate when samples are insufficient (< 3s estimated total). */
export function calibratedEstimate(
  estimatedMs: number,
  cal: RateCalibration,
): number {
  if (cal.totalEstimatedMs < 3000 || cal.totalMeasuredMs <= 0) {
    return estimatedMs;
  }
  return Math.round((estimatedMs * cal.totalMeasuredMs) / cal.totalEstimatedMs);
}

// ── Layer 1: pre-synthesis speed control decision ─────────────────────────────

export interface SpeedDecision {
  /** Synthesis speed (native/ssml engines; 1 = normal speed). */
  preSpeed: number;
  /** Requires post-synthesis recheck (Layer 2). */
  needsRecheck: boolean;
  /** Estimate already exceeds threshold (overlong candidate; verified by measurement). */
  estimatedOverlong: boolean;
  /** Estimated ratio (duration / slot). */
  ratio: number;
}

/**
 * Estimates may inform UI, but must never alter the user's requested TTS speed.
 */
export function decideSpeedAction(
  estimatedMs: number,
  slotMs: number,
  _speedControl: TtsSpeedControl,
): SpeedDecision {
  if (estimatedMs <= 0) {
    return {
      preSpeed: 1,
      needsRecheck: false,
      estimatedOverlong: false,
      ratio: 0,
    };
  }
  const ratio = slotMs > 0 ? estimatedMs / slotMs : Number.POSITIVE_INFINITY;
  return {
    preSpeed: 1,
    needsRecheck: true,
    estimatedOverlong: ratio > ALIGN_ONESHOT_THRESHOLD,
    ratio,
  };
}

// ── Layer 2: recheck decision (measurement-driven) ────────────────────────────

export type RecheckDecision =
  | { type: 'fit'; padMs: number }
  | { type: 'atempo'; factor: number }
  | { type: 'overlong'; requiredFactor: number; residualFactor: number };

/** Measured excess <=15% is pitch-preserving DSP; larger excess needs a decision. */
export function recheckAfterSynthesis(
  measuredMs: number,
  slotMs: number,
  appliedSpeed: number,
  _opts: { canResynthesize: boolean; alreadyResynthesized?: boolean },
): RecheckDecision {
  if (measuredMs <= 0) return { type: 'fit', padMs: Math.max(0, slotMs) };
  if (slotMs <= 0) {
    return {
      type: 'overlong',
      requiredFactor: Number.POSITIVE_INFINITY,
      residualFactor: Number.POSITIVE_INFINITY,
    };
  }
  const residual = measuredMs / slotMs;
  if (residual <= 1) {
    return { type: 'fit', padMs: Math.max(0, slotMs - measuredMs) };
  }
  const requiredFactor = appliedSpeed * residual;
  if (requiredFactor > ALIGN_OVERLONG_THRESHOLD + 1e-9) {
    return { type: 'overlong', requiredFactor, residualFactor: residual };
  }
  return { type: 'atempo', factor: residual };
}

// ── Final slot planning (cursor walk: resolve overlap/overflow by shifting) ────

export interface FinalCue {
  index: number;
  startMs: number;
  /** Measured final duration (ms, after any speed adjustment). */
  durationMs: number;
  action: AlignmentSpeedAction;
  /** Still exceeds threshold after recheck and not accepted by the user (added to list). */
  overlong: boolean;
}

/**
 * Produce the final AlignmentPlan: walk in start order with per-lane cursors.
 * - Lane assignment (overlapMode='mix'): greedy partitioning by **original subtitle
 *   intervals** — place into the lowest-numbered lane where "last placed original end <= this
 *   line's original start", or open a new lane if none fits; 'shift' (default) places all on
 *   lane 0. Assignment uses the original timeline (not synthesized duration) so non-overlapping
 *   subtitles yield identical plans in both modes (synthesis overflow still shifts within the lane).
 * - Per-lane targetStart = max(original start, lane cursor): subsequent lines that overlap
 *   (or overflow in shift mode) shift forward; truncate mode caps occupied duration at the slot
 *   (timeline-anchored), while shift mode occupies the full duration and shifts subsequent lines
 *   on the same lane (paired with shifted subtitle export).
 */
export function buildAlignmentPlan(
  finals: FinalCue[],
  slots: CueSlot[],
  opts: {
    overflow: 'truncate' | 'shift';
    overlapMode?: 'shift' | 'mix';
  },
): AlignmentPlan {
  const slotByIndex = new Map(slots.map((s) => [s.index, s]));
  const ordered = [...finals].sort((a, b) => {
    const sa = slotByIndex.get(a.index);
    const sb = slotByIndex.get(b.index);
    return (
      (sa?.startMs ?? a.startMs) - (sb?.startMs ?? b.startMs) ||
      a.index - b.index
    );
  });
  const mix = opts.overlapMode === 'mix';

  const items: AlignmentPlanItem[] = [];
  const overlongIndexes: number[] = [];
  const overlapIndexes: number[] = [];
  /** Original subtitle interval ends per lane (for lane assignment) and concat cursors (for shift resolution). */
  const laneOrigEnds: number[] = [];
  const laneCursors: number[] = [];

  for (const cue of ordered) {
    const slot = slotByIndex.get(cue.index);
    const slotMs = slot?.slotMs ?? Math.max(0, cue.durationMs);
    const origStart = slot?.startMs ?? cue.startMs;
    const origEnd = Math.max(
      origStart,
      slot?.endMs ?? cue.startMs + Math.max(0, cue.durationMs),
    );

    let lane = 0;
    if (mix) {
      lane = laneOrigEnds.findIndex((end) => end <= origStart);
      if (lane < 0) lane = laneOrigEnds.length;
    }
    if (laneOrigEnds.length <= lane) {
      laneOrigEnds.length = lane + 1;
      laneCursors.length = lane + 1;
      laneOrigEnds[lane] = 0;
      laneCursors[lane] = 0;
    }
    laneOrigEnds[lane] = Math.max(laneOrigEnds[lane], origEnd);

    const targetStartMs = Math.max(cue.startMs, laneCursors[lane]);
    const shifted = targetStartMs > cue.startMs;
    const durationMs =
      opts.overflow === 'truncate'
        ? Math.min(cue.durationMs, slotMs)
        : cue.durationMs;
    const ratio =
      slotMs > 0 ? cue.durationMs / slotMs : Number.POSITIVE_INFINITY;
    const overlap = Boolean(slot?.overlapNext) || shifted;

    items.push({
      index: cue.index,
      targetStartMs,
      durationMs,
      slotMs,
      ratio,
      action: cue.action,
      padMs: Math.max(0, slotMs - durationMs),
      overlong: cue.overlong,
      overlap,
      lane,
    });
    if (cue.overlong) overlongIndexes.push(cue.index);
    if (overlap) overlapIndexes.push(cue.index);
    laneCursors[lane] = targetStartMs + durationMs;
  }

  return { items, overlongIndexes, overlapIndexes };
}

/**
 * Shift subtitle timeline: generate new cue timings from planned occupancy
 * (used for exporting shifted SRT). Returns [index, startMs, endMs]; text is
 * backfilled by the caller by index.
 */
export function shiftedTimeline(
  plan: AlignmentPlan,
): Array<{ index: number; startMs: number; endMs: number }> {
  return plan.items.map((item) => ({
    index: item.index,
    startMs: item.targetStartMs,
    endMs: item.targetStartMs + item.durationMs,
  }));
}
