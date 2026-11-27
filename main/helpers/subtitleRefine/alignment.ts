/**
 * Segmentation result -> timeline alignment (design D4 / D6).
 *
 * Exact mode (Tier 'word'): the validator already guarantees "reassembled text matches normalized original",
 * so a single linear scan over the "normalized char offset -> word index" mapping converts every <br> into a word boundary.
 * Cue timestamps use the true timestamps of the first/last word—no interpolation, outperforming fuzzy matching (replacing the Kaka sliding-window approach).
 * If a break falls inside a word (model inserted <br> mid-word), the boundary snaps forward to the end of that word (never splitting words),
 * and the overflow character count is recorded as debt and deducted from the next segment's requirement.
 *
 * Approximate mode (Tier 'segment'): treats existing cues as "pseudo-words"; when a segment boundary hits a cue boundary it preserves its
 * true timestamp, and when it falls inside a cue it linearly interpolates within that cue's duration by normalized character ratio
 * (same semantics as proportional interpolation in resplitSubtitleCues).
 */

import { TokenTriple, formatTime, parseTime } from '../subtitleSegmentation';
import { AlignedCue, RefineWord, normalizeForCompare } from './types';

/** Verbatim word text concatenation + whitespace collapse (matches protocol.buildWindowText shape). */
function joinWordTexts(words: RefineWord[]): string {
  return words
    .map((w) => w.text ?? '')
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Exact alignment: maps a list of <br> segments back to word slices.
 * Returns null if unalignable (total character count mismatch—caller should fall back for this window);
 * normally the validator catches this, so this is purely defensive.
 */
export function alignSegmentsToWords(
  words: RefineWord[],
  segments: string[],
): AlignedCue[] | null {
  const normLens = words.map((w) => normalizeForCompare(w.text ?? '').length);
  const totalWordChars = normLens.reduce((sum, n) => sum + n, 0);
  const totalSegmentChars = segments.reduce(
    (sum, seg) => sum + normalizeForCompare(seg).length,
    0,
  );
  if (totalWordChars !== totalSegmentChars) return null;

  const aligned: AlignedCue[] = [];
  let wordIdx = 0;
  /** Extra characters consumed when the previous segment boundary snapped to a word end; deducted from this segment's requirement. */
  let debt = 0;
  let lastEndSeconds: number | null = null;

  for (const segment of segments) {
    let need = normalizeForCompare(segment).length - debt;
    debt = 0;
    if (need <= 0) {
      // Segment completely consumed by debt (model inserted multiple <br> inside the same word): merge into previous cue and skip.
      debt = -need;
      continue;
    }

    const sliceStart = wordIdx;
    let got = 0;
    while (wordIdx < words.length && got < need) {
      got += normLens[wordIdx];
      wordIdx += 1;
    }
    if (got < need) return null; // Words exhausted yet still short: unalignable (defensive branch)
    if (got > need) debt = got - need; // Boundary fell inside a word: snap to word end, carry debt to next segment

    // Attach trailing zero-char (whitespace-only) words to the current segment so the next cue starts with a content word.
    while (wordIdx < words.length && normLens[wordIdx] === 0) {
      wordIdx += 1;
    }

    const slice = words.slice(sliceStart, wordIdx);
    const text = joinWordTexts(slice);
    if (!text) continue;

    let startMs: number | null = null;
    let endMs: number | null = null;
    for (const w of slice) {
      if (w.start !== null && Number.isFinite(w.start)) {
        if (startMs === null || w.start < startMs) startMs = w.start;
      }
      if (w.end !== null && Number.isFinite(w.end)) {
        if (endMs === null || w.end > endMs) endMs = w.end;
      }
    }
    // Entire word slice lacks reliable timestamps (extreme defensive fallback): borrow previous end time as placeholder, letting the min-duration guardrail extend it.
    const startSeconds =
      startMs !== null ? startMs / 1000 : (lastEndSeconds ?? 0);
    const endSeconds = endMs !== null ? endMs / 1000 : startSeconds;
    lastEndSeconds = endSeconds;

    aligned.push({
      cue: [formatTime(startSeconds), formatTime(endSeconds), text],
      words: slice,
    });
  }

  return aligned.length > 0 ? aligned : null;
}

/**
 * Approximate alignment: maps a list of <br> segments back to cue intervals (Tier 'segment').
 * Returns null on total character count mismatch (caller falls back).
 */
export function alignSegmentsToCues(
  cues: TokenTriple[],
  segments: string[],
  range?: [number, number],
): TokenTriple[] | null {
  const [from, to] = range ?? [0, cues.length];
  const scoped = cues.slice(from, to);

  interface CueSpan {
    normStart: number;
    normLen: number;
    startSec: number;
    endSec: number;
  }
  const spans: CueSpan[] = [];
  let cursor = 0;
  let fallbackTime = 0;
  for (const cue of scoped) {
    const normLen = normalizeForCompare(cue?.[2] ?? '').length;
    const start = parseTime(cue?.[0]);
    const end = parseTime(cue?.[1]);
    const startSec = start ?? fallbackTime;
    const endSec = end !== null && end > startSec ? end : startSec;
    spans.push({ normStart: cursor, normLen, startSec, endSec });
    cursor += normLen;
    fallbackTime = endSec;
  }
  const totalChars = cursor;
  const totalSegmentChars = segments.reduce(
    (sum, seg) => sum + normalizeForCompare(seg).length,
    0,
  );
  if (totalChars !== totalSegmentChars || totalChars === 0) return null;

  /** Normalized offset -> time (linear interpolation by char ratio within cue; hits boundary -> cue start time). */
  const timeAt = (offset: number, side: 'start' | 'end'): number => {
    if (offset <= 0) return spans[0].startSec;
    if (offset >= totalChars) return spans[spans.length - 1].endSec;
    for (const span of spans) {
      if (offset < span.normStart + span.normLen || span.normLen === 0) {
        if (offset === span.normStart) {
          return side === 'start' ? span.startSec : span.startSec;
        }
        const ratio = (offset - span.normStart) / Math.max(1, span.normLen);
        return span.startSec + ratio * (span.endSec - span.startSec);
      }
    }
    return spans[spans.length - 1].endSec;
  };

  const out: TokenTriple[] = [];
  let offset = 0;
  for (const segment of segments) {
    const len = normalizeForCompare(segment).length;
    if (len === 0) continue;
    const startSec = timeAt(offset, 'start');
    const endSec = timeAt(offset + len, 'end');
    out.push([
      formatTime(startSec),
      formatTime(Math.max(endSec, startSec)),
      segment.trim(),
    ]);
    offset += len;
  }
  return out.length > 0 ? out : null;
}
