/**
 * Segmentation pass LLM protocol codec (design D3):
 *  - Input side: concatenate word/cue texts in a window into continuous source text for the LLM;
 *  - Output side: parse the model's `<br>`-tagged output into a list of segments.
 *
 * The protocol specifies "verbatim original text, insert <br> only", with equivalence enforced by
 * the validator; this module only handles formatting.
 */

import type { TokenTriple } from '../subtitleSegmentation';
import type { RefineWord } from './types';

/** Collapse consecutive whitespace into a single space (normalizes engines whose word tokens carry leading spaces). */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Tier 'word': window word sequence -> source text for LLM (verbatim concatenation + whitespace collapse). */
export function buildWindowText(words: RefineWord[]): string {
  return collapseWhitespace(words.map((w) => w.text ?? '').join(''));
}

/**
 * Tier 'segment': cue range -> source text for LLM. Cue texts are joined with a single space:
 * extra spaces between adjacent CJK segments are ignored by normalized comparison, whereas adjacent
 * Latin words require a separator to avoid sticking together.
 */
export function buildCueWindowText(
  cues: TokenTriple[],
  range?: [number, number],
): string {
  const [from, to] = range ?? [0, cues.length];
  return collapseWhitespace(
    cues
      .slice(from, to)
      .map((cue) => cue?.[2] ?? '')
      .join(' '),
  );
}

/**
 * Parse the LLM's `<br>`-tagged output into a list of segments:
 *  - Strip common wrappers (markdown code fences);
 *  - Remove line breaks (consistent with VideoCaptioner: occasional soft newlines from the model are not
 *    treated as break points—if the model uses newlines instead of <br> throughout, oversized segments
 *    trigger the validation feedback loop for predictable correction);
 *  - Split on `<br>` (tolerating `<br/>` / `<BR>` variants) and drop empty segments.
 */
export function parseBrSegments(raw: string): string[] {
  let text = (raw ?? '').trim();
  const fence = text.match(/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/);
  if (fence) text = fence[1].trim();
  text = text.replace(/\r?\n+/g, '');
  return text
    .split(/<br\s*\/?\s*>/i)
    .map((seg) => seg.trim())
    .filter(Boolean);
}
