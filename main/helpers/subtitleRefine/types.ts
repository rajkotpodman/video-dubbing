/**
 * AI subtitle refinement (semantic segmentation + subtitle correction) — types and limit derivation (openspec: add-ai-subtitle-refine).
 *
 * This directory is a pure logic layer with zero Electron dependencies: protocol codec (protocol),
 * validator (validator), timeline alignment (alignment), windowing (windowing), and physical guards
 * (guards) can all be compiled and run directly by the `test:refine` script. LLM requests and pipeline
 * orchestration live in `segmentationRunner.ts` (which depends on the main-process environment) and
 * are not part of the pure logic layer.
 */

import type { TokenTriple } from '../subtitleSegmentation';

/** Word-level timeline input tier: word = real word-level timestamps; segment = rule-based cues only (approximate mode). */
export type RefineTier = 'word' | 'segment';

/**
 * Word unit for refinement (millisecond timeline, isomorphic to built-in engine NativeToken):
 * start/end as null indicates an untrusted timestamp (merged into adjacent words during alignment, not used as a boundary).
 * p is the ASR token confidence (provided only by builtin), used for low-confidence annotations in the correction pass.
 */
export interface RefineWord {
  text: string;
  start: number | null;
  end: number | null;
  p?: number;
}

/** Refinement stage input: rule-based segmentation result is always the fallback; word sequence exists only in Tier 'word'. */
export interface RefineInput {
  /** Cues produced by rule-based segmentation (degradation fallback + regrouping input for Tier 'segment'). */
  cues: TokenTriple[];
  /** Word-level sequence for Tier 'word' (raw word units before sentence composition). */
  words?: RefineWord[];
  tier: RefineTier;
}

/** Segmentation length limits (derived from the task "Subtitle Segmentation Mode", see limitsFromCueOptions). */
export interface RefineLimits {
  /** Hard upper limit on display width per subtitle cue (CJK counts as 2; used by guards). Infinity = user selected "No length limit". */
  maxWidth: number;
  /** CJK character limit per segment for the LLM segmentation pass (used by prompts + validator). */
  cjkCharLimit: number;
  /** Latin word limit per segment for the LLM segmentation pass (used by prompts + validator). */
  latinWordLimit: number;
  /** Whether to run per-segment length validation on LLM output (disabled when "No length limit", relying only on guards). */
  lengthCheckEnabled: boolean;
}

/** Word-level timeline sidecar file (`<media>.words.json`): consumed by the refinement stage and task retry/resume. */
export interface WordTimelineSidecar {
  version: 1;
  /** Producing engine identifier (builtin / fasterWhisper / cloud:<provider> ...), for diagnostics only. */
  engine: string;
  words: RefineWord[];
}

/** Segmentation window: words holds the word unit slice in the window (Tier 'word'); cueRange holds the cue index range for Tier 'segment'. */
export interface SegmentationWindow {
  /** 0-based index of the window across the full transcript, for logging and progress. */
  index: number;
  /** Raw window text sent to the LLM (word texts concatenated verbatim, collapsing only consecutive whitespace). */
  text: string;
  /** Tier 'word': slice of words covered by the window. */
  words?: RefineWord[];
  /** Tier 'segment': cue index range covered by the window (start-inclusive, end-exclusive). */
  cueRange?: [number, number];
}

/** Alignment artifact: cue triple + (Tier 'word') supporting word slice for this cue (used for guard re-splitting and low-confidence annotation). */
export interface AlignedCue {
  cue: TokenTriple;
  words?: RefineWord[];
}

const DEFAULT_MAX_WIDTH = 40;
const MIN_CJK_CHAR_LIMIT = 8;
const MIN_LATIN_WORD_LIMIT = 4;

/**
 * Derive LLM segmentation length limits from the task-level width limit (design D3):
 *  - maxWidth omitted (smart segmentation) → 40 (matches groupTokenCues DEFAULTS);
 *  - CJK segment char count ≈ maxWidth/2 - 2 (CJK width = 2, reserving 2 chars for punctuation; default 40 → 18 chars);
 *  - Latin segment word count ≈ maxWidth/5 (avg English word length ~5; default 40 → 8 words);
 *  - "No length limit" (maxWidth = Infinity) → prompts still provide default limits to guide readability,
 *    but per-segment length validation is disabled (no retry feedback for over-long segments, and guards do not hard-split).
 */
export function limitsFromCueOptions(options?: {
  maxWidth?: number;
}): RefineLimits {
  const rawWidth = options?.maxWidth;
  const unlimited = rawWidth === Number.POSITIVE_INFINITY;
  const maxWidth =
    rawWidth === undefined || !Number.isFinite(rawWidth) || rawWidth <= 0
      ? unlimited
        ? Number.POSITIVE_INFINITY
        : DEFAULT_MAX_WIDTH
      : rawWidth;
  const effective = Number.isFinite(maxWidth) ? maxWidth : DEFAULT_MAX_WIDTH;
  return {
    maxWidth,
    cjkCharLimit: Math.max(MIN_CJK_CHAR_LIMIT, Math.floor(effective / 2) - 2),
    latinWordLimit: Math.max(MIN_LATIN_WORD_LIMIT, Math.round(effective / 5)),
    lengthCheckEnabled: !unlimited,
  };
}

/** Normalized comparison form: strips all whitespace (unified across languages, shared by `<br>` offset conversion and equality comparison). */
export function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, '');
}

/** Check for CJK ideographs (including Kana / Hangul / fullwidth alphanumerics), aligned with subtitleSegmentation width semantics. */
export function isCjkChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xff10 && code <= 0xff19) ||
    (code >= 0xff21 && code <= 0xff3a) ||
    (code >= 0xff41 && code <= 0xff5a)
  );
}

/**
 * Determine the dominant language of a window (used to pick the length-limit dimension, same strategy as VideoCaptioner):
 * If CJK characters account for ≥ 30% of meaningful characters, apply the CJK limit — in mixed Chinese-English
 * spoken transcripts, Latin terms often appear in clusters, so a low threshold avoids skewing toward English terms.
 */
export function isMainlyCjk(text: string): boolean {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (isCjkChar(ch)) cjk += 1;
    else if (/[A-Za-z0-9]/.test(ch)) latin += 1;
  }
  const total = cjk + latin;
  if (total === 0) return false;
  return cjk / total >= 0.3;
}

/** CJK character count in a segment (for length validation: counts only ideographic characters, excluding punctuation/whitespace/Latin). */
export function cjkCharCount(text: string): number {
  let n = 0;
  for (const ch of text) if (isCjkChar(ch)) n += 1;
  return n;
}

/** Latin word count in a segment (number of non-empty whitespace-separated tokens). */
export function latinWordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}
