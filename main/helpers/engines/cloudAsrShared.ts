/**
 * Pure logic for converting cloud dictation (online ASR) results -> subtitles via cue composition / degradation (no electron / fs / network).
 *
 * Word-level timestamps take priority: map OpenAI-compatible word timestamps to built-in NativeToken and reuse the whisper.cpp
 * engine's cue-composition pipeline (composeWordCues = groupTokenCues -> mergeShortCues ->
 * enforceMinDisplayDuration, including task-level maxSubtitleChars), allowing "whisper-1 single Chinese segment +
 * character-level timestamps" to break naturally into multiple natural subtitles (consistent with spike verification).
 * Without word-level timestamps (e.g., gpt-4o-transcribe) -> segment-level / full-text fallback (chosen by caller).
 *
 * Pure functions facilitate test:engines unit tests (time formatting reuses subtitleSegmentation.formatTime,
 * without introducing fileUtils / electron dependencies).
 */
import {
  tokensToTriples,
  composeWordCues,
  formatTime,
  type NativeToken,
  type TokenTriple,
} from '../subtitleSegmentation';
import type { AsrSegment, AsrWord } from '../../service/asr/types';

/** Whether a token needs a leading space: starts with ASCII letter/digit (Latin words); no space for CJK/punctuation. */
export function needsSpaceBefore(token: string): boolean {
  return /^[A-Za-z0-9]/.test(token);
}

const PUNCTUATION_OR_SYMBOL_ONLY = /^[\p{P}\p{S}]+$/u;

/**
 * Punctuation realignment (best-effort): whisper-1 word-level timestamps (especially for Chinese) omit punctuation, while the full `text` includes it.
 * Locate each word sequentially in fullText and reattach any punctuation appearing between words or at the end back onto the "previous word" text,
 * so composed subtitles carry natural punctuation. Only pure punctuation/symbol gaps are reattached; non-punctuation gaps caused by
 * failed alignment are ignored to avoid duplicating subtitle text.
 */
export function realignPunctuation(
  words: AsrWord[],
  fullText?: string,
): AsrWord[] {
  const result = (words ?? []).map((w) => ({ ...w }));
  const text = (fullText ?? '').trim();
  if (!text || result.length === 0) return result;

  let cursor = 0;
  for (let i = 0; i < result.length; i += 1) {
    const token = String(result[i].word ?? '').trim();
    if (!token) continue;
    const idx = text.indexOf(token, cursor);
    if (idx < 0) continue; // Alignment failed: skip this word (leave unchanged)
    const gap = text.slice(cursor, idx).replace(/\s+/g, '');
    if (gap && i > 0 && PUNCTUATION_OR_SYMBOL_ONLY.test(gap)) {
      result[i - 1].word = String(result[i - 1].word ?? '') + gap;
    }
    cursor = idx + token.length;
  }
  const tail = text.slice(cursor).replace(/\s+/g, '');
  if (tail && PUNCTUATION_OR_SYMBOL_ONLY.test(tail)) {
    result[result.length - 1].word =
      String(result[result.length - 1].word ?? '') + tail;
  }
  return result;
}

/** Word-level timestamps (seconds) -> built-in NativeToken (milliseconds). Add a leading space for Latin words for proper tokenization; none for CJK. */
export function wordsToNativeTokens(words: AsrWord[]): NativeToken[] {
  return (words ?? []).map((w) => {
    const t = String(w.word ?? '');
    const text = needsSpaceBefore(t) ? ` ${t}` : t;
    return {
      text,
      t0: Math.round(Number(w.start) * 1000),
      t1: Math.round(Number(w.end) * 1000),
    };
  });
}

/** Add an overall offset (seconds) to word-level timestamps for reassembling chunks onto the original timeline. */
export function offsetWords(words: AsrWord[], offsetSec: number): AsrWord[] {
  if (!offsetSec) return (words ?? []).map((w) => ({ ...w }));
  return (words ?? []).map((w) => ({
    word: w.word,
    start: Number(w.start) + offsetSec,
    end: Number(w.end) + offsetSec,
  }));
}

/**
 * Word-level timeline (milliseconds NativeToken, with punctuation reattached): shares source with cue composition for word-level sidecar persistence
 * (openspec: add-ai-subtitle-refine D6).
 */
export function wordTimelineTokens(result: {
  words?: AsrWord[];
  text?: string;
}): NativeToken[] {
  return wordsToNativeTokens(
    realignPunctuation(result.words ?? [], result.text),
  );
}

/**
 * Word-level path: realign punctuation -> NativeToken -> reuse unified cue-composition exit (composeWordCues,
 * including task-level maxSubtitleChars) to produce subtitle triples (without trailing trim).
 * Trailing-silence trim (trimSubtitleTrailingSilence) is applied by the engine once the local WAV is available.
 */
export function wordCuesFromResult(
  result: {
    words?: AsrWord[];
    text?: string;
  },
  config?: Record<string, unknown>,
): TokenTriple[] {
  const triples = tokensToTriples(wordTimelineTokens(result));
  return composeWordCues(triples, config);
}

/** Segment-level fallback: AsrSegment[] -> subtitle triples, with optional offset (seconds). */
export function segmentCuesFromSegments(
  segments: AsrSegment[] | undefined,
  offsetSec = 0,
): TokenTriple[] {
  return (segments ?? [])
    .filter(
      (s) =>
        Number.isFinite(s.start) &&
        Number.isFinite(s.end) &&
        s.end > s.start &&
        String(s.text ?? '').trim() !== '',
    )
    .map(
      (s): TokenTriple => [
        formatTime(s.start + offsetSec),
        formatTime(s.end + offsetSec),
        String(s.text ?? '').trim(),
      ],
    );
}

/** Full-text fallback: when neither word-level nor segment-level data is available, emit a single cue over [offset, offset+duration]. */
export function singleCueFromText(
  text: string,
  startSec: number,
  endSec: number,
): TokenTriple[] {
  const t = String(text ?? '').trim();
  if (!t || !(endSec > startSec)) return [];
  return [[formatTime(startSec), formatTime(endSec), t]];
}
