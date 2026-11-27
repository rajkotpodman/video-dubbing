import type { IFormData } from './types';

export const SPEAKER_DIARIZATION_MIN_COUNT = 2;
export const SPEAKER_DIARIZATION_MAX_COUNT = 8;
export const SPEAKER_DIARIZATION_METADATA_SAVE_FAILED =
  'SPEAKER_DIARIZATION_METADATA_SAVE_FAILED';

/** When inference has results, the sidecar is the persistence boundary for metadata mode, so failures must raise an explicit warning. */
export function getSpeakerDiarizationMetadataWarning(
  hasSegments: boolean,
  persisted: boolean,
): typeof SPEAKER_DIARIZATION_METADATA_SAVE_FAILED | undefined {
  return hasSegments && !persisted
    ? SPEAKER_DIARIZATION_METADATA_SAVE_FAILED
    : undefined;
}

const SPEAKER_DIARIZATION_CONFIG_KEYS = [
  'speakerDiarization',
  'speakerDiarizationCount',
  'speakerDiarizationEmbedInSubtitle',
] as const;

/** Runtime only accepts 2-8 exposed by the UI; all other values fall back to auto-clustering (-1). */
export function normalizeSpeakerDiarizationCount(value: unknown): number {
  const count = Number(value);
  return Number.isInteger(count) &&
    count >= SPEAKER_DIARIZATION_MIN_COUNT &&
    count <= SPEAKER_DIARIZATION_MAX_COUNT
    ? count
    : -1;
}

/** Defaults to false so legacy snapshots or new users do not silently pollute delivered subtitles. */
export function shouldEmbedSpeakerLabels(
  config:
    | Pick<IFormData, 'speakerDiarizationEmbedInSubtitle'>
    | null
    | undefined,
): boolean {
  return config?.speakerDiarizationEmbedInSubtitle === true;
}

/** Embedded subtitles can skip ASR, but speaker diarization still requires the full media audio. */
export function shouldExtractAudioForEmbeddedSubtitle(
  config:
    | Pick<IFormData, 'speakerDiarization' | 'dub' | 'compose' | 'recipeName'>
    | null
    | undefined,
): boolean {
  return config?.speakerDiarization === true;
}

/** Shared speaker ID normalization for proofreading operations such as merging and splitting. */
export function mergeSpeakerIds(
  ...groups: Array<readonly number[] | null | undefined>
): number[] {
  return Array.from(
    new Set(
      groups
        .flatMap((group) => group || [])
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ).sort((a, b) => a - b);
}

export interface SpeakerMetadataCueRange {
  startMs: number;
  endMs: number;
  speakerIds?: readonly number[];
}

/**
 * Re-collect speaker metadata from overlapping legacy sidecar cues after timeline edits.
 * If no old cue overlaps the new range, keep the line's existing values to avoid losing info on pure shifts.
 */
export function realignSpeakerIdsForCue(
  startMs: number,
  endMs: number,
  existingCues: readonly SpeakerMetadataCueRange[],
  fallback?: readonly number[],
): number[] {
  const overlapping = existingCues
    .filter(
      (cue) => Math.max(startMs, cue.startMs) < Math.min(endMs, cue.endMs),
    )
    .map((cue) => cue.speakerIds);
  const aligned = mergeSpeakerIds(...overlapping);
  return aligned.length ? aligned : mergeSpeakerIds(fallback);
}

/** Media pipelines support roles before dubbing/composition; text-only tasks do not. */
export function supportsSpeakerDiarizationTask(
  config: Pick<IFormData, 'taskType'> | null | undefined,
): boolean {
  return config?.taskType !== 'translateOnly';
}

/** Remove inapplicable audio analysis settings from text-only submissions. */
export function stripSpeakerDiarizationConfig<T extends Record<string, any>>(
  config: T,
): T {
  const next = { ...config };
  for (const key of SPEAKER_DIARIZATION_CONFIG_KEYS) {
    delete next[key];
  }
  return next;
}

/** Main-process defensive guard: force-disable in unsupported task contexts even if legacy config is present. */
export function enforceSpeakerDiarizationTaskBoundary<
  T extends Record<string, any>,
>(config: T): T {
  return supportsSpeakerDiarizationTask(config)
    ? config
    : stripSpeakerDiarizationConfig(config);
}
