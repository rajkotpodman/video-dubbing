/**
 * Segmentation windowing (design D5): split long transcripts into 300–500 word windows for the LLM.
 *
 * Window cut points pick the "largest inter-word gap in the lookback zone" — builtin word timestamps
 * already perform segment-aware mapping (inter-segment pauses appear directly in inter-word gaps),
 * and the same holds for faster-whisper / cloud word-level timestamps, so the "largest inter-word gap"
 * naturally aligns with VAD/energy speech segment boundaries; extra-large pauses (≥4s) are treated as
 * chapter-level breaks and cut early once a minimum window is reached, aligning boundaries with natural pauses.
 *
 * Under the verbatim protocol, windows are independent (no cross-window state), so no overlap is needed.
 */

import type { TokenTriple } from '../subtitleSegmentation';
import { parseTime } from '../subtitleSegmentation';
import { RefineWord, cjkCharCount, isMainlyCjk, latinWordCount } from './types';

export interface WindowingOptions {
  /** Start looking for a cut point after reaching this many words/units (default 300). */
  minUnits?: number;
  /** Must cut upon reaching this many words/units (default 500). */
  maxUnits?: number;
  /** Explicit task pause boundary, independent of the usual minimum window size. */
  preserveGapMs?: number;
}

const WINDOW_DEFAULTS: Required<WindowingOptions> = {
  minUnits: 300,
  maxUnits: 500,
  preserveGapMs: Number.POSITIVE_INFINITY,
};

/** Chapter-level pause: cut early when gap ≥ 4s and at least 1/6 of a window has accumulated. */
const HARD_GAP_MS = 4000;

/** Inter-word gap (ms); returns -1 if either side's timestamp is untrusted (excluded as a cut candidate). */
function gapAfter(words: RefineWord[], i: number): number {
  const cur = words[i];
  const next = words[i + 1];
  if (!cur || !next) return -1;
  if (cur.end === null || next.start === null) return -1;
  if (!Number.isFinite(cur.end) || !Number.isFinite(next.start)) return -1;
  return next.start - cur.end;
}

/** Tier 'word': word sequence → list of window slices. */
export function splitWordsIntoWindows(
  words: RefineWord[],
  options?: WindowingOptions,
): RefineWord[][] {
  const opts = { ...WINDOW_DEFAULTS, ...options };
  if (words.length <= opts.maxUnits && !Number.isFinite(opts.preserveGapMs))
    return words.length ? [words] : [];

  const windows: RefineWord[][] = [];
  let windowStart = 0;
  let count = 0;
  let bestGap = -1;
  let bestGapIndex = -1;

  for (let i = 0; i < words.length; i += 1) {
    count += 1;
    const gap = gapAfter(words, i);

    // Chapter-level pause: cut early so window boundaries align with large silences.
    if (
      gap > opts.preserveGapMs ||
      (gap >= HARD_GAP_MS && count >= Math.ceil(opts.minUnits / 6))
    ) {
      windows.push(words.slice(windowStart, i + 1));
      windowStart = i + 1;
      count = 0;
      bestGap = -1;
      bestGapIndex = -1;
      continue;
    }

    // Lookback zone (between min and max): track the largest gap as a candidate cut point.
    if (count >= opts.minUnits && gap > bestGap) {
      bestGap = gap;
      bestGapIndex = i;
    }

    // Reached hard limit: cut at the candidate point (or cut in place if no positive-gap candidate exists).
    if (count >= opts.maxUnits) {
      const cutAt = bestGapIndex >= windowStart ? bestGapIndex : i;
      windows.push(words.slice(windowStart, cutAt + 1));
      windowStart = cutAt + 1;
      count = i - cutAt;
      bestGap = -1;
      bestGapIndex = -1;
    }
  }

  if (windowStart < words.length) {
    windows.push(words.slice(windowStart));
  }
  return windows;
}

/** Estimate "word units" of a cue: char count for CJK, word count for Latin (same metric as length validation). */
function cueUnits(text: string): number {
  return isMainlyCjk(text) ? cjkCharCount(text) : latinWordCount(text);
}

/** Inter-cue gap (seconds → ms); returns -1 if unparseable. */
function cueGapAfter(cues: TokenTriple[], i: number): number {
  const curEnd = parseTime(cues[i]?.[1]);
  const nextStart = parseTime(cues[i + 1]?.[0]);
  if (curEnd === null || nextStart === null) return -1;
  return (nextStart - curEnd) * 1000;
}

/** Tier 'segment': cue list → window index ranges [start, end), with cut points falling only on cue boundaries. */
export function splitCuesIntoWindows(
  cues: TokenTriple[],
  options?: WindowingOptions,
): Array<[number, number]> {
  const opts = { ...WINDOW_DEFAULTS, ...options };
  if (cues.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  let windowStart = 0;
  let units = 0;
  let bestGap = -1;
  let bestGapIndex = -1;

  for (let i = 0; i < cues.length; i += 1) {
    units += cueUnits(cues[i]?.[2] ?? '');
    const gap = cueGapAfter(cues, i);

    if (
      gap > opts.preserveGapMs ||
      (gap >= HARD_GAP_MS && units >= Math.ceil(opts.minUnits / 6))
    ) {
      ranges.push([windowStart, i + 1]);
      windowStart = i + 1;
      units = 0;
      bestGap = -1;
      bestGapIndex = -1;
      continue;
    }

    if (units >= opts.minUnits && gap > bestGap) {
      bestGap = gap;
      bestGapIndex = i;
    }

    if (units >= opts.maxUnits) {
      const cutAt = bestGapIndex >= windowStart ? bestGapIndex : i;
      ranges.push([windowStart, cutAt + 1]);
      // Recompute residual units (cutAt may be earlier than i).
      units = 0;
      for (let j = cutAt + 1; j <= i; j += 1) {
        units += cueUnits(cues[j]?.[2] ?? '');
      }
      windowStart = cutAt + 1;
      bestGap = -1;
      bestGapIndex = -1;
    }
  }

  if (windowStart < cues.length) {
    ranges.push([windowStart, cues.length]);
  }
  return ranges;
}
