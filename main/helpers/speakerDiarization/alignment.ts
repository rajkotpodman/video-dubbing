/**
 * Pure-function alignment between speaker diarization results and subtitle cues.
 *
 * sherpa returns speaker segments timed in seconds; subtitles internally use milliseconds.
 * For each subtitle, accumulate each speaker's coverage duration by time overlap, picking the
 * longest-covering speaker as primary. If a second speaker also covers a sufficiently long interval,
 * keep them as an overlapping speaker rather than silently attributing multi-speaker speech to one person.
 */

export interface SpeakerDiarizationSegment {
  start: number;
  end: number;
  speaker: number;
}

export interface TimedSubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface SpeakerAssignment {
  /** Zero-based sherpa speaker id, sorted descending by coverage duration on this cue. */
  speakers: number[];
  /** Total coverage duration (seconds) across all valid diarization segments for this cue. */
  coveredSeconds: number;
}

export interface SpeakerAlignmentOptions {
  /** Minimum ratio of the cue that must be covered for a match to be considered valid. */
  minCoverageRatio?: number;
  /** Minimum coverage duration in seconds for a match to be considered valid. */
  minCoverageSeconds?: number;
  /** Secondary speaker ratio relative to primary speaker required to mark as overlapping. */
  overlapRelativeRatio?: number;
  /** Minimum coverage duration in seconds for a secondary speaker to be marked as overlapping. */
  overlapMinSeconds?: number;
}

const DEFAULT_OPTIONS: Required<SpeakerAlignmentOptions> = {
  minCoverageRatio: 0.08,
  minCoverageSeconds: 0.08,
  overlapRelativeRatio: 0.3,
  overlapMinSeconds: 0.18,
};

const SPEAKER_PREFIX = /^\[Speaker\s+\d+(?:\s*\+\s*Speaker\s+\d+)*\]\s*/i;

/**
 * Remove speaker prefixes written by this feature. Used for both idempotent subtitle retries
 * and TTS text boundaries; other bracketed text (such as stage directions) is preserved.
 */
export function stripSpeakerLabelPrefix(text: string): string {
  return (text || '').replace(SPEAKER_PREFIX, '');
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function normalizeDiarizationSegments(
  segments: SpeakerDiarizationSegment[],
): SpeakerDiarizationSegment[] {
  return (segments || [])
    .filter(
      (segment) =>
        finiteNonNegative(segment.start) &&
        Number.isFinite(segment.end) &&
        segment.end > segment.start &&
        Number.isInteger(segment.speaker) &&
        segment.speaker >= 0,
    )
    .map((segment) => ({ ...segment }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

export function alignSpeakersToCues(
  cues: TimedSubtitleCue[],
  rawSegments: SpeakerDiarizationSegment[],
  options: SpeakerAlignmentOptions = {},
): SpeakerAssignment[] {
  const config = { ...DEFAULT_OPTIONS, ...options };
  const segments = normalizeDiarizationSegments(rawSegments);

  return cues.map((cue) => {
    const start = Math.max(0, cue.startMs / 1000);
    const end = Math.max(start, cue.endMs / 1000);
    const duration = end - start;
    if (!Number.isFinite(duration) || duration <= 0) {
      return { speakers: [], coveredSeconds: 0 };
    }

    const overlapBySpeaker = new Map<number, number>();
    for (const segment of segments) {
      if (segment.end <= start) continue;
      if (segment.start >= end) break;
      const overlap = Math.max(
        0,
        Math.min(end, segment.end) - Math.max(start, segment.start),
      );
      if (overlap <= 0) continue;
      overlapBySpeaker.set(
        segment.speaker,
        (overlapBySpeaker.get(segment.speaker) || 0) + overlap,
      );
    }

    const ranked = Array.from(overlapBySpeaker.entries()).sort(
      (a, b) => b[1] - a[1] || a[0] - b[0],
    );
    const primary = ranked[0];
    if (!primary) return { speakers: [], coveredSeconds: 0 };

    const [primarySpeaker, primarySeconds] = primary;
    const minimumPrimary = Math.max(
      config.minCoverageSeconds,
      duration * config.minCoverageRatio,
    );
    if (primarySeconds < minimumPrimary) {
      return {
        speakers: [],
        coveredSeconds: ranked.reduce((sum, [, seconds]) => sum + seconds, 0),
      };
    }

    const speakers = [primarySpeaker];
    for (const [speaker, seconds] of ranked.slice(1)) {
      if (
        seconds >= config.overlapMinSeconds &&
        seconds >= primarySeconds * config.overlapRelativeRatio
      ) {
        speakers.push(speaker);
      }
    }

    return {
      speakers,
      coveredSeconds: ranked.reduce((sum, [, seconds]) => sum + seconds, 0),
    };
  });
}

export function speakerLabel(speakers: number[]): string {
  return speakers
    .map((speaker) => `Speaker ${Math.max(0, Math.trunc(speaker)) + 1}`)
    .join(' + ');
}

/**
 * The sidecar exposes 1-based speaker IDs consistent with labels (Speaker 1 => 1).
 * Unmatched cues return an empty array, and callers omit the field during serialization.
 */
export function speakerIdsForCues(
  cues: TimedSubtitleCue[],
  segments: SpeakerDiarizationSegment[],
  options?: SpeakerAlignmentOptions,
): number[][] {
  return alignSpeakersToCues(cues, segments, options).map((assignment) =>
    assignment.speakers.map((speaker) => speaker + 1),
  );
}

/**
 * Prepend a stable, language-neutral human-readable speaker prefix to subtitles.
 * Leaves text unchanged for unknown speakers; repeated runs strip any previous prefix
 * written by this feature first, ensuring retry/re-alignment idempotency.
 */
export function annotateCuesWithSpeakers(
  cues: TimedSubtitleCue[],
  segments: SpeakerDiarizationSegment[],
  options?: SpeakerAlignmentOptions,
): TimedSubtitleCue[] {
  const assignments = alignSpeakersToCues(cues, segments, options);
  return cues.map((cue, index) => {
    const text = stripSpeakerLabelPrefix(cue.text || '');
    const speakers = assignments[index]?.speakers || [];
    if (speakers.length === 0) return { ...cue, text };
    return {
      ...cue,
      text: `[${speakerLabel(speakers)}] ${text}`.trimEnd(),
    };
  });
}
