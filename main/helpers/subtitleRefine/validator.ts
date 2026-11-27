/**
 * Segmentation pass validator (design D3): equality check + diff localization + per-segment length limits.
 *
 * Evaluation is two-tiered (paired with the degradation strategy in segmentationRunner):
 *  - contentOk: content can be aligned — character-for-character equal after normalization (whitespace stripped),
 *    or within tolerance (punctuation / case / fullwidth-halfwidth / minor character edits, see anchoring.ts;
 *    in that case the original text is re-split at the model's breakpoints).
 *    This is a prerequisite for exact offset alignment (D4) and is a hard requirement;
 *  - lengthOk: per-segment length limit (CJK chars / Latin words) — soft requirement: when retries are exhausted
 *    and segments are still over-long but contentOk holds, the output is accepted and handed to physical
 *    guards for secondary splitting on real word timestamps.
 *
 * Feedback text is in English (consistent with existing LLM prompt language in the repo), with diff context
 * localization for self-correction in the agent loop (inspired by VideoCaptioner's diff feedback mechanism).
 * When content is rejected, differences are listed item by item based on real skeleton similarity
 * (see anchoring.describeDifferences), rather than reporting only the first discrepancy.
 */

import {
  MIN_ANCHOR_SIMILARITY,
  REPORT_MIN_SIMILARITY,
  anchorSegmentsToOriginal,
  describeDifferences,
} from './anchoring';
import type { DifferenceHunk, DifferenceReport } from './anchoring';
import {
  RefineLimits,
  cjkCharCount,
  isMainlyCjk,
  latinWordCount,
  normalizeForCompare,
} from './types';

export interface LengthViolation {
  /** Segment index (1-based, used in feedback text). */
  index: number;
  segment: string;
  count: number;
  limit: number;
  unit: 'chars' | 'words';
}

export interface SegmentationValidation {
  /** contentOk && (length check disabled or no over-long segments). */
  ok: boolean;
  /** Content is alignable: equal after normalization, or within tolerance (see tolerated). */
  contentOk: boolean;
  /**
   * 0–1 (for logs/diagnostics and ranking unalignable answers). Skeleton similarity
   * (1 = only punctuation/whitespace/case differences); exact both when alignable and
   * when unalignable with diffs within the diagnostic budget. When diffs exceed the budget
   * (entire middle rewritten), only the fact that the true value is below REPORT_MIN_SIMILARITY
   * is known; this stores the lower bound from common prefix + suffix for ranking only
   * (see similarityExact).
   */
  similarity: number;
  /**
   * Whether similarity is an exact skeleton similarity. When false, do not display the number
   * as a percentage; use {@link formatSimilarity} to format it as "<75%".
   */
  similarityExact: boolean;
  lengthViolations: LengthViolation[];
  /** Feedback for retry when ok=false; empty string when ok=true. */
  feedback: string;
  /**
   * Segments passed to timeline alignment. On exact match, these are the model's segments;
   * when within tolerance, these are segments re-sliced from the **original text** at the
   * model's breakpoints (preserving original punctuation and casing).
   */
  alignSegments: string[];
  /** Model output differed from the original (punctuation/case/fullwidth-halfwidth/minor edits), but was accepted within tolerance. */
  tolerated: boolean;
}

/** Truncation length for diff snippets. */
const DIFF_SNIPPET_MAX = 60;
/** Max number of diffs listed individually in retry feedback; remaining ones are counted only, to avoid dumping a whole page of diffs to the model. */
const MAX_FEEDBACK_HUNKS = 5;
const KEEP_ORIGINAL_HINT =
  'Keep the original text EXACTLY unchanged; only insert <br> between words.';

function clip(text: string): string {
  if (text.length <= DIFF_SNIPPET_MAX) return text;
  let end = DIFF_SNIPPET_MAX;
  // Do not split surrogate pairs (supplementary-plane CJK characters, emoji) in the middle.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

const percent = (similarity: number): string =>
  `${Math.round(similarity * 100)}%`;

/**
 * Similarity shown in logs: formatted as a percentage when exact; when diffs exceed the
 * diagnostic budget, only a lower bound below the budget floor is known, formatted as "<75%"
 * instead of fabricating a percentage.
 */
export function formatSimilarity(
  validation: Pick<SegmentationValidation, 'similarity' | 'similarityExact'>,
): string {
  return validation.similarityExact
    ? `${(validation.similarity * 100).toFixed(1)}%`
    : `<${percent(REPORT_MIN_SIMILARITY)}`;
}

/** Single-sentence description of one diff hunk; brackets [] mark the changed portion on the original side. */
function describeHunk(hunk: DifferenceHunk): string {
  const original = clip(hunk.original);
  const produced = clip(hunk.produced);
  if (!hunk.original) {
    // Model inserted extra content: only a position exists; keep whitespace in context outside quotes.
    const before = hunk.before.trimEnd();
    const after = hunk.after.trimStart();
    if (before && after) {
      return `you inserted "${produced}" between "…${before}" and "${after}…"`;
    }
    if (before) return `you inserted "${produced}" after "…${before}"`;
    if (after) return `you inserted "${produced}" before "${after}…"`;
    return `you inserted "${produced}"`;
  }
  if (!hunk.produced) {
    return `you deleted "${original}" (context: …${hunk.before}[${original}]${hunk.after}…)`;
  }
  return `"…${hunk.before}[${original}]${hunk.after}…" was changed to "[${produced}]"`;
}

/**
 * Feedback when content is rejected. The first line gives similarity, acceptance threshold
 * (and diff count when exact), plus the first diff — degradation logs only take the first line;
 * remaining diffs go on the next line, up to MAX_FEEDBACK_HUNKS.
 * When diffs exceed the diagnostic budget (whole block rewritten, exact = false), item-by-item
 * diffing is skipped; only the entire region between common prefix and suffix is indicated,
 * and similarity is written as "below <threshold>" rather than fabricating a percentage.
 */
function describeModification(report: DifferenceReport): string[] {
  const { hunks } = report;
  const count = hunks.length;
  const match = report.exact
    ? `${(report.similarity * 100).toFixed(1)}%`
    : `below ${percent(REPORT_MIN_SIMILARITY)}`;
  const tally = report.exact
    ? `; ${count} ${count === 1 ? 'difference' : 'differences'}`
    : '';
  const lines = [
    `Content was modified (${match} of the letters match, ${percent(MIN_ANCHOR_SIMILARITY)} required${tally}): ${describeHunk(hunks[0])}.`,
  ];
  if (count > 1) {
    const others = hunks.slice(1, MAX_FEEDBACK_HUNKS).map(describeHunk);
    const hidden = count - Math.min(count, MAX_FEEDBACK_HUNKS);
    lines.push(
      `Other differences: ${others.join('; ')}${hidden > 0 ? `; and ${hidden} more` : ''}.`,
    );
  }
  return lines;
}

/** Per-segment length check: limit dimension is chosen by each segment's dominant language (determined per segment for mixed CJK/English windows, D3). */
function checkSegmentLengths(
  segments: string[],
  limits: RefineLimits,
): LengthViolation[] {
  const violations: LengthViolation[] = [];
  segments.forEach((segment, i) => {
    const cjk = isMainlyCjk(segment);
    const count = cjk ? cjkCharCount(segment) : latinWordCount(segment);
    const limit = cjk ? limits.cjkCharLimit : limits.latinWordLimit;
    if (count > limit) {
      violations.push({
        index: i + 1,
        segment,
        count,
        limit,
        unit: cjk ? 'chars' : 'words',
      });
    }
  });
  return violations;
}

export function validateSegmentation(
  originalText: string,
  segments: string[],
  limits: RefineLimits,
): SegmentationValidation {
  if (segments.length === 0) {
    return {
      ok: false,
      contentOk: false,
      similarity: 0,
      similarityExact: true,
      lengthViolations: [],
      feedback:
        'No segments found. Output the COMPLETE original text with <br> inserted between segments.',
      alignSegments: segments,
      tolerated: false,
    };
  }

  const normOriginal = normalizeForCompare(originalText);
  const normProduced = normalizeForCompare(segments.join(''));
  let contentOk = normOriginal === normProduced;
  let alignSegments = segments;
  let tolerated = false;

  let similarity = 1;
  let similarityExact = true;
  const feedbackParts: string[] = [];
  if (!contentOk) {
    // Models almost never copy verbatim: punctuation, casing, fullwidth/halfwidth, and occasional characters change.
    // Segmentation only needs the model's breakpoint positions, so when differences are within tolerance,
    // re-split the **original text** at those breakpoints — final subtitle text stays original and
    // timestamps remain real word times (design D3/D4: tolerate minor diffs, diff-alignment fallback).
    const anchored = anchorSegmentsToOriginal(originalText, segments);
    if (anchored) {
      contentOk = true;
      tolerated = true;
      alignSegments = anchored.segments;
      similarity = anchored.similarity;
    } else {
      // Rejected: if diffs are within the diagnostic budget, report true similarity and list each diff;
      // if over budget (entire middle rewritten), give only a lower bound and point to the rewritten block.
      const report = describeDifferences(originalText, segments);
      if (report && report.hunks.length > 0) {
        similarity = report.similarity;
        similarityExact = report.exact;
        feedbackParts.push(...describeModification(report));
      } else {
        // Neither side has letters/digits (e.g., model returned only punctuation): nothing comparable.
        similarity = 0;
        feedbackParts.push(
          'Content was modified: nothing in the answer could be matched to the original text.',
        );
      }
      feedbackParts.push(KEEP_ORIGINAL_HINT);
    }
  }

  const lengthViolations = limits.lengthCheckEnabled
    ? checkSegmentLengths(alignSegments, limits)
    : [];
  if (lengthViolations.length > 0) {
    const lines = lengthViolations
      .slice(0, 5)
      .map(
        (v) =>
          `- Segment ${v.index} "${clip(v.segment)}": ${v.count} ${v.unit} > ${v.limit} limit`,
      );
    feedbackParts.push(
      `Length violations:\n${lines.join('\n')}`,
      'Split these long segments further with <br>, then output the COMPLETE text with ALL segments (not just the fixed ones).',
    );
  }

  const ok = contentOk && lengthViolations.length === 0;
  return {
    ok,
    contentOk,
    similarity,
    similarityExact,
    lengthViolations,
    feedback: ok ? '' : feedbackParts.join('\n'),
    alignSegments,
    tolerated,
  };
}

/** Total amount by which over-long segments exceed their limits (smaller is closer to compliant). */
function lengthOvershoot(validation: SegmentationValidation): number {
  return validation.lengthViolations.reduce(
    (sum, violation) => sum + (violation.count - violation.limit),
    0,
  );
}

/**
 * Compare two validation results: >0 means a is better, <0 means b is better, 0 is a tie.
 *
 * The feedback retry loop uses this to keep the "best attempt" rather than the "last attempt" —
 * retry outputs can be worse than the initial round (corrupted text, truncation), so a single
 * regression should not discard an already usable answer (#507).
 *  1. Alignable content (contentOk) always beats unalignable content: the latter is useless for segmentation;
 *  2. When both are alignable, fewer over-long segments wins, then smaller total overshoot (soft constraint,
 *     backed by guards), then exact equality over tolerated acceptance (the latter has slight breakpoint
 *     uncertainty around modified spots);
 *  3. When both are unalignable, higher similarity wins (only affects which attempt is fed back and logged).
 *     Similarity is true skeleton similarity; answers whose diffs exceed the diagnostic budget only have
 *     a lower bound below the budget floor, so 10 scattered word edits (94%) always rank ahead of an
 *     answer whose middle section was rewritten wholesale (~60%).
 */
export function compareValidations(
  a: SegmentationValidation,
  b: SegmentationValidation,
): number {
  if (a.contentOk !== b.contentOk) return a.contentOk ? 1 : -1;
  if (a.contentOk) {
    const byCount = b.lengthViolations.length - a.lengthViolations.length;
    if (byCount !== 0) return byCount;
    const byOvershoot = lengthOvershoot(b) - lengthOvershoot(a);
    if (byOvershoot !== 0) return byOvershoot;
    if (a.tolerated !== b.tolerated) return a.tolerated ? -1 : 1;
    return 0;
  }
  return a.similarity - b.similarity;
}
