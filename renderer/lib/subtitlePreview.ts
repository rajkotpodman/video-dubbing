/**
 * Proofreading player subtitle preview: generates WebVTT directly from the editor's in-memory document (Subtitle rows).
 *
 * The preview must be a projection of the document, not a snapshot of disk files:
 *   - After edit, undo, merge, split, or time adjustment, the preview follows the document without depending on saving;
 *   - Does not depend on whether the SRT on disk exists / matches the sidecar;
 *   - Does not depend on optional language metadata (filename detection may be empty).
 *
 * Value resolution rules match the save path (main/helpers/proofreadData.ts):
 *   Source text takes sourceContent, falling back to content lines if missing; target text takes targetContent.
 * Serialization reuses main/helpers/subtitleFormats (zero-dependency pure function),
 * using the same VTT formatting as the previous disk SRT -> VTT conversion.
 */

import {
  parseStartEndTime,
  serializeSubtitleCues,
  type SubtitleCue,
} from '../../main/helpers/subtitleFormats';
import type { Subtitle } from '../hooks/useSubtitles';

export type PreviewField = 'sourceContent' | 'targetContent';
export type PreviewTrackRole = 'source' | 'target';

type PreviewRow = Pick<
  Subtitle,
  | 'startEndTime'
  | 'content'
  | 'sourceContent'
  | 'targetContent'
  | 'startTimeInSeconds'
  | 'endTimeInSeconds'
>;

export interface PreviewLanguages {
  source?: string;
  target?: string;
}

export interface PreviewTrackSpec {
  role: PreviewTrackRole;
  vtt: string;
  srcLang: string;
  label: string;
  default: boolean;
}

// BCP 47 "undetermined" tag used when language is missing
const UNDETERMINED_LANGUAGE = 'und';

const secondsToMs = (seconds: number | undefined): number | null =>
  typeof seconds === 'number' && Number.isFinite(seconds)
    ? Math.round(seconds * 1000)
    : null;

// Editing operations keep seconds and startEndTime in sync; fall back to the time string if seconds are missing
const rowRange = (row: PreviewRow): { startMs: number; endMs: number } => {
  const startMs = secondsToMs(row.startTimeInSeconds);
  const endMs = secondsToMs(row.endTimeInSeconds);
  if (startMs !== null && endMs !== null) return { startMs, endMs };
  return parseStartEndTime(row.startEndTime);
};

const rowText = (row: PreviewRow, field: PreviewField): string =>
  field === 'sourceContent'
    ? (row.sourceContent ?? row.content?.join('\n') ?? '')
    : (row.targetContent ?? '');

// WebVTT cue text must not contain blank lines (which truncate the cue) or `-->` (which is parsed as a timing line)
const cueText = (text: string): string =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')
    .replace(/-->/g, '--&gt;');

/** Generate WebVTT for a given text column; returns null when there are no cues to show. */
export function buildPreviewVtt(
  rows: readonly PreviewRow[],
  field: PreviewField,
): string | null {
  const cues: SubtitleCue[] = [];
  for (const row of rows) {
    const text = cueText(rowText(row, field));
    if (!text) continue;
    const { startMs, endMs } = rowRange(row);
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      startMs < 0 ||
      endMs <= startMs
    )
      continue;
    cues.push({ startMs, endMs, text });
  }
  return cues.length > 0 ? serializeSubtitleCues(cues, 'vtt') : null;
}

const trackSpec = (
  role: PreviewTrackRole,
  vtt: string,
  language: string,
  isDefault: boolean,
): PreviewTrackSpec => ({
  role,
  vtt,
  srcLang: language || UNDETERMINED_LANGUAGE,
  label: language ? `(${language})` : role,
  default: isDefault,
});

/**
 * Generate source / target preview tracks for the player.
 * Displays the translated track by default when translation text exists, otherwise defaults to the source track; languages are only used for labels and missing ones do not affect generation.
 */
export function buildPreviewTrackSpecs(
  rows: readonly PreviewRow[],
  languages: PreviewLanguages = {},
): PreviewTrackSpec[] {
  const sourceVtt = buildPreviewVtt(rows, 'sourceContent');
  const targetVtt = buildPreviewVtt(rows, 'targetContent');
  const specs: PreviewTrackSpec[] = [];
  if (sourceVtt)
    specs.push(
      trackSpec(
        'source',
        sourceVtt,
        languages.source?.trim() ?? '',
        !targetVtt,
      ),
    );
  if (targetVtt)
    specs.push(
      trackSpec('target', targetVtt, languages.target?.trim() ?? '', true),
    );
  return specs;
}
