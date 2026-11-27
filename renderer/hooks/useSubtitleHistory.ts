/**
 * Command-pattern undo history: unified contiguous range diff command stack.
 * Single-line edits / merges / splits / batch replacements are all represented as the same command type,
 * reducing memory usage from O(n * historyCount) for full-array snapshots to O(changedRows * historyCount).
 */

import { useCallback, useRef, useState } from 'react';
import type { QualityReviewState } from '../../types/qualityReview';
import { Subtitle } from './useSubtitles';
import {
  normalizePrimarySpeakerId,
  normalizeSpeakerIds,
  speakerListsEqual,
  type SpeakerInfo,
} from '../../types/proofreadData';

export interface RangeCommand {
  /** Range start index (in the array before applying the command) */
  start: number;
  /** Original rows restored on undo */
  removed: Subtitle[];
  /** New rows applied on redo */
  inserted: Subtitle[];
}

interface ProofreadCommand {
  qualityBefore?: QualityReviewState;
  qualityAfter?: QualityReviewState;
  range?: RangeCommand;
  speakersBefore?: SpeakerInfo[];
  speakersAfter?: SpeakerInfo[];
}

export interface ProofreadHistoryState {
  qualityReview?: QualityReviewState;
  subtitles: Subtitle[];
  speakers: SpeakerInfo[];
}

const speakerAssignmentEquals = (a: Subtitle, b: Subtitle): boolean => {
  const left = normalizeSpeakerIds(a.speakerIds);
  const right = normalizeSpeakerIds(b.speakerIds);
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index]) &&
    normalizePrimarySpeakerId(a.primarySpeakerId, left) ===
      normalizePrimarySpeakerId(b.primarySpeakerId, right) &&
    a.speakerAssignmentSource === b.speakerAssignmentSource
  );
};

/** Row content equality (used to compute minimal range diffs for batch operations) */
export const subtitleRowEquals = (a: Subtitle, b: Subtitle): boolean =>
  a === b ||
  (a.id === b.id &&
    a.startEndTime === b.startEndTime &&
    (a.sourceContent ?? '') === (b.sourceContent ?? '') &&
    (a.targetContent ?? '') === (b.targetContent ?? '') &&
    a.translationStatus === b.translationStatus &&
    a.translationError === b.translationError &&
    speakerAssignmentEquals(a, b));

/**
 * Compute the minimal contiguous range diff from before to after; returns null if unchanged.
 * Common prefix/suffix rows are skipped by content equality, and the middle segment becomes the command range.
 */
export const computeRangeDiff = (
  before: Subtitle[],
  after: Subtitle[],
): RangeCommand | null => {
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (
    prefix < maxPrefix &&
    subtitleRowEquals(before[prefix], after[prefix])
  ) {
    prefix++;
  }

  let suffix = 0;
  const maxSuffix = Math.min(before.length, after.length) - prefix;
  while (
    suffix < maxSuffix &&
    subtitleRowEquals(
      before[before.length - 1 - suffix],
      after[after.length - 1 - suffix],
    )
  ) {
    suffix++;
  }

  const removed = before.slice(prefix, before.length - suffix);
  const inserted = after.slice(prefix, after.length - suffix);
  if (removed.length === 0 && inserted.length === 0) return null;
  return { start: prefix, removed, inserted };
};

export function useSubtitleHistory() {
  const commandsRef = useRef<ProofreadCommand[]>([]);
  const cursorRef = useRef(0);
  // Only used to trigger a re-render after stack changes so canUndo/canRedo reflect the latest state
  const [, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const push = useCallback(
    (
      cmd: RangeCommand,
      quality?: { before: QualityReviewState; after: QualityReviewState },
    ) => {
      // Push new command: discard the redo branch
      const cmds = commandsRef.current;
      cmds.splice(cursorRef.current);
      cmds.push({
        range: cmd,
        qualityBefore: quality?.before,
        qualityAfter: quality?.after,
      });
      commandsRef.current = cmds;
      cursorRef.current = cmds.length;
      bump();
    },
    [bump],
  );

  const pushDocument = useCallback(
    (
      beforeSubtitles: Subtitle[],
      afterSubtitles: Subtitle[],
      beforeSpeakers: SpeakerInfo[],
      afterSpeakers: SpeakerInfo[],
    ) => {
      const range =
        computeRangeDiff(beforeSubtitles, afterSubtitles) || undefined;
      const speakersChanged = !speakerListsEqual(beforeSpeakers, afterSpeakers);
      if (!range && !speakersChanged) return;
      const cmds = commandsRef.current;
      cmds.splice(cursorRef.current);
      cmds.push({
        range,
        ...(speakersChanged
          ? {
              speakersBefore: beforeSpeakers.map((speaker) => ({ ...speaker })),
              speakersAfter: afterSpeakers.map((speaker) => ({ ...speaker })),
            }
          : {}),
      });
      commandsRef.current = cmds;
      cursorRef.current = cmds.length;
      bump();
    },
    [bump],
  );

  const pushQuality = useCallback(
    (before: QualityReviewState, after: QualityReviewState) => {
      const cmds = commandsRef.current;
      cmds.splice(cursorRef.current);
      cmds.push({ qualityBefore: before, qualityAfter: after });
      cursorRef.current = cmds.length;
      bump();
    },
    [bump],
  );

  const reset = useCallback(() => {
    commandsRef.current = [];
    cursorRef.current = 0;
    bump();
  }, [bump]);

  /** Apply undo: restore both the subtitle range and speaker roster together. */
  const undo = useCallback(
    (
      current: Subtitle[],
      currentSpeakers: SpeakerInfo[],
    ): ProofreadHistoryState | null => {
      if (cursorRef.current <= 0) return null;
      const cmd = commandsRef.current[cursorRef.current - 1];
      const range = cmd.range;
      // Range guard: clear the stack if the command no longer matches the current array to prevent misaligned edits
      if (
        range &&
        (range.start < 0 ||
          range.start + range.inserted.length > current.length)
      ) {
        reset();
        return null;
      }
      const next = range
        ? current
            .slice(0, range.start)
            .concat(
              range.removed,
              current.slice(range.start + range.inserted.length),
            )
        : current;
      cursorRef.current -= 1;
      bump();
      return {
        qualityReview: cmd.qualityBefore,
        subtitles: next,
        speakers: cmd.speakersBefore
          ? cmd.speakersBefore.map((speaker) => ({ ...speaker }))
          : currentSpeakers,
      };
    },
    [bump, reset],
  );

  /** Apply redo: restore both the subtitle range and speaker roster together. */
  const redo = useCallback(
    (
      current: Subtitle[],
      currentSpeakers: SpeakerInfo[],
    ): ProofreadHistoryState | null => {
      if (cursorRef.current >= commandsRef.current.length) return null;
      const cmd = commandsRef.current[cursorRef.current];
      const range = cmd.range;
      if (
        range &&
        (range.start < 0 || range.start + range.removed.length > current.length)
      ) {
        reset();
        return null;
      }
      const next = range
        ? current
            .slice(0, range.start)
            .concat(
              range.inserted,
              current.slice(range.start + range.removed.length),
            )
        : current;
      cursorRef.current += 1;
      bump();
      return {
        qualityReview: cmd.qualityAfter,
        subtitles: next,
        speakers: cmd.speakersAfter
          ? cmd.speakersAfter.map((speaker) => ({ ...speaker }))
          : currentSpeakers,
      };
    },
    [bump, reset],
  );

  return {
    push,
    pushDocument,
    pushQuality,
    undo,
    redo,
    reset,
    canUndo: cursorRef.current > 0,
    canRedo: cursorRef.current < commandsRef.current.length,
  };
}
