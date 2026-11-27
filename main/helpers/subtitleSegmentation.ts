/**
 * Token-to-subtitle aggregation for the built-in whisper.cpp engine (native segment-aware timeline).
 *
 * The upstream fork (buxuku/whisper.cpp) already provides at the native layer:
 *   - `token_timestamps:true, max_len:0` -> per-token output `{ text, t0, t1, p }` (t0/t1 in ms);
 *   - **segment-aware mapped** token timestamps: tokens falling inside speech segments are linearly
 *     mapped back to the original timeline, while tokens falling in inter-segment "artificial silence"
 *     usually snap to real speech boundaries; the native layer also exposes the VAD segments used
 *     for this transcription at zero extra cost.
 *
 * This module uses the same VAD segments to fix occasional cross-silence tokens, then performs
 * cue segmentation:
 *   tokensToTriples (ms -> [startStr,endStr,text])
 *     -> clampTriplesToSpeechSegments (pull cross-silence tokens/runs back into real speech segments)
 *     -> groupTokenCues (segment by token gap / sentence-end punctuation / soft-break punctuation /
 *        length limits; hard-limit splits backtrack to the nearest breakable punctuation to avoid
 *        orphaning sentence-final words)
 *     -> mergeShortCues (merge single-character fragments back into the adjacent cue)
 *     -> enforceMinDisplayDuration (minimum readable display duration guardrail).
 *
 * Pure functions (no dependency on electron / fs / native libraries) for easy `test:engines` unit
 * testing; time parsing/formatting is inlined accordingly.
 */

/** Subtitle / token triple: [startStr, endStr, text], with time formatted as `HH:MM:SS.mmm` or SRT comma form. */
export type TokenTriple = [string, string, string];

/** Per-token output from the native addon (t0/t1 in ms, original timeline, already segment-aware mapped). */
export interface NativeToken {
  text: string;
  t0: number;
  t1: number;
  p?: number;
}

export interface GroupTokenCuesOptions {
  /** Split when the gap between adjacent tokens exceeds this value (seconds) -- corresponds to natural pauses / inter-VAD silence. */
  maxGapSeconds?: number;
  /** Maximum duration of a single subtitle (seconds); force-splits if exceeded (prevents long monologues from merging into one cue). */
  maxDurationSeconds?: number;
  /** Maximum "visual width" of a single subtitle (CJK counts as 2, others as 1); force-splits if exceeded. */
  maxWidth?: number;
  /** Soft-break width: once cue visual width reaches this threshold, soft-break on pause punctuation (fullwidth/ASCII comma & semicolon; punctuation takes priority over hard limits). */
  softMaxWidth?: number;
  /** Soft-break duration (seconds): once cue duration reaches this threshold, soft-break on pause punctuation. */
  softMaxDuration?: number;
}

const DEFAULTS: Required<GroupTokenCuesOptions> = {
  maxGapSeconds: 0.5,
  maxDurationSeconds: 8,
  maxWidth: 40,
  softMaxWidth: 10,
  softMaxDuration: 2.5,
};

const MIN_USER_MAX_WIDTH = 8;
const MAX_USER_MAX_WIDTH = 120;

/**
 * Segmentation punctuation character sets (single source of truth): both `groupTokenCues`
 * (sentence-end closing / soft break / hard-break backtracking) and `resplitSubtitleCues`
 * (text-level fallback splitting) derive from these to avoid divergent behavior across modules.
 */
/** Sentence-ending punctuation characters: matching any marks a sentence boundary. */
const SENTENCE_END_CHARS = '\u3002\uff01\uff1f!?…';
/**
 * Pause (non-sentence-ending) punctuation characters for soft breaks. Intentionally excludes
 * Chinese enumeration comma (\u3001) and fullwidth colon (\uff1a), which often appear inside
 * numbers or enumerations (e.g. "138\u30010013\u3001800"), where soft breaking would fragment
 * a single logical unit.
 */
const SOFT_PUNCT_CHARS = '\uff0c,\uff1b;';
/**
 * Extra punctuation characters included during hard-break backtracking (enumeration comma, colon):
 * omitted from proactive soft breaks, but allowed during forced hard-break backtracking because
 * breaking after any punctuation is better than orphaning a trailing word into its own cue.
 */
const HARD_BREAK_EXTRA_CHARS = '\u3001\uff1a:';
/** Closing quotes / parentheses allowed immediately after segmentation punctuation. */
const TRAILING_CLOSERS = `["'”’\uff09)]*`;

/** Sentence-end punctuation: closes the current cue at this token (punctuation stays at cue end). */
const SENTENCE_END = new RegExp(`[${SENTENCE_END_CHARS}]${TRAILING_CLOSERS}$`);

/** Pause punctuation: triggers a soft break once the cue reaches soft width/duration (punctuation takes priority over hard width/duration limits). */
const SOFT_PUNCT = new RegExp(`[${SOFT_PUNCT_CHARS}]${TRAILING_CLOSERS}$`);

/** Breakable punctuation for hard-break backtracking: intra-sentence pause/enumeration punctuation (including enumeration comma and colon). */
const HARD_BREAK_PUNCT = new RegExp(
  `[${SOFT_PUNCT_CHARS}${HARD_BREAK_EXTRA_CHARS}]${TRAILING_CLOSERS}$`,
);

/** Text-level breakable characters (for `resplitSubtitleCues` fallback splitting): whitespace + sentence-end + all breakable punctuation. */
const TEXT_BREAK_CHAR = new RegExp(
  `[\\s${SENTENCE_END_CHARS}${SOFT_PUNCT_CHARS}${HARD_BREAK_EXTRA_CHARS}]`,
);

/** Punctuation-only token: should not be split into a standalone cue by length/duration limits (e.g., an isolated period). */
const PUNCT_ONLY = /^[\s\u3002\uff0e.,\uff0c\u3001!\uff01?\uff1f…:\uff1a;\uff1b"'”’()\uff08\uff09\u3010\u3011\u300a\u300b\-—~\uff5e]+$/;

/**
 * Word-boundary segmenter (second-level fallback for hard breaks): built-in ICU in Node/Electron,
 * including CJK dictionary segmentation. Lazy singleton; returns null if unavailable at runtime
 * (e.g., stripped ICU), in which case callers fall back to raw token/character boundaries
 * (matching prior behavior).
 * Uses structural typing + runtime probing (avoids depending on TS lib `Intl.Segmenter` declarations for lower targets).
 */
interface WordSegmenter {
  segment(input: string): Iterable<{ index: number }>;
}
type SegmenterCtor = new (
  locale?: string,
  options?: { granularity?: 'word' | 'grapheme' | 'sentence' },
) => WordSegmenter;

let wordSegmenter: WordSegmenter | null | undefined;
function getWordSegmenter(): WordSegmenter | null {
  if (wordSegmenter === undefined) {
    try {
      const ctor =
        typeof Intl !== 'undefined'
          ? (Intl as { Segmenter?: SegmenterCtor }).Segmenter
          : undefined;
      wordSegmenter =
        typeof ctor === 'function'
          ? new ctor(undefined, { granularity: 'word' })
          : null;
    } catch {
      wordSegmenter = null;
    }
  }
  return wordSegmenter;
}

/**
 * Word-boundary offset set for `text` (segment start offsets + text end, in UTF-16 code units):
 * splitting at any offset in the set will not split a word. Returns null if Segmenter is unavailable.
 */
function wordBoundaryOffsets(text: string): Set<number> | null {
  const segmenter = getWordSegmenter();
  if (!segmenter) return null;
  const bounds = new Set<number>();
  for (const part of Array.from(segmenter.segment(text))) {
    bounds.add(part.index);
  }
  bounds.add(text.length);
  return bounds;
}

/** Parses `HH:MM:SS.mmm` / `MM:SS` / raw seconds (comma or dot) into seconds; returns null if invalid. Exported for pure-logic modules. */
export function parseTime(time?: string): number | null {
  if (!time) return null;
  const normalized = time.trim().replace(',', '.');
  const parts = normalized.split(':').map((part) => Number(part));
  if (!parts.length || parts.some((part) => Number.isNaN(part))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}

/** Formats seconds to `HH:MM:SS,mmm` (SRT comma format). Exported for pure-logic modules (e.g., cloudAsrShared). */
export function formatTime(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  const pad = (value: number, len = 2) => String(value).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/** East-Asian-Width approximation: CJK / fullwidth counts as 2, others as 1. Used for single-line subtitle width limits and exported for `subtitleRefine` guardrails. */
export function visualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      code >= 0x1100 &&
      (code <= 0x115f ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6));
    width += wide ? 2 : 1;
  }
  return width;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Parses task-level subtitle length settings (3-state UI "subtitle segmentation mode", sharing `maxSubtitleChars`):
 *  - 0 / empty / invalid -> undefined (smart segmentation: uses engine defaults; built-in/cloud word-level pipelines include a width-40 fallback);
 *  - negative (UI stores -1) -> 'unlimited' (no length limit: breaks only on pauses/punctuation/duration, no hard width split);
 *  - positive -> width limit clamped to a readable range, using `visualWidth` semantics (CJK / fullwidth = 2, others = 1).
 */
function widthLimitFromConfig(
  config?: Record<string, unknown>,
): number | 'unlimited' | undefined {
  const raw = config?.maxSubtitleChars;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed === 0) return undefined;
  if (parsed < 0) return 'unlimited';
  return clampInteger(parsed, MIN_USER_MAX_WIDTH, MAX_USER_MAX_WIDTH);
}

export function getSubtitleCueOptions(
  config?: Record<string, unknown>,
): GroupTokenCuesOptions | undefined {
  const limit = widthLimitFromConfig(config);
  const options: GroupTokenCuesOptions = {};
  const duration = config?.subtitleMaxDuration;
  const gap = config?.subtitleMaxGap;
  if (
    typeof duration === 'number' &&
    Number.isFinite(duration) &&
    duration > 0
  ) {
    options.maxDurationSeconds = Math.max(0.5, Math.min(30, duration));
    options.softMaxDuration = Math.min(
      DEFAULTS.softMaxDuration,
      options.maxDurationSeconds,
    );
  }
  if (typeof gap === 'number' && Number.isFinite(gap) && gap >= 0) {
    options.maxGapSeconds = Math.min(5, gap);
  } else if (config?.preserveSpeechPauses === true) {
    options.maxGapSeconds = DEFAULTS.maxGapSeconds;
  }
  if (limit === 'unlimited') {
    // Unlimited length: disable hard width splitting (soft breaks / sentence-end punctuation / pause splits remain unchanged;
    // keep the 8s max duration to prevent an unpunctuated, pause-free stream from collapsing into one huge cue --
    // duration-triggered splits also backtrack to punctuation / word boundaries).
    options.maxWidth = Number.POSITIVE_INFINITY;
  } else if (limit) {
    options.maxWidth = limit;
    options.softMaxWidth = clampInteger(limit * 0.6, 6, limit);
  }
  return Object.keys(options).length ? options : undefined;
}

export function getMergeShortCueOptions(
  config?: Record<string, unknown>,
): MergeShortCuesOptions | undefined {
  const cueOptions = getSubtitleCueOptions(config);
  const options: MergeShortCuesOptions = {};
  if (cueOptions?.maxWidth !== undefined)
    options.maxWidth = cueOptions.maxWidth;
  if (cueOptions?.maxDurationSeconds !== undefined)
    options.maxDurationSeconds = cueOptions.maxDurationSeconds;
  if (config?.preserveSpeechPauses === true) options.maxJoinGapSeconds = 0;
  else if (cueOptions?.maxGapSeconds !== undefined)
    options.maxJoinGapSeconds = cueOptions.maxGapSeconds;
  return Object.keys(options).length ? options : undefined;
}

export function getMinDisplayDurationOptions(
  config?: Record<string, unknown>,
): MinDisplayDurationOptions | undefined {
  if (config?.preserveSpeechPauses === true) return { maxDurationSeconds: 0 };
  const duration = getSubtitleCueOptions(config)?.maxDurationSeconds;
  return duration === undefined
    ? undefined
    : { maxDurationSeconds: Math.min(2.5, duration) };
}

const CONTENT_CHAR = /[\p{L}\p{N}]/u;

/** Content character count: counts all Unicode letters and digits, excluding punctuation, whitespace, and symbols. */
function contentCharCount(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (CONTENT_CHAR.test(ch)) n += 1;
  }
  return n;
}

/**
 * Word-boundary backtracking (second-level fallback for hard breaks when punctuation is absent):
 * given the current cue's token texts and the incoming token text, returns index `i` meaning
 * "split after `texts[i]`" (same semantics as punctuation backtracking); -1 = do not backtrack.
 *
 * Only backtracks when splitting directly at `texts_end | incoming` would split a cross-boundary
 * word (that position is not a word boundary), and only backtracks to a token boundary aligned
 * with a word boundary -- ensuring neither resulting cue contains half a word.
 * Returns -1 if Segmenter is unavailable or no aligned boundary exists (falls back to direct token-boundary split).
 */
function wordAlignedCutIndex(texts: string[], incoming: string): number {
  const joined = texts.join('');
  const bounds = wordBoundaryOffsets(joined + incoming);
  if (!bounds) return -1;
  if (bounds.has(joined.length)) return -1; // Direct split position is already a word boundary; no backtracking needed
  let offset = 0;
  const tokenEnds = texts.map((t) => (offset += t.length));
  for (let i = texts.length - 2; i >= 0; i -= 1) {
    if (bounds.has(tokenEnds[i]) && joined.slice(0, tokenEnds[i]).trim()) {
      return i;
    }
  }
  return -1;
}

/**
 * Native per-token output (ms) -> TokenTriple (string timeline), fed into `groupTokenCues`.
 * If either timestamp is invalid (missing / NaN), outputs an empty string: `groupTokenCues` merges
 * that token's text into the current cue without using it as a split signal (no dropped text, no spurious split).
 */
export function tokensToTriples(tokens: NativeToken[]): TokenTriple[] {
  if (!Array.isArray(tokens)) return [];
  return tokens.map((tok): TokenTriple => {
    const t0 = Number(tok?.t0);
    const t1 = Number(tok?.t1);
    const startStr = Number.isFinite(t0) ? formatTime(t0 / 1000) : '';
    const endStr = Number.isFinite(t1) ? formatTime(t1 / 1000) : '';
    return [startStr, endStr, tok?.text ?? ''];
  });
}

/** Word-level output from faster-whisper (start/end in seconds). */
export interface TimedWord {
  start?: number;
  end?: number;
  word?: string;
}

export function wordsToTriples(words: TimedWord[] | undefined): TokenTriple[] {
  if (!Array.isArray(words)) return [];
  return words.map((word): TokenTriple => {
    const start = Number(word?.start);
    const end = Number(word?.end);
    const startStr = Number.isFinite(start) ? formatTime(start) : '';
    const endStr = Number.isFinite(end) ? formatTime(end) : '';
    return [startStr, endStr, word?.word ?? ''];
  });
}

function splitTextByWidth(text: string, maxWidth: number): string[] {
  const chunks: string[] = [];
  // Word boundary set (segmented once over full text, UTF-16 offsets): second-level breakpoint when no punctuation/whitespace is available, avoiding mid-word splits.
  const wordBounds = wordBoundaryOffsets(text);
  let buffer = '';
  // Invariant: `buffer` always equals `text.slice(bufStart, pos)`, so buffer offset `off` maps to global `bufStart + off`.
  let bufStart = 0;
  let pos = 0; // Starting offset of current character `ch` in `text`

  for (const ch of text) {
    const next = buffer + ch;
    if (buffer.trim() && visualWidth(next.trim()) > maxWidth) {
      const chars = Array.from(buffer);
      let cutIndex = -1;
      let offset = 0;
      for (const cur of chars) {
        offset += cur.length;
        if (TEXT_BREAK_CHAR.test(cur) && buffer.slice(0, offset).trim()) {
          cutIndex = offset;
        }
      }

      // Second-level breakpoint: no punctuation/whitespace available, and splitting at `buffer | ch` would break a word (`pos` is not a word boundary)
      // -> fall back to the last word boundary inside `buffer`; if still none, keep character-level split (fallback matching prior behavior).
      if (cutIndex <= 0 && wordBounds && !wordBounds.has(pos)) {
        for (let off = buffer.length - 1; off > 0; off -= 1) {
          if (wordBounds.has(bufStart + off) && buffer.slice(0, off).trim()) {
            cutIndex = off;
            break;
          }
        }
      }

      if (cutIndex > 0) {
        const head = buffer.slice(0, cutIndex).trim();
        if (head) chunks.push(head);
        const rest = buffer.slice(cutIndex);
        const restTrimmed = rest.trimStart();
        bufStart += cutIndex + (rest.length - restTrimmed.length);
        buffer = restTrimmed + ch;
      } else {
        chunks.push(buffer.trim());
        buffer = ch;
        bufStart = pos;
      }
    } else {
      buffer = next;
    }
    pos += ch.length;
  }

  const tail = buffer.trim();
  if (tail) chunks.push(tail);
  return chunks;
}

/**
 * Segment-level fallback re-splitting: splits cues exceeding the task-level width limit at
 * breakable text points (punctuation/whitespace first, falling back to `Intl.Segmenter` word
 * boundaries when absent, and character-level splitting only as a last resort -- avoiding word splits),
 * with timestamps **proportionally interpolated** by segment visual width (synthetic timing, not true word timing).
 *
 * Only for paths **without word-level timestamps** (local sherpa ASR / legacy acceleration-pack segment fallback /
 * cloud segment-level or whole-segment degradation). Paths with word-level timestamps always use `composeWordCues` --
 * `groupTokenCues` (with hard-break backtracking) segments on real word timestamps, strictly outperforming proportional interpolation.
 */
export function resplitSubtitleCues(
  cues: TokenTriple[],
  config?: Record<string, unknown>,
): TokenTriple[] {
  const options = getSubtitleCueOptions(config);
  const width = options?.maxWidth ?? Number.POSITIVE_INFINITY;
  const maxDuration = options?.maxDurationSeconds ?? Number.POSITIVE_INFINITY;
  if (
    (!Number.isFinite(width) && !Number.isFinite(maxDuration)) ||
    cues.length === 0
  )
    return cues;

  const out: TokenTriple[] = [];
  for (const cue of cues) {
    const text = cue?.[2] ?? '';
    const start = parseTime(cue?.[0]);
    const end = parseTime(cue?.[1]);
    const duration = start !== null && end !== null ? end - start : 0;
    const textWidth = visualWidth(text.trim());
    if (textWidth <= width && duration <= maxDuration) {
      out.push(cue);
      continue;
    }

    // No word timestamps: preserve source endpoints and approximate internal cuts by text weight.
    const maxWidth = Math.min(
      width,
      duration > maxDuration
        ? Math.max(
            1,
            Math.floor(
              (visualWidth(text.replace(/\s/g, '')) * maxDuration) / duration,
            ),
          )
        : Number.POSITIVE_INFINITY,
    );
    const parts = splitTextByWidth(text, maxWidth);
    if (start === null || end === null || end <= start || parts.length <= 1) {
      out.push(cue);
      continue;
    }

    const weights = parts.map((part) => Math.max(1, visualWidth(part)));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    let cursor = start;
    for (let i = 0; i < parts.length; i += 1) {
      const partEnd =
        i === parts.length - 1
          ? end
          : start +
            ((end - start) *
              weights
                .slice(0, i + 1)
                .reduce((sum, weight) => sum + weight, 0)) /
              totalWeight;
      out.push([formatTime(cursor), formatTime(partEnd), parts[i]]);
      cursor = partEnd;
    }
  }
  return out;
}

/** Speech segment exposed by whisper's internal VAD (seconds, original timeline). */
export interface SpeechSegment {
  start: number;
  end: number;
}

/** Native addon VAD segments (ms) -> `SpeechSegment` (seconds), sorted by start and discarding invalid segments. */
export function vadSegmentsToSpeech(
  vad: Array<{ t0: number; t1: number }> | undefined,
): SpeechSegment[] {
  if (!Array.isArray(vad)) return [];
  return vad
    .map((v) => ({ start: Number(v?.t0) / 1000, end: Number(v?.t1) / 1000 }))
    .filter(
      (s) =>
        Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start,
    )
    .sort((a, b) => a.start - b.start);
}

const SPEECH_EDGE_EPSILON_SECONDS = 0.08;

interface TokenSpeechContext {
  prevIndex: number | null;
  nextIndex: number | null;
  bridgeTargetIndex: number | null;
}

interface ParsedSpeechToken {
  start: number | null;
  end: number | null;
  text: string;
  raw: TokenTriple;
}

/** Intersection of the token with its maximally overlapping speech segment; returns null if there is no overlap. */
function bestTokenOverlap(
  start: number,
  end: number,
  segments: SpeechSegment[],
): { index: number; start: number; end: number } | null {
  let best: { index: number; start: number; end: number } | null = null;
  let bestDuration = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.start >= end) break;
    if (segment.end <= start) continue;
    const overlapStart = Math.max(start, segment.start);
    const overlapEnd = Math.min(end, segment.end);
    const duration = overlapEnd - overlapStart;
    if (duration > bestDuration) {
      bestDuration = duration;
      best = { index: i, start: overlapStart, end: overlapEnd };
    }
  }
  return best;
}

/** Speech segment containing a zero-duration token; returns null if outside all segments. */
function segmentIndexForPoint(
  point: number,
  segments: SpeechSegment[],
): number | null {
  const index = segments.findIndex(
    (segment) => point >= segment.start && point <= segment.end,
  );
  return index >= 0 ? index : null;
}

/**
 * Checks whether a token spans an entire interval of real silence.
 *
 * When whisper.cpp runs with VAD enabled, the first token after silence can be stretched to
 * `[prevSegEnd, nextSegStartOrInside]`. Its midpoint carries no semantic weight, and snapping
 * to the nearest boundary would pull the sentence start back into the previous sentence;
 * whenever a content token covers a full >0.5s VAD gap, assign it explicitly to the next segment.
 */
function bridgeTargetIndex(
  start: number,
  end: number,
  segments: SpeechSegment[],
): number | null {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const previous = segments[i];
    const next = segments[i + 1];
    if (next.start - previous.end <= DEFAULTS.maxGapSeconds) continue;
    if (
      start >= previous.end - SPEECH_EDGE_EPSILON_SECONDS &&
      start <= previous.end + SPEECH_EDGE_EPSILON_SECONDS &&
      end >= next.start - SPEECH_EDGE_EPSILON_SECONDS
    ) {
      return i + 1;
    }
  }
  return null;
}

function tokenSpeechContext(
  start: number,
  end: number,
  segments: SpeechSegment[],
): TokenSpeechContext {
  const bridge = bridgeTargetIndex(start, end, segments);
  if (bridge !== null) {
    return {
      prevIndex: bridge - 1,
      nextIndex: bridge,
      bridgeTargetIndex: bridge,
    };
  }

  let prevIndex: number | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].end <= start + SPEECH_EDGE_EPSILON_SECONDS) {
      prevIndex = i;
    }
  }
  const nextIndex = segments.findIndex(
    (segment) => segment.start >= end - SPEECH_EDGE_EPSILON_SECONDS,
  );
  return {
    prevIndex,
    nextIndex: nextIndex >= 0 ? nextIndex : null,
    bridgeTargetIndex: null,
  };
}

function sameTokenSpeechContext(
  left: TokenSpeechContext,
  right: TokenSpeechContext,
): boolean {
  return (
    left.prevIndex === right.prevIndex && left.nextIndex === right.nextIndex
  );
}

/**
 * Packs a contiguous run of content tokens within the same silence zone into the target speech segment.
 * - Forward run: strips artificial gaps from linear time-spreading and packs tightly; scales down proportionally if the target segment cannot fit all tokens.
 * - Backward run: preserves legacy compatibility semantics by collapsing all tokens to the end of the previous segment so `groupTokenCues` merges them with preceding text.
 */
function packFloatingRun(
  info: ParsedSpeechToken[],
  from: number,
  to: number,
  window: SpeechSegment,
  forward: boolean,
  segments: SpeechSegment[],
): TokenTriple[] {
  if (!forward) {
    return info
      .slice(from, to)
      .map((token) => [
        formatTime(window.end),
        formatTime(window.end),
        token.text,
      ]);
  }

  const durations = info.slice(from, to).map((token) => {
    const start = token.start as number;
    const end = token.end as number;
    const rawDuration = Math.max(0, end - start);
    if (bridgeTargetIndex(start, end, segments) === null) {
      return Math.max(0.08, rawDuration);
    }
    let crossedSilence = 0;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const gapStart = segments[i].end;
      const gapEnd = segments[i + 1].start;
      if (gapEnd <= start || gapStart >= end) continue;
      crossedSilence += Math.min(end, gapEnd) - Math.max(start, gapStart);
    }
    // Keep only the effective duration after subtracting crossed silence for a gap-bridging first token;
    // keep at least 80ms when flush with the boundary so it does not become a zero-duration cue or occupy the entire next segment.
    return Math.max(0.08, rawDuration - crossedSilence);
  });
  const totalDuration = durations.reduce((sum, duration) => sum + duration, 0);
  const targetDuration = Math.max(0, window.end - window.start);
  const scale =
    totalDuration > targetDuration && totalDuration > 0
      ? targetDuration / totalDuration
      : 1;
  const packedDuration = totalDuration * scale;
  let cursor = forward ? window.start : window.end - packedDuration;

  return info.slice(from, to).map((token, index): TokenTriple => {
    const start = cursor;
    cursor += durations[index] * scale;
    return [formatTime(start), formatTime(cursor), token.text];
  });
}

/**
 * Snaps per-token timestamps into real speech using whisper's **internal VAD segments** (already exposed by the addon at no extra cost, not an external second VAD pass):
 * - tokens already overlapping speech segments clamp to their maximally overlapping segment;
 * - bridge tokens spanning an entire silence gap are explicitly assigned to the following segment;
 * - contiguous content tokens in the same silence region are evaluated as a single run and tightly packed into one segment.
 *
 * Problem solved: whisper's token-level timestamps use a heuristic that distributes segment duration across tokens
 * by `voice_length`. When a transcription segment spans artificial silence (silence removed by VAD), models such as
 * `medium` smear token timestamps **continuously across the silence**. Picking the nearest segment per token by midpoint
 * splits a single sentence right across the silence, producing the #372 rolling misalignment ("second half of previous sentence +
 * first half of next sentence"); run-level assignment restores real gaps without pulling trailing words uniformly backward.
 */
export function clampTriplesToSpeechSegments(
  triples: TokenTriple[],
  segments: SpeechSegment[],
): TokenTriple[] {
  if (!Array.isArray(triples) || !segments?.length) return triples;
  const segs = [...segments]
    .filter(
      (segment) =>
        Number.isFinite(segment.start) &&
        Number.isFinite(segment.end) &&
        segment.end > segment.start,
    )
    .sort((a, b) => a.start - b.start);
  if (segs.length === 0) return triples;

  const info: ParsedSpeechToken[] = triples.map((triple) => ({
    start: parseTime(triple?.[0]),
    end: parseTime(triple?.[1]),
    text: triple?.[2] ?? '',
    raw: triple,
  }));
  const out: TokenTriple[] = triples.map((triple) => triple);

  const contextAt = (index: number): TokenSpeechContext | null => {
    const token = info[index];
    if (token.start === null || token.end === null) return null;
    return tokenSpeechContext(token.start, token.end, segs);
  };
  const isFloatingContent = (index: number): boolean => {
    const token = info[index];
    if (token.start === null || token.end === null) return false;
    const trimmed = token.text.trim();
    if (!trimmed || PUNCT_ONLY.test(trimmed)) return false;
    const context = contextAt(index);
    if (context?.bridgeTargetIndex !== null) return true;
    if (token.end > token.start) {
      return bestTokenOverlap(token.start, token.end, segs) === null;
    }
    return segmentIndexForPoint(token.start, segs) === null;
  };

  // Track the end timestamp already occupied in each speech segment in token order; the same segment may receive
  // multiple forward runs separated by whitespace/standalone punctuation, or already have anchored tokens,
  // so subsequent runs must not start at the segment start and overlap them.
  const outputCursorBySegment = new Map<number, number>();
  const recordOutputCursor = (segmentIndex: number, end: number) => {
    outputCursorBySegment.set(
      segmentIndex,
      Math.max(outputCursorBySegment.get(segmentIndex) ?? 0, end),
    );
  };
  let index = 0;
  while (index < info.length) {
    const token = info[index];
    if (token.start === null || token.end === null) {
      out[index] = token.raw;
      index += 1;
      continue;
    }

    if (!isFloatingContent(index)) {
      if (token.end > token.start) {
        const overlap = bestTokenOverlap(token.start, token.end, segs);
        out[index] = overlap
          ? [formatTime(overlap.start), formatTime(overlap.end), token.text]
          : token.raw;
        if (overlap) recordOutputCursor(overlap.index, overlap.end);
      } else {
        out[index] = token.raw;
        const pointSegment = segmentIndexForPoint(token.start, segs);
        if (pointSegment !== null) {
          recordOutputCursor(pointSegment, token.start);
        }
      }
      index += 1;
      continue;
    }

    const context = contextAt(index) as TokenSpeechContext;
    let runEnd = index + 1;
    while (
      runEnd < info.length &&
      !SENTENCE_END.test(info[runEnd - 1].text.trim()) &&
      isFloatingContent(runEnd) &&
      sameTokenSpeechContext(context, contextAt(runEnd) as TokenSpeechContext)
    ) {
      runEnd += 1;
    }

    const first = info[index];
    const last = info[runEnd - 1];
    const previous =
      context.prevIndex !== null ? segs[context.prevIndex] : null;
    const next = context.nextIndex !== null ? segs[context.nextIndex] : null;
    const gapToPrevious = previous
      ? Math.max(0, first.start! - previous.end)
      : Number.POSITIVE_INFINITY;
    const gapToNext = next
      ? Math.max(0, next.start - last.end!)
      : Number.POSITIVE_INFINITY;
    const forward =
      context.bridgeTargetIndex !== null || gapToNext <= gapToPrevious;
    const target = forward ? next : previous;
    const targetIndex = forward ? context.nextIndex : context.prevIndex;

    if (target) {
      let window = target;
      if (forward) {
        let windowStart = Math.max(
          target.start,
          targetIndex !== null
            ? (outputCursorBySegment.get(targetIndex) ?? target.start)
            : target.start,
        );
        const previousOutputEnd =
          index > 0 ? parseTime(out[index - 1]?.[1]) : null;
        if (previousOutputEnd !== null && previousOutputEnd > target.start) {
          windowStart = Math.min(
            Math.max(windowStart, previousOutputEnd),
            target.end,
          );
        }

        // Do not encroach on subsequent anchored tokens; otherwise a forward-shifted run could overtake
        // later tokens and cause `groupTokenCues` to emit out-of-order or overlapping cues.
        let windowEnd = target.end;
        for (let i = runEnd; i < info.length; i += 1) {
          const follower = info[i];
          if (follower.start === null || follower.end === null) continue;
          if (follower.start >= target.end) break;
          if (isFloatingContent(i)) continue;
          const overlapStart = Math.max(follower.start, target.start);
          const overlapEnd = Math.min(follower.end, target.end);
          if (
            overlapEnd > overlapStart ||
            (follower.start === follower.end &&
              follower.start >= target.start &&
              follower.start <= target.end)
          ) {
            windowEnd = Math.max(
              windowStart,
              Math.min(windowEnd, overlapStart),
            );
            break;
          }
        }
        window = { start: windowStart, end: windowEnd };
      }
      const packed = packFloatingRun(
        info,
        index,
        runEnd,
        window,
        forward,
        segs,
      );
      for (let i = index; i < runEnd; i += 1) {
        out[i] = packed[i - index];
      }
      if (forward && targetIndex !== null && packed.length > 0) {
        const packedEnd = parseTime(packed[packed.length - 1][1]);
        if (packedEnd !== null) {
          recordOutputCursor(targetIndex, packedEnd);
        }
      }
    }
    index = runEnd;
  }

  return out;
}

export interface ClampDominantOptions {
  /** Clamp a cue only to speech segments covered by it at >= this ratio (default 0.5), avoiding weak overlaps that clip cues into fragments. */
  minSegmentCoverage?: number;
  /** Minimum duration after clamping (seconds); if shorter, abandon clamping and keep the original cue (default 0.3). */
  minDurationSeconds?: number;
}

const CLAMP_DOMINANT_DEFAULTS: Required<ClampDominantOptions> = {
  minSegmentCoverage: 0.5,
  minDurationSeconds: 0.3,
};

/**
 * Cue-level "dominant segment" clamping -- **for VAD-off (highest-text-accuracy preset) only**.
 *
 * When VAD is off, token timestamps are **linear end-to-end** (no inter-segment pauses to break on),
 * so per-token clamping would shred words spanning silence and emit 0-duration fragments. Instead,
 * **after sentence grouping**, clamp cue start/end to speech segments substantially covered by the cue
 * (`overlap / segLen >= minSegmentCoverage`): shifts the whole cue past leading silence / pulls end
 * before trailing silence -- **never splits words**, only creates or widens adjacent pause gaps,
 * never moves text elsewhere, and never reorders cues. Returns the original cue if no segment is
 * substantially covered or the clamped cue is too short. Empty `segments` -> unchanged (graceful degradation).
 */
export function clampCuesToDominantSegments(
  cues: TokenTriple[],
  segments: SpeechSegment[],
  options: ClampDominantOptions = {},
): TokenTriple[] {
  const opts = { ...CLAMP_DOMINANT_DEFAULTS, ...options };
  if (cues.length === 0 || !segments || segments.length === 0) return cues;
  const sorted = [...segments]
    .filter(
      (s) =>
        Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start,
    )
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return cues;

  return cues.map((cue) => {
    const s = parseTime(cue?.[0]);
    const e = parseTime(cue?.[1]);
    if (s === null || e === null || e <= s) return cue;
    let lo: number | null = null;
    let hi: number | null = null;
    for (const seg of sorted) {
      if (seg.start >= e) break;
      if (seg.end <= s) continue;
      const overlap = Math.min(e, seg.end) - Math.max(s, seg.start);
      const segLen = seg.end - seg.start;
      if (segLen <= 0 || overlap / segLen < opts.minSegmentCoverage) continue;
      if (lo === null) lo = Math.max(s, seg.start);
      hi = Math.min(e, seg.end);
    }
    if (lo === null || hi === null || hi <= lo) return cue;
    if (hi - lo < opts.minDurationSeconds) return cue;
    return [formatTime(lo), formatTime(hi), cue?.[2] ?? ''];
  });
}

export interface DropDeepSilenceOptions {
  /** Cue has zero overlap with all speech segments and is > this distance (seconds) from the nearest segment -> treat as deep-silence hallucination and drop (default 1.5s). */
  minSilenceDistanceSeconds?: number;
}

const DROP_DEFAULTS: Required<DropDeepSilenceOptions> = {
  minSilenceDistanceSeconds: 1.5,
};

/**
 * Drops "dangling cues inside deep silence" -- **guardrail for VAD-off mode only**. With VAD off,
 * tokens follow real speech flow most closely, but whisper can hallucinate text during long silences;
 * drops a cue only if it has zero overlap with all speech segments **and** its distance to the nearest
 * segment exceeds the threshold (real trailing/leading words hugging a boundary at distance ~0 are kept).
 * Modifies neither timestamps nor text -- strictly keeps or drops whole cues. Empty `segments` -> unchanged.
 */
export function dropCuesInDeepSilence(
  cues: TokenTriple[],
  segments: SpeechSegment[],
  options: DropDeepSilenceOptions = {},
): TokenTriple[] {
  if (cues.length === 0 || !segments || segments.length === 0) return cues;
  const opts = { ...DROP_DEFAULTS, ...options };
  const sorted = [...segments]
    .filter(
      (s) =>
        Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start,
    )
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return cues;

  return cues.filter((cue) => {
    const s = parseTime(cue?.[0]);
    const e = parseTime(cue?.[1]);
    if (s === null || e === null || e <= s) return true;
    let dist = Infinity;
    for (const seg of sorted) {
      if (Math.min(e, seg.end) - Math.max(s, seg.start) > 0) return true;
      if (seg.end <= s) dist = Math.min(dist, s - seg.end);
      else if (seg.start >= e) dist = Math.min(dist, seg.start - e);
    }
    return dist <= opts.minSilenceDistanceSeconds;
  });
}

/**
 * Aggregates per-token transcription into subtitle cues. Split triggers (union):
 * 1) token gap > maxGapSeconds (natural pause, primary signal -- native segment-aware mapping already surfaces inter-segment pauses this way);
 * 2) current cue hits sentence-ending punctuation (sentence boundary);
 * 3) cue reaches soft length (`softMaxWidth` / `softMaxDuration`) and hits pause punctuation (comma/semicolon) -> punctuation-priority soft break (§6.2);
 * 4) accumulated duration / width exceeds hard limit (`maxDuration` / `maxWidth`) as a fallback to prevent uninterrupted speech from merging into one cue.
 *    Hard cuts **prefer backtracking** to split after the last breakable punctuation inside the cue (comma, semicolon, enumeration comma, colon),
 *    making the remainder (with real word-level timestamps) the start of the next cue instead of orphaning sentence-final words;
 *    if the remainder plus the incoming token still exceeds limits, the remainder is flushed as its own cue (guaranteeing no cue exceeds width limits);
 *    when no breakable punctuation exists inside the cue, **fall back to word boundaries** (`Intl.Segmenter`, avoiding splitting multi-character words across token seams),
 *    and if none is found, split directly at the token boundary.
 *
 * Also: if a new cue starts with a punctuation-only token, attach it to the end of the previous cue (leading-punctuation attribution §6.2,
 * avoiding cues that start with a comma; only appends characters without altering the previous cue's timestamps).
 * Safely degrades for non-token-level inputs (already full sentences): splits only on inter-segment pauses/length.
 */
export function groupTokenCues(
  tokens: TokenTriple[],
  options: GroupTokenCuesOptions = {},
): TokenTriple[] {
  const opts = { ...DEFAULTS, ...options };
  const cues: TokenTriple[] = [];

  // Token buffer for the current cue: keeps per-token timestamps so hard-break backtracking can re-split at punctuation.
  interface BufTok {
    start: number;
    end: number;
    text: string;
  }
  let buf: BufTok[] = [];
  let curStart = 0;
  let curEnd = 0;
  let curText = '';
  let hasCur = false;

  const setCur = (toks: BufTok[]) => {
    buf = toks;
    hasCur = toks.length > 0;
    if (!hasCur) {
      curText = '';
      return;
    }
    curStart = toks[0].start;
    curEnd = toks.reduce((m, t) => Math.max(m, t.end), toks[0].end);
    curText = toks.map((t) => t.text).join('');
  };

  const flush = () => {
    if (!hasCur) return;
    const text = curText.trim();
    if (text) {
      cues.push([formatTime(curStart), formatTime(curEnd), text]);
    }
    setCur([]);
  };

  for (const token of tokens) {
    const start = parseTime(token?.[0]);
    const end = parseTime(token?.[1]);
    const text = token?.[2] ?? '';

    // Token with missing timestamps: merge into the current cue's text (not a split signal) to avoid dropping words.
    if (start === null || end === null) {
      if (hasCur) {
        curText += text;
        if (buf.length) buf[buf.length - 1].text += text;
      }
      continue;
    }

    if (hasCur) {
      const gap = start - curEnd;
      const nextDuration = Math.max(end, curEnd) - curStart;
      const nextWidth = visualWidth(curText) + visualWidth(text);
      // Punctuation-only tokens do not trigger length/duration splits (preventing standalone period/comma cues),
      // while real pauses (gap) still split.
      const punctOnly = PUNCT_ONLY.test(text.trim());
      if (gap > opts.maxGapSeconds) {
        flush();
      } else if (
        !punctOnly &&
        (nextDuration > opts.maxDurationSeconds || nextWidth > opts.maxWidth)
      ) {
        // Hard limit triggered: backtrack to split after the last breakable punctuation in the cue (avoids orphaned trailing words).
        // The remainder (tokens after punctuation) starts the new cue; if the remainder plus this token still exceeds limits,
        // flush the remainder as its own cue as well (guarantees no cue exceeds maxWidth; single-char remainders are reclaimed by `mergeShortCues`).
        let cut = -1;
        for (let i = buf.length - 2; i >= 0; i -= 1) {
          if (HARD_BREAK_PUNCT.test(buf[i].text.trim())) {
            cut = i;
            break;
          }
        }
        // Second-level fallback: when the cue has no breakable punctuation (common in unpunctuated cloud/raw whisper streams),
        // if a direct split would bisect a cross-boundary word (CJK tokens are often single characters),
        // split at the nearest token boundary aligned with a word boundary so words stay intact; otherwise split at the token boundary.
        if (cut < 0) {
          cut = wordAlignedCutIndex(
            buf.map((t) => t.text),
            text,
          );
        }
        if (cut >= 0) {
          const rest = buf.slice(cut + 1);
          setCur(buf.slice(0, cut + 1));
          flush();
          setCur(rest);
          const restWidth = visualWidth(curText) + visualWidth(text);
          const restDuration = Math.max(end, curEnd) - curStart;
          if (
            restWidth > opts.maxWidth ||
            restDuration > opts.maxDurationSeconds
          ) {
            flush();
          }
        } else {
          flush();
        }
      }
    }

    if (!hasCur) {
      // Leading punctuation attribution (§6.2): do not start a new cue with pure punctuation; attach it to the previous cue's end
      // to avoid cues starting with a leading comma (punctuation timestamps inside silence are unreliable, so append text only without changing timestamps).
      if (PUNCT_ONLY.test(text.trim()) && cues.length > 0) {
        const prev = cues[cues.length - 1];
        prev[2] += text.trim();
        continue;
      }
      setCur([{ start, end, text }]);
    } else {
      buf.push({ start, end, text });
      curText += text;
      curEnd = Math.max(curEnd, end);
    }

    // Close current cue (punctuation is already included in `curText`):
    //  - sentence-ending punctuation: split immediately (sentence boundary);
    //  - pause punctuation: soft-break once cue reaches soft width/duration (§6.2, punctuation takes priority over hard limits to avoid mid-word splits).
    const trimmed = text.trim();
    if (
      SENTENCE_END.test(trimmed) ||
      (SOFT_PUNCT.test(trimmed) &&
        (visualWidth(curText) >= opts.softMaxWidth ||
          curEnd - curStart >= opts.softMaxDuration))
    ) {
      flush();
    }
  }

  flush();
  return cues;
}

export interface MergeShortCuesOptions {
  /** Cues with content character count <= this value are treated as short fragments and merged into the previous cue (default 1 = single char or char + punctuation). */
  minContentChars?: number;
  /** Merge only when the gap from the previous cue is <= this value (seconds) -- bridges "intra-word false pauses" without crossing real pauses (default 1.2s). */
  maxJoinGapSeconds?: number;
  /** Maximum visual width after merging; if exceeded, keep the fragment separate (prevents oversized cues, default 40). */
  maxWidth?: number;
  maxDurationSeconds?: number;
}

const MERGE_DEFAULTS: Required<MergeShortCuesOptions> = {
  minContentChars: 1,
  maxJoinGapSeconds: 1.2,
  maxWidth: 40,
  maxDurationSeconds: Number.POSITIVE_INFINITY,
};

/**
 * Merges "overly short fragment cues" (§6.2 robustness): merges cues with content character count <= `minContentChars` into the previous cue.
 *
 * Motivation: sub-second fragments mis-split mid-word by weaker models (e.g., `base`) cause `groupTokenCues` to emit single characters as standalone cues.
 * This post-processing pass merges such fragments back into the adjacent cue:
 *  - evaluates "content character count" rather than visual width (a CJK period also has width 2, so width alone would miss "char + period" fragments);
 *  - merges only when gap from the previous cue <= `maxJoinGapSeconds` (bridges intra-word false pauses, **never crosses real pauses**, which are typically several seconds);
 *  - skips merging if combined visual width exceeds `maxWidth` (prevents cramming fragments into oversized cues);
 *  - consecutive fragments cascade into the same cue (if the first fragment is preceded by a real pause, it stays as-is).
 *
 * Timing: extends the previous cue's end to the fragment's end (the fragment was spoken near there; single-char error is negligible); output timestamps are uniformly normalized.
 */
export function mergeShortCues(
  cues: TokenTriple[],
  options: MergeShortCuesOptions = {},
): TokenTriple[] {
  const opts = { ...MERGE_DEFAULTS, ...options };
  if (cues.length === 0) return cues;
  const out: TokenTriple[] = [];
  for (const cue of cues) {
    const s = parseTime(cue?.[0]);
    const e = parseTime(cue?.[1]);
    const text = cue?.[2] ?? '';
    const startStr = s !== null ? formatTime(s) : (cue?.[0] ?? '');
    const endStr = e !== null ? formatTime(e) : (cue?.[1] ?? '');
    const isFragment =
      text.trim() !== '' && contentCharCount(text) <= opts.minContentChars;
    if (out.length > 0 && isFragment && s !== null) {
      const prev = out[out.length - 1];
      const pe = parseTime(prev[1]);
      const pw = visualWidth((prev[2] ?? '').trim());
      const gap = pe !== null ? s - pe : Infinity;
      const ps = parseTime(prev[0]);
      if (
        gap <= opts.maxJoinGapSeconds &&
        (ps === null || e === null || e - ps <= opts.maxDurationSeconds) &&
        pw + visualWidth(text.trim()) <= opts.maxWidth
      ) {
        prev[2] = (prev[2] ?? '') + text;
        if (e !== null && (pe === null || e > pe)) prev[1] = endStr;
        continue;
      }
    }
    out.push([startStr, endStr, text]);
  }
  return out;
}

export interface MinDisplayDurationOptions {
  /** Hard lower bound on minimum display duration per subtitle (seconds, default 0.8). */
  minDurationSeconds?: number;
  /** Readable duration estimate as `contentCharCount * perCharSeconds`, taking max with the lower bound (default 0.06 s/char). Set to 0 to disable length scaling and use only the hard floor. */
  perCharSeconds?: number;
  /** Upper bound on readable duration (seconds) -- even longer text is not forced to extend past this value (default 2.5). */
  maxDurationSeconds?: number;
  /** Protective gap preserved before the next cue's start when extending the end timestamp (seconds), keeping pauses visible and preventing overlap (default 0.1). */
  guardGapSeconds?: number;
}

const MIN_DISPLAY_DEFAULTS: Required<MinDisplayDurationOptions> = {
  minDurationSeconds: 0.8,
  perCharSeconds: 0.06,
  maxDurationSeconds: 2.5,
  guardGapSeconds: 0.1,
};

/**
 * Enforces a "minimum readable display duration" for every subtitle cue (design D15, final guardrail).
 *
 * Motivation: a `maxWidth` hard split may land right where whisper compressed a sentence-initial word before
 * a speech-segment boundary, producing a cue with normal text but duration < 0.5s. `mergeShortCues` does not
 * absorb these (not single-char fragments), so they would flash by unreadably in the final output.
 *
 * This function only extends an overly short cue's **end** toward the desired readable duration, capped at
 * `nextStart - guardGap`: it only consumes trailing silence after the cue, never overlaps the next cue,
 * never shortens any cue, and never modifies start timestamps or text.
 * Desired duration = `clamp(contentCharCount * perCharSeconds, minDurationSeconds, maxDurationSeconds)`.
 *
 * Safety boundary: the final cue (with no parseable subsequent start) is not extended -- as a pure function
 * without total audio length, extending the last cue could overrun audio end; `trimSubtitleTrailingSilence` handles it.
 * When the next cue is too close to leave usable slack, returns the cue unchanged (partial improvement only).
 */
export function enforceMinDisplayDuration(
  cues: TokenTriple[],
  options: MinDisplayDurationOptions = {},
): TokenTriple[] {
  const opts = { ...MIN_DISPLAY_DEFAULTS, ...options };
  if (cues.length === 0) return cues;

  const parsed = cues.map((cue) => ({
    s: parseTime(cue?.[0]),
    e: parseTime(cue?.[1]),
    text: cue?.[2] ?? '',
    raw: cue,
  }));

  return parsed.map((cur, idx): TokenTriple => {
    const { s, e, text, raw } = cur;
    if (s === null || e === null || e <= s) return raw; // Unparseable / invalid -> keep as-is
    const normalized: TokenTriple = [formatTime(s), formatTime(e), text];
    const desired = Math.min(
      opts.maxDurationSeconds,
      Math.max(
        opts.minDurationSeconds,
        contentCharCount(text) * opts.perCharSeconds,
      ),
    );
    if (e - s >= desired) return normalized; // Already long enough

    // Next cue's parseable start = extension cap; none (last cue or all following unparseable) -> conservatively do not extend.
    let nextStart: number | null = null;
    for (let k = idx + 1; k < parsed.length; k += 1) {
      if (parsed[k].s !== null) {
        nextStart = parsed[k].s;
        break;
      }
    }
    if (nextStart === null) return normalized;

    const newEnd = Math.min(s + desired, nextStart - opts.guardGapSeconds);
    if (newEnd <= e) return normalized; // Next cue is too close, no slack to extend -> keep as-is
    return [formatTime(s), formatTime(newEnd), text];
  });
}

/**
 * Unified entry point for word-level cue segmentation: `groupTokenCues` -> `mergeShortCues` -> `enforceMinDisplayDuration`,
 * wired to task-level `maxSubtitleChars` (0 / omitted = engine default segmentation; -1 = unlimited length,
 * breaking only on pauses / punctuation / duration without hard width splits).
 *
 * The word-level path **skips** text-level `resplit` fallback: width limits are already guaranteed on real word
 * timestamps by `groupTokenCues` (including hard-break backtracking to the nearest breakable punctuation),
 * so layering proportional interpolation on top would only degrade timestamps.
 * "Pure word-level" engines such as faster-whisper / cloud dictation use this entry point directly; the built-in engine
 * keeps explicit assembly because it inserts VAD / energy-clamping steps before and after grouping, while also omitting `resplit`.
 */
export function composeWordCues(
  triples: TokenTriple[],
  config?: Record<string, unknown>,
): TokenTriple[] {
  return enforceMinDisplayDuration(
    mergeShortCues(
      groupTokenCues(triples, getSubtitleCueOptions(config)),
      getMergeShortCueOptions(config),
    ),
    getMinDisplayDurationOptions(config),
  );
}
