/**
 * Re-anchor model segmentation break points back to the original text (design D3/D4: tolerate minor discrepancies, diff alignment fallback).
 *
 * Segmentation only needs the model to provide **break positions**—it does not need verbatim copying.
 * In practice, models rarely copy verbatim: punctuation gets normalized, casing or full/half-width
 * characters change, and occasionally a character gets "corrected". Strict equality checks would
 * reject the entire window and hit the same deviations repeatedly on retry (#507).
 *
 * Approach: extract a "skeleton" from both sides (letters / digits / combining marks, normalizing
 * case and full/half-width forms; punctuation and whitespace do not count as content), align the two
 * skeletons via minimum edit distance, map each model break point back to the original position, and
 * then **slice the original text**—the final subtitle text always comes from the original transcript,
 * and timestamps remain authentic word timestamps.
 * Edits exceeding the tolerance (default similarity < 0.96, matching the competitor's difflib threshold)
 * are treated as content rewriting by the model and return null, letting the caller fall back to the
 * existing rejection and feedback-retry flow.
 *
 * Rejected answers also need to explain clearly "where they differ": describeDifferences reuses the
 * same skeleton comparison to provide exact similarity and per-location differences (#507 follow-up—
 * common prefix/suffix estimation would misread scattered word edits as 4% and could only point out
 * the first discrepancy).
 */

import { diffArrays } from 'diff';

/** Lower bound of skeleton similarity: 2 * matches / sum of both skeleton lengths. */
export const MIN_ANCHOR_SIMILARITY = 0.96;

/**
 * Lower bound of similarity for diagnostics (logging / retry feedback), much looser than the pass
 * threshold. As long as the skeleton edit distance of a rejected answer stays within this budget,
 * exact similarity and per-location differences are reported; exceeding it means the whole passage
 * was rewritten, where char-by-char comparison is both slow and unhelpful for correction, so only
 * "below this value" is reported.
 */
export const REPORT_MIN_SIMILARITY = 0.75;

export interface AnchorResult {
  /** Segments sliced from the original text at the model's break points (preserves original punctuation and casing; trimmed, no empty segments). */
  segments: string[];
  /** Skeleton similarity 0~1; 1 = only punctuation / whitespace / case / full-half-width differences. */
  similarity: number;
  /** Total unmatched skeleton characters across both sides (0 = skeletons match identically). */
  editedChars: number;
}

/** A single difference between model output and original text: the modified region in the original text along with its counterpart in the model output. */
export interface DifferenceHunk {
  /** Original context before the difference (preserves original wording, including punctuation and whitespace; never cuts mid-word). */
  before: string;
  /** Modified part in the original text (expanded to whole words); empty string for pure insertions (extra content in model output). */
  original: string;
  /** Corresponding part in the model output; empty string for pure deletions (omitted content in model output). */
  produced: string;
  /** Original context after the difference. */
  after: string;
}

export interface DifferenceReport {
  /**
   * Skeleton similarity 0~1, using the same definition as {@link AnchorResult.similarity}.
   * When exact = false, this is only a lower bound: the ratio of common prefix + suffix,
   * while the true value is below REPORT_MIN_SIMILARITY.
   */
  similarity: number;
  /** Whether similarity is exact. false = difference exceeded the comparison budget (entire passage rewritten), so no per-location diff was computed. */
  exact: boolean;
  /**
   * Per-location differences in original text order; empty when skeletons match identically.
   * When exact = false, contains only one entry: the entire region between the common prefix and suffix.
   */
  hunks: DifferenceHunk[];
}

/** Characters participating in comparison: letters, digits, combining marks. Punctuation, symbols, and whitespace do not count as content. */
const CONTENT_CHAR = /[\p{L}\p{N}\p{M}]/u;
/** Opening symbols: when a break lands before them, they belong to the right segment (opening brackets, opening quotes, currency symbols, Spanish inverted punctuation). */
const OPENING_CHAR = /[\p{Ps}\p{Pi}\p{Sc}¿¡]/u;

interface Skeleton {
  chars: string[];
  /** [start, end) (UTF-16 indices) of the code point in the source string for each skeleton character. */
  starts: number[];
  ends: number[];
}

function toSkeleton(text: string): Skeleton {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const ch of text) {
    const start = index;
    index += ch.length;
    // NFKD: converts full-width to half-width and decomposes precomposed characters so equivalent forms map to the same sequence; then lowercases.
    for (const part of ch.normalize('NFKD').toLowerCase()) {
      if (CONTENT_CHAR.test(part)) {
        chars.push(part);
        starts.push(start);
        ends.push(index);
      }
    }
  }
  return { chars, starts, ends };
}

/** A segment in the diff result: unchanged (no flag) / original-only (removed) / model-only (added). */
interface SkeletonChange {
  value: string[];
  count?: number;
  added?: boolean;
  removed?: boolean;
}

interface SkeletonDiff {
  /** Number of identical skeleton characters at the start / end of both sides (trimmed before diffing, eliminating nearly all overhead on long windows). */
  prefix: number;
  suffix: number;
  /** Segment-by-segment changes after trimming the common prefix/suffix, in order. */
  changes: SkeletonChange[];
  /** Number of unmatched characters (edit distance, insertions + deletions). */
  distance: number;
}

/** Number of identical skeleton characters at the start and end of both sides (non-overlapping). */
function commonAffixes(
  a: string[],
  b: string[],
): { prefix: number; suffix: number } {
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
}

/**
 * Minimum edit distance comparison (a = original skeleton, b = model skeleton). Gives up immediately
 * if maxEdits is exceeded, taking only a few milliseconds even on completely unrelated text;
 * unaffected by maxEdits when skeletons match identically.
 */
function diffSkeletons(
  a: string[],
  b: string[],
  maxEdits: number,
): SkeletonDiff | null {
  const { prefix, suffix } = commonAffixes(a, b);
  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  if (aMid.length === 0 && bMid.length === 0) {
    return { prefix, suffix, changes: [], distance: 0 };
  }

  if (maxEdits < 1 || Math.abs(aMid.length - bMid.length) > maxEdits) {
    return null;
  }
  const changes = diffArrays(aMid, bMid, { maxEditLength: maxEdits });
  if (!changes) return null;

  let distance = 0;
  for (const change of changes) {
    if (change.added || change.removed) {
      distance += change.count ?? change.value.length;
    }
  }
  if (distance > maxEdits) return null;
  return { prefix, suffix, changes, distance };
}

/** Similarity threshold -> edit budget: similarity = 1 - D/(n+m) >= s <=> D <= (1 - s)*(n+m). */
function editBudget(n: number, m: number, minSimilarity: number): number {
  return Math.floor((1 - minSimilarity) * (n + m));
}

interface SkeletonAlignment {
  /** Number of unmatched characters (edit distance, insertions + deletions). */
  distance: number;
  /** Model skeleton break position j (0..m) -> original skeleton position i (0..n). */
  toOriginal: (j: number) => number;
}

/** Align two skeletons under a similarity threshold and return break-position mapping. */
function alignSkeletons(
  a: string[],
  b: string[],
  minSimilarity: number,
): SkeletonAlignment | null {
  const n = a.length;
  const m = b.length;
  const diff = diffSkeletons(a, b, editBudget(n, m, minSimilarity));
  if (!diff) return null;
  if (diff.distance === 0) return { distance: 0, toOriginal: (j) => j };

  // Record the corresponding original position for each position in the model skeleton along the edit path.
  // Deleted original characters attach to the left: taking the maximum when multiple candidates map to the
  // same position ensures sentence-final particles stay in the segment they belong to.
  const { prefix, suffix, changes, distance } = diff;
  const mapped = new Int32Array(m - prefix - suffix + 1);
  let i = 0;
  let j = 0;
  for (const change of changes) {
    const count = change.count ?? change.value.length;
    if (change.removed) {
      i += count;
      mapped[j] = i;
    } else if (change.added) {
      for (let step = 0; step < count; step += 1) {
        j += 1;
        mapped[j] = i;
      }
    } else {
      for (let step = 0; step < count; step += 1) {
        i += 1;
        j += 1;
        mapped[j] = i;
      }
    }
  }

  return {
    distance,
    toOriginal: (position) => {
      if (position < prefix) return position;
      if (position > m - suffix) return n - (m - position);
      return prefix + mapped[position - prefix];
    },
  };
}

/** Closing punctuation before a break attaches left; opening symbols (opening brackets, opening quotes, currency symbols) attach right. */
function isOpening(ch: string, previous: string): boolean {
  if (OPENING_CHAR.test(ch)) return true;
  // ASCII quotes have identical opening/closing forms: treated as "opening" if preceded by start of text, whitespace, or an opening symbol, otherwise "closing".
  if (ch === '"' || ch === "'") {
    return (
      previous === '' || /\s/.test(previous) || OPENING_CHAR.test(previous)
    );
  }
  return false;
}

/** Original skeleton position i (content chars before it attach left) -> split offset in original text. */
function cutPosition(original: string, skeleton: Skeleton, i: number): number {
  const total = skeleton.chars.length;
  if (i <= 0) return 0;
  if (i >= total) return original.length;

  // Immediately after the code point of the (i-1)-th content character; if subsequent content characters
  // come from the same code point (NFKD expansion), the whole code point attaches left without splitting mid-point.
  const afterContent = skeleton.ends[i - 1];
  let next = i;
  while (next < total && skeleton.starts[next] < afterContent) next += 1;
  if (next >= total) return original.length;

  // Only punctuation / symbols / whitespace lie in [afterContent, gapEnd): find the boundary within it.
  const gapEnd = skeleton.starts[next];
  let previous = original[afterContent - 1] ?? '';
  let position = afterContent;
  for (const ch of original.slice(afterContent, gapEnd)) {
    if (isOpening(ch, previous)) break;
    position += ch.length;
    previous = ch;
  }
  return position;
}

/**
 * Re-anchor break points of model segments back to the original text.
 *
 * @returns Sliced original segments; returns null if skeleton edit distance exceeds tolerance (or either side has no content).
 */
export function anchorSegmentsToOriginal(
  original: string,
  produced: string[],
  minSimilarity: number = MIN_ANCHOR_SIMILARITY,
): AnchorResult | null {
  if (produced.length === 0) return null;
  const originalSkeleton = toSkeleton(original);

  // Model output skeleton and the position of each break point (between adjacent segments) within it.
  const producedChars: string[] = [];
  const producedBreaks: number[] = [];
  produced.forEach((segment, index) => {
    for (const ch of toSkeleton(segment).chars) producedChars.push(ch);
    if (index < produced.length - 1) producedBreaks.push(producedChars.length);
  });

  const n = originalSkeleton.chars.length;
  const m = producedChars.length;
  if (n === 0 || m === 0) return null;
  const alignment = alignSkeletons(
    originalSkeleton.chars,
    producedChars,
    minSimilarity,
  );
  if (!alignment) return null;

  // Break points -> original text offsets; offsets must be strictly increasing (punctuation-only segments and duplicate breaks at the same position merge).
  const cuts: number[] = [];
  let lastCut = 0;
  for (const breakAt of producedBreaks) {
    const cut = cutPosition(
      original,
      originalSkeleton,
      alignment.toOriginal(breakAt),
    );
    if (cut > lastCut && cut < original.length) {
      cuts.push(cut);
      lastCut = cut;
    }
  }

  const segments: string[] = [];
  let from = 0;
  for (const cut of [...cuts, original.length]) {
    const piece = original.slice(from, cut).trim();
    if (piece) segments.push(piece);
    from = cut;
  }
  if (segments.length === 0) return null;

  return {
    segments,
    similarity: 1 - alignment.distance / (n + m),
    editedChars: alignment.distance,
  };
}

// ---------------------------------------------------------------------------
// Per-location differences (for diagnostics)
// ---------------------------------------------------------------------------

/** Length of original context shown before/after a difference (UTF-16 units); never cuts mid-word. */
const REPORT_CONTEXT_CHARS = 16;
/** Maximum extra code points taken on each side when expanding a difference to whole words (prevents ultra-long words from bloating a diff hunk). */
const MAX_WORD_SPAN = 12;
/** Maximum outward steps to include adjacent units when both sides look identical after expanding to whole words (alternating left and right). */
const MAX_GROW_STEPS = 4;
/** Writing systems without space-delimited words: each character may form a word on its own, so skip word-level expansion. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Half-open interval [start, end) in text (UTF-16 indices). */
interface Span {
  start: number;
  end: number;
}

/** Spans of a single difference in both texts; an empty span marks a pure insertion / pure deletion position. */
interface HunkSpans {
  original: Span;
  produced: Span;
}

/** Half-open intervals of a single difference in both skeletons. */
interface RawHunk {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

const isHighSurrogate = (code: number): boolean =>
  code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc00 && code <= 0xdfff;

/** Code point at index (without splitting surrogate pairs); returns undefined if out of bounds. */
function codePointAfter(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined;
  if (
    isHighSurrogate(text.charCodeAt(index)) &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
  ) {
    return text.slice(index, index + 2);
  }
  return text[index];
}

/** Code point immediately before index (without splitting surrogate pairs); returns undefined if out of bounds. */
function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0 || index > text.length) return undefined;
  if (
    isLowSurrogate(text.charCodeAt(index - 1)) &&
    index >= 2 &&
    isHighSurrogate(text.charCodeAt(index - 2))
  ) {
    return text.slice(index - 2, index);
  }
  return text[index - 1];
}

/** Character belonging to a "word": letter / digit / combining mark, excluding unspaced scripts. */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && CONTENT_CHAR.test(ch) && !UNSPACED_SCRIPT.test(ch);
}

/** Expand left from index to word start (at most MAX_WORD_SPAN code points). */
function wordStart(text: string, index: number): number {
  let start = index;
  for (let steps = 0; steps < MAX_WORD_SPAN; steps += 1) {
    const ch = codePointBefore(text, start);
    if (ch === undefined || !isWordChar(ch)) break;
    start -= ch.length;
  }
  return start;
}

/** Expand right from index to word end (at most MAX_WORD_SPAN code points). */
function wordEnd(text: string, index: number): number {
  let end = index;
  for (let steps = 0; steps < MAX_WORD_SPAN; steps += 1) {
    const ch = codePointAfter(text, end);
    if (ch === undefined || !isWordChar(ch)) break;
    end += ch.length;
  }
  return end;
}

/** Skeleton interval -> text interval. For an empty span (pure insertion / deletion), places it right after the nearest preceding content character. */
function skeletonSpan(skeleton: Skeleton, from: number, to: number): Span {
  if (to > from) {
    return { start: skeleton.starts[from], end: skeleton.ends[to - 1] };
  }
  const point = from === 0 ? 0 : skeleton.ends[from - 1];
  return { start: point, end: point };
}

/**
 * Expand difference spans to whole words: skeleton diff splits e.g. talk -> speak into
 * fragmented letter hunks, whereas feedback to humans or models should show complete words.
 * Insertion/deletion points between words remain empty spans.
 */
function expandToWords(text: string, span: Span): Span {
  const { start, end } = span;
  if (start === end) {
    const insideWord =
      isWordChar(codePointBefore(text, start)) &&
      isWordChar(codePointAfter(text, start));
    return insideWord
      ? { start: wordStart(text, start), end: wordEnd(text, end) }
      : span;
  }
  return {
    start: isWordChar(codePointAfter(text, start))
      ? wordStart(text, start)
      : start,
    end: isWordChar(codePointBefore(text, end)) ? wordEnd(text, end) : end,
  };
}

/** Take one more unit to the right: skip whitespace / punctuation, then take one word (or one character for unspaced scripts). */
function growRight(text: string, end: number): number {
  let next = end;
  for (let steps = 0; steps < MAX_WORD_SPAN; steps += 1) {
    const ch = codePointAfter(text, next);
    if (ch === undefined || CONTENT_CHAR.test(ch)) break;
    next += ch.length;
  }
  const ch = codePointAfter(text, next);
  if (ch === undefined) return next;
  return isWordChar(ch) ? wordEnd(text, next) : next + ch.length;
}

/** Take one more unit to the left, using the same rules as growRight. */
function growLeft(text: string, start: number): number {
  let previous = start;
  for (let steps = 0; steps < MAX_WORD_SPAN; steps += 1) {
    const ch = codePointBefore(text, previous);
    if (ch === undefined || CONTENT_CHAR.test(ch)) break;
    previous -= ch.length;
  }
  const ch = codePointBefore(text, previous);
  if (ch === undefined) return previous;
  return isWordChar(ch) ? wordStart(text, previous) : previous - ch.length;
}

/** Skeleton of text within span (used to check whether the two sides actually differ here). */
function skeletonOf(text: string, span: Span): string {
  return toSkeleton(text.slice(span.start, span.end)).chars.join('');
}

/** Trim whitespace from both ends of a span so whitespace remains in the surrounding context. */
function trimSpan(text: string, span: Span): Span {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start])) start += 1;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  return { start, end };
}

/** Original context before end; drops the leading partial word if the start lands mid-word. */
function contextBefore(text: string, end: number): string {
  let start = Math.max(0, end - REPORT_CONTEXT_CHARS);
  if (
    start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  if (
    start > 0 &&
    isWordChar(codePointBefore(text, start)) &&
    isWordChar(codePointAfter(text, start))
  ) {
    let cut = start;
    while (cut < end) {
      const ch = codePointAfter(text, cut);
      if (ch === undefined || !isWordChar(ch)) break;
      cut += ch.length;
    }
    while (cut < end && /\s/.test(text[cut])) cut += 1;
    // When the entire context is one ultra-long word, keep the partial word rather than returning nothing.
    if (cut < end) start = cut;
  }
  // Do not leave leading whitespace at a truncated window boundary (keep text start as-is).
  if (start > 0) {
    while (start < end && /\s/.test(text[start])) start += 1;
  }
  return text.slice(start, end);
}

/** Original context after start; drops the trailing partial word if the end lands mid-word. */
function contextAfter(text: string, start: number): string {
  let end = Math.min(text.length, start + REPORT_CONTEXT_CHARS);
  if (
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  if (
    end < text.length &&
    isWordChar(codePointBefore(text, end)) &&
    isWordChar(codePointAfter(text, end))
  ) {
    let cut = end;
    while (cut > start) {
      const ch = codePointBefore(text, cut);
      if (ch === undefined || !isWordChar(ch)) break;
      cut -= ch.length;
    }
    while (cut > start && /\s/.test(text[cut - 1])) cut -= 1;
    if (cut > start) end = cut;
  }
  // Do not leave trailing whitespace at a truncated window boundary (keep text end as-is).
  if (end < text.length) {
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
  }
  return text.slice(start, end);
}

/** Segment-by-segment diff changes -> skeleton spans; adjacent deletions and insertions with no matching characters in between merge into one hunk. */
function rawHunksOf(diff: SkeletonDiff): RawHunk[] {
  const hunks: RawHunk[] = [];
  let i = diff.prefix;
  let j = diff.prefix;
  let current: RawHunk | null = null;
  for (const change of diff.changes) {
    const count = change.count ?? change.value.length;
    if (!change.added && !change.removed) {
      current = null;
      i += count;
      j += count;
      continue;
    }
    if (!current) {
      current = { aFrom: i, aTo: i, bFrom: j, bTo: j };
      hunks.push(current);
    }
    if (change.removed) {
      i += count;
      current.aTo = i;
    } else {
      j += count;
      current.bTo = j;
    }
  }
  return hunks;
}

function buildHunks(
  original: string,
  originalSkeleton: Skeleton,
  produced: string,
  producedSkeleton: Skeleton,
  rawHunks: RawHunk[],
): DifferenceHunk[] {
  // After expanding to whole words, fragments inside the same word or adjacent (overlapping / touching) differences merge into one hunk.
  const merged: HunkSpans[] = [];
  for (const raw of rawHunks) {
    const next: HunkSpans = {
      original: expandToWords(
        original,
        skeletonSpan(originalSkeleton, raw.aFrom, raw.aTo),
      ),
      produced: expandToWords(
        produced,
        skeletonSpan(producedSkeleton, raw.bFrom, raw.bTo),
      ),
    };
    // When a repeated letter straddles a word boundary (add database -> add ddatabase), minimum edit may
    // attribute the extra letter to either side, making both sides identical after whole-word expansion.
    // Grow outward by adjacent words until a difference becomes visible.
    for (
      let step = 0;
      step < MAX_GROW_STEPS &&
      skeletonOf(original, next.original) ===
        skeletonOf(produced, next.produced);
      step += 1
    ) {
      if (step % 2 === 0) {
        next.original = {
          start: next.original.start,
          end: growRight(original, next.original.end),
        };
        next.produced = {
          start: next.produced.start,
          end: growRight(produced, next.produced.end),
        };
      } else {
        next.original = {
          start: growLeft(original, next.original.start),
          end: next.original.end,
        };
        next.produced = {
          start: growLeft(produced, next.produced.start),
          end: next.produced.end,
        };
      }
    }
    const last = merged[merged.length - 1];
    if (
      last &&
      (next.original.start <= last.original.end ||
        next.produced.start <= last.produced.end)
    ) {
      last.original = {
        start: Math.min(last.original.start, next.original.start),
        end: Math.max(last.original.end, next.original.end),
      };
      last.produced = {
        start: Math.min(last.produced.start, next.produced.start),
        end: Math.max(last.produced.end, next.produced.end),
      };
    } else {
      merged.push(next);
    }
  }

  return merged.map((spans) => {
    const originalSpan = trimSpan(original, spans.original);
    const producedSpan = trimSpan(produced, spans.produced);
    return {
      before: contextBefore(original, originalSpan.start),
      original: original.slice(originalSpan.start, originalSpan.end),
      produced: produced.slice(producedSpan.start, producedSpan.end),
      after: contextAfter(original, originalSpan.end),
    };
  });
}

/**
 * Diagnose rejected model output: skeleton similarity and per-location differences (in original text order).
 *
 * Caps comparison budget (default similarity >= 0.75, i.e. at most 25% edit budget): char-by-char
 * comparison of heavily rewritten answers is slow and yields no useful per-location feedback. When
 * the budget is exceeded, exact = false and only the single region between the common prefix and
 * suffix is reported, using the similarity lower bound derived from those common affixes.
 *
 * @returns null if either side has no letters / digits (nothing to compare).
 */
export function describeDifferences(
  original: string,
  produced: string[],
  minSimilarity: number = REPORT_MIN_SIMILARITY,
): DifferenceReport | null {
  if (produced.length === 0) return null;
  // Insert a space between segments: <br> usually falls between words, preventing two segments from gluing into one word during word expansion.
  const producedText = produced.join(' ');
  const originalSkeleton = toSkeleton(original);
  const producedSkeleton = toSkeleton(producedText);
  const n = originalSkeleton.chars.length;
  const m = producedSkeleton.chars.length;
  if (n === 0 || m === 0) return null;

  const build = (rawHunks: RawHunk[]): DifferenceHunk[] =>
    buildHunks(
      original,
      originalSkeleton,
      producedText,
      producedSkeleton,
      rawHunks,
    );
  const diff = diffSkeletons(
    originalSkeleton.chars,
    producedSkeleton.chars,
    editBudget(n, m, minSimilarity),
  );
  if (diff) {
    return {
      similarity: 1 - diff.distance / (n + m),
      exact: true,
      hunks: build(rawHunksOf(diff)),
    };
  }

  // Exceeded budget: treat everything between the common prefix and suffix as one difference.
  // Since LCS is at least as long as common prefix + suffix, 2*(prefix + suffix) / (n + m) is a lower bound on similarity.
  const { prefix, suffix } = commonAffixes(
    originalSkeleton.chars,
    producedSkeleton.chars,
  );
  return {
    similarity: (2 * (prefix + suffix)) / (n + m),
    exact: false,
    hunks: build([
      { aFrom: prefix, aTo: n - suffix, bFrom: prefix, bTo: m - suffix },
    ]),
  };
}
