/**
 * Echo-anchored text similarity utilities.
 *
 * Used to compare the model-echoed source text (`src`) against the actual subtitle source text:
 * when merging or slip misalignment occurs, the echoed text will inevitably fail to match the
 * true source text for that ID, allowing deterministic detection via normalized edit similarity.
 */

const NON_LETTER_OR_NUMBER = new RegExp('[^\\p{L}\\p{N}]+', 'gu');

/**
 * Normalization: Unicode-compatible case and width normalization, stripping punctuation and whitespace.
 *
 * Uses Unicode character classes rather than enumerating specific scripts to prevent content in
 * languages like Russian or Arabic from being stripped empty before comparison.
 */
export function normalizeForComparison(text: string): string {
  return (text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(NON_LETTER_OR_NUMBER, '');
}

/** Two-row DP Levenshtein distance; item-by-item comparison within a batch runs in milliseconds. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * Normalized edit similarity (0~1), where 1 means an exact match.
 * Returns 0 if either string is empty after normalization (cannot be determined, treated as mismatch).
 */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const distance = levenshtein(na, nb);
  return 1 - distance / Math.max(na.length, nb.length);
}

/** Threshold between echoed `src` and actual source text (empirically 0.75 distinguishes normal paraphrasing from merge/slip misalignment). */
export const ECHO_SIMILARITY_THRESHOLD = 0.75;
