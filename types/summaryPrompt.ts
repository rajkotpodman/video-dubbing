/**
 * Product-level full-read summary prompt.
 *
 * Physically separated from the translation provider's systemPrompt (src/tr JSON protocol):
 * the summary provider does not have to be the translation provider, and summary output is
 * plain text, so it cannot go through the echo protocol.
 *
 * `settings.summaryPrompt` stores the user-edited version; empty / missing / whitespace-only
 * falls back to this factory default without writing a hardcoded migration on first launch,
 * so future factory updates are not locked out of the user's store.
 */

export const defaultSummaryPrompt = `# Role: Subtitle Analysis Assistant
You are a subtitle analysis assistant. Below are the current \${sourceLanguage} subtitles (one per line: id<TAB>source).

# Attention
Output a "translation summary" in \${targetLanguage} (to serve as context reference for subsequent batch translations), within 400 characters/words, and it must include:

1. **Content Overview**: What the current subtitle segment is about, including the topics or scenes involved.
2. **Key Speakers & References**: Speakers appearing in the current subtitles, people mentioned, and how they address each other. Limit strictly to what appears in the current subtitles; do not extrapolate unseen content.
3. **Tone & Unresolved Information**: The speakers' tone (formal/casual/sarcastic/tense, etc.) and any unresolved information in the current batch that may affect the coherence of subsequent translations.
4. **Titles, Proper Nouns & Potential Ambiguities**: Point out easily confused forms of address or unresolved references, **keeping the spelling from the source subtitles**. This item may be condensed if space is tight.

Proper noun rules (the summary is context for subsequent translation batches, not the translation itself):
- Use the exact spelling from the source subtitles for personal names, place names, titles/institutions, and forms of address so they align with subsequent source batches.
- If a proper noun glossary is attached in instructions: do not invent translations outside the glossary; **do not** rewrite proper nouns in the summary into glossary translations. Glossary injection handles translated names in subsequent translation batches.
- Do not add notes like "(tentative translation, to be confirmed)", and do not invent an alternate set of localized names.

# Output Format Requirements

1. Input is the current subtitle list, one per line as \`id<TAB>source\`; no timecodes; line breaks within source text are collapsed to \` / \`.
2. Output only the summary body.
3. No JSON, no per-cue translations, no stacked Markdown headings, and do not write it as a viewer guide or film review.
4. Do not translate adjacent cues line by line; this is not a translation task.
5. If space is tight, prioritize items 1-3 and condense or omit item 4.

# Examples

Input:
\`\`\`
0	Welcome to China
1	China is a beautiful country
\`\`\`

Output:
Opens by welcoming the audience to China and praising its scenery. The speaker addresses the audience in an enthusiastic, introductory tone. Proper noun "China" stays in the original form; keep the welcoming phrasing consistent throughout.
`;

/** Minimum total cue count in the file; below this, compression yields no information gain. */
export const SUMMARY_MIN_CUES = 20;

/** Minimum estimated batch count; for a single batch, the model already sees the full text. */
export const SUMMARY_MIN_BATCHES = 2;

/** Sentinel for "follow translation provider", isomorphic to refineProvider. */
export const FOLLOW_TRANSLATION_PROVIDER = 'follow-translation';

export const SUMMARY_GLOSSARY_HEADING =
  '## Proper Nouns (for reference: keep source-text spelling in the summary; do not rewrite into glossary translations)';

export const SUMMARY_BLOCK_HEADING =
  '## Episode Summary (refer to context and character states when translating; do not include in output JSON)';

export type SummaryErrorCode =
  | 'empty'
  | 'empty-after-think-strip'
  | 'skipped-trivial'
  | 'skipped-resume'
  | 'provider-unresolved'
  | 'provider-not-ai'
  | 'provider-unconfigured'
  | 'call-failed';

/** Runtime cap matching the factory prompt's "within 400 characters/words". CJK is counted by code point; other languages by word. */
export const SUMMARY_MAX_UNITS = 400;

const CJK_PRIMARY_SUBTAGS = new Set(['zh', 'ja', 'ko', 'yue']);

/**
 * Word-boundary segmenter. Structural typing + runtime probing, without relying on TS lib's Intl.Segmenter declaration.
 * Same pattern as the word-boundary segmenter in subtitleSegmentation.
 */
interface SummaryWordSegment {
  segment: string;
  index: number;
  isWordLike?: boolean;
}
interface SummaryWordSegmenter {
  segment(input: string): Iterable<SummaryWordSegment>;
}
type SummarySegmenterCtor = new (
  locale?: string,
  options?: { granularity?: 'word' | 'grapheme' | 'sentence' },
) => SummaryWordSegmenter;

const segmenterCache = new Map<string, SummaryWordSegmenter>();

/** Word-boundary segmenter. Returns null if construction fails or Segmenter is unavailable at runtime; callers fall back to whitespace splitting. */
export function summaryWordSegmenter(
  locale: string,
): SummaryWordSegmenter | null {
  const ctor =
    typeof Intl !== 'undefined'
      ? (Intl as { Segmenter?: SummarySegmenterCtor }).Segmenter
      : undefined;
  if (typeof ctor !== 'function') return null;
  const key = locale || '';
  const cached = segmenterCache.get(key);
  if (cached) return cached;
  try {
    const created = new ctor(locale || undefined, { granularity: 'word' });
    segmenterCache.set(key, created);
    return created;
  } catch {
    return null;
  }
}

/** Primary subtag (lowercase, first segment split on '-' or '_') belongs to CJK or Cantonese. */
export function isCjkSummaryTarget(targetLang: string): boolean {
  const primary = String(targetLang || '')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  return CJK_PRIMARY_SUBTAGS.has(primary);
}

export function isSummaryWhitespace(ch: string): boolean {
  return /^\s$/.test(ch);
}

/** Extract one Unicode code point from index without splitting surrogate pairs. */
export function nextSummaryCodePoint(
  text: string,
  index: number,
): { ch: string; end: number } {
  const cp = text.codePointAt(index) as number;
  const width = cp > 0xffff ? 2 : 1;
  return { ch: text.slice(index, index + width), end: index + width };
}

function countNonSpaceCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const step = nextSummaryCodePoint(text, i);
    if (!isSummaryWhitespace(step.ch)) count += 1;
    i = step.end;
  }
  return count;
}

function countWordsFallback(text: string): number {
  const parts = text.trim().match(/\S+/g);
  return parts ? parts.length : 0;
}

function countWords(text: string, targetLang: string): number {
  const segmenter = summaryWordSegmenter(targetLang.trim());
  if (!segmenter) return countWordsFallback(text);
  let count = 0;
  const parts = Array.from(segmenter.segment(text));
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].isWordLike) count += 1;
  }
  return count;
}

/**
 * Measure summary length.
 * For CJK targets, count Unicode code points: trim first, then strip whitespace (including newlines and fullwidth spaces).
 * Newlines are excluded so formatting does not inflate length past the cap; one surrogate pair counts as one code point.
 * For other targets, count words (Segmenter's isWordLike), falling back to whitespace splitting if Segmenter is unavailable at runtime.
 */
export function measureSummary(text: string, targetLang: string): number {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 0;
  if (isCjkSummaryTarget(targetLang)) return countNonSpaceCodePoints(trimmed);
  return countWords(trimmed, targetLang);
}

/** Empty / whitespace-only / non-string values always fall back to the factory default. */
export function resolveSummaryPrompt(stored?: unknown): string {
  if (typeof stored !== 'string') return defaultSummaryPrompt;
  const trimmed = stored.trim();
  return trimmed || defaultSummaryPrompt;
}

/**
 * Whether `settings` stores a customized version differing from the factory default.
 * Empty / missing / identical to the factory default all count as uncustomized, matching editor persistence semantics.
 */
export function isSummaryPromptCustomized(stored?: unknown): boolean {
  return resolveSummaryPrompt(stored).trim() !== defaultSummaryPrompt.trim();
}
