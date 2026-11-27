/**
 * Pure conversion from per-engine word-level output -> RefineWord (milliseconds) (openspec: add-ai-subtitle-refine D6).
 *
 * Unreliable timestamps (missing / NaN) on either end are set to null: the alignment layer merges such words
 * into adjacent words without treating them as time boundaries, matching groupTokenCues's fault-tolerant
 * handling of empty-timestamp tokens.
 */

import type { NativeToken, TimedWord } from '../subtitleSegmentation';
import type { RefineWord } from './types';

/** builtin whisper.cpp native tokens (milliseconds, including confidence p) -> RefineWord. */
export function refineWordsFromNativeTokens(
  tokens: NativeToken[] | undefined,
): RefineWord[] {
  return (tokens ?? []).map((tok): RefineWord => {
    const t0 = Number(tok?.t0);
    const t1 = Number(tok?.t1);
    const word: RefineWord = {
      text: tok?.text ?? '',
      start: Number.isFinite(t0) ? t0 : null,
      end: Number.isFinite(t1) ? t1 : null,
    };
    if (typeof tok?.p === 'number' && Number.isFinite(tok.p)) {
      word.p = tok.p;
    }
    return word;
  });
}

/**
 * Collect low-confidence words (for proofreading pass annotation, design D7): word texts with token probability
 * below threshold, deduplicated and capped (to avoid overflowing the prompt). Only word-level engines
 * (builtin/faster-whisper) have p.
 */
export function collectSuspectWords(
  words: RefineWord[] | undefined,
  threshold = 0.5,
  cap = 40,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of words ?? []) {
    if (typeof w.p !== 'number' || w.p >= threshold) continue;
    const text = (w.text ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= cap) break;
  }
  return out;
}

/** Keep only low-confidence words that appear in the source subtitles of the current batch (spec: included in current batch prompt). */
export function filterSuspectWordsForBatch(
  suspectWords: string[] | undefined,
  sources: string[],
): string[] {
  if (!suspectWords?.length) return [];
  const haystack = sources.join('\n');
  return suspectWords.filter((w) => {
    const token = w.trim();
    return token.length > 0 && haystack.includes(token);
  });
}

/** faster-whisper word-level output (seconds, optionally with probability) -> RefineWord (milliseconds). */
export function refineWordsFromTimedWords(
  words: Array<TimedWord & { probability?: number }> | undefined,
): RefineWord[] {
  return (words ?? []).map((w): RefineWord => {
    const start = Number(w?.start);
    const end = Number(w?.end);
    const word: RefineWord = {
      text: w?.word ?? '',
      start: Number.isFinite(start) ? Math.round(start * 1000) : null,
      end: Number.isFinite(end) ? Math.round(end * 1000) : null,
    };
    if (typeof w?.probability === 'number' && Number.isFinite(w.probability)) {
      word.p = w.probability;
    }
    return word;
  });
}
