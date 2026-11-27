/**
 * Physical guardrails for the segmentation pass (design D8): semantics belong to the LLM, physics belong to rules.
 *
 * LLM-segmented cues pass sequentially through:
 *  1) Hard-cap re-splitting—oversized/over-duration cues are re-split on authentic word timestamps
 *     via groupTokenCues on the word-level path (gap splitting disabled: semantic groups may legally
 *     span pauses, leaving only width/duration/punctuation active); cues without word-level support
 *     fall back to proportional interpolation via resplitSubtitleCues;
 *  2) mergeShortCues to reclaim single-character/short fragments;
 *  3) enforceMinDisplayDuration to ensure minimum readable display time.
 *
 * Consequently, no final cue can exceed the task's active width/duration caps—the quality floor of
 * refinement is guaranteed to be at least the rule-based pipeline.
 */

import {
  GroupTokenCuesOptions,
  MergeShortCuesOptions,
  TokenTriple,
  enforceMinDisplayDuration,
  groupTokenCues,
  mergeShortCues,
  parseTime,
  resplitSubtitleCues,
  tokensToTriples,
  visualWidth,
  getMinDisplayDurationOptions,
} from '../subtitleSegmentation';
import type { AlignedCue, RefineWord } from './types';

export interface GuardOptions {
  /** Task-level cue grouping options (same source as engine-side getSubtitleCueOptions). */
  cueOptions?: GroupTokenCuesOptions;
  /** Task-level short-cue merging options (same source as engine-side getMergeShortCueOptions). */
  mergeOptions?: MergeShortCuesOptions;
  preserveSpeechPauses?: boolean;
}

const DEFAULT_MAX_WIDTH = 40;
const DEFAULT_MAX_DURATION_SECONDS = 8;

/** RefineWord (milliseconds) -> TokenTriple, for re-splitting via groupTokenCues. */
function wordsToTokenTriples(words: RefineWord[]): TokenTriple[] {
  return tokensToTriples(
    words.map((w) => ({
      text: w.text ?? '',
      t0: w.start === null ? Number.NaN : w.start,
      t1: w.end === null ? Number.NaN : w.end,
    })),
  );
}

function cueDurationSeconds(cue: TokenTriple): number {
  const start = parseTime(cue?.[0]);
  const end = parseTime(cue?.[1]);
  if (start === null || end === null) return 0;
  return Math.max(0, end - start);
}

export function applySegmentationGuards(
  aligned: AlignedCue[],
  options: GuardOptions = {},
): TokenTriple[] {
  const maxWidth = options.cueOptions?.maxWidth ?? DEFAULT_MAX_WIDTH;
  const maxDuration =
    options.cueOptions?.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;

  const resplit: TokenTriple[] = [];
  for (const item of aligned) {
    const text = (item.cue?.[2] ?? '').trim();
    if (!text) continue;
    const overWidth = Number.isFinite(maxWidth) && visualWidth(text) > maxWidth;
    const overDuration = cueDurationSeconds(item.cue) > maxDuration;
    const crossesPause =
      options.preserveSpeechPauses === true &&
      item.words?.some((word, index, words) => {
        const previous = words[index - 1];
        return (
          previous?.end != null &&
          word.start != null &&
          word.start - previous.end >
            (options.cueOptions?.maxGapSeconds ?? 0.5) * 1000
        );
      });
    if (!overWidth && !overDuration && !crossesPause) {
      resplit.push(item.cue);
      continue;
    }

    if (item.words && item.words.length > 0) {
      // Keep semantic grouping across gaps unless the task explicitly preserves
      // pauses. Width/duration cuts always retain authentic word timestamps.
      const regrouped = groupTokenCues(wordsToTokenTriples(item.words), {
        ...options.cueOptions,
        maxGapSeconds: options.preserveSpeechPauses
          ? (options.cueOptions?.maxGapSeconds ?? 0.5)
          : Number.POSITIVE_INFINITY,
      });
      if (regrouped.length > 0) {
        resplit.push(...regrouped);
        continue;
      }
    }
    // No word-level support (approximate mode / defensive fallback): text-level proportional interpolation.
    resplit.push(
      ...resplitSubtitleCues([item.cue], {
        maxSubtitleChars: Number.isFinite(maxWidth) ? maxWidth : -1,
        subtitleMaxDuration: maxDuration,
      }),
    );
  }

  const merged = mergeShortCues(resplit, {
    ...options.mergeOptions,
    maxDurationSeconds: maxDuration,
    ...(options.preserveSpeechPauses ? { maxJoinGapSeconds: 0 } : {}),
  });
  return enforceMinDisplayDuration(
    merged,
    getMinDisplayDurationOptions({
      preserveSpeechPauses: options.preserveSpeechPauses,
      subtitleMaxDuration: maxDuration,
    }),
  );
}
