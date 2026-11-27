/**
 * Segmentation pass prompts (design D3): verbatim + `<br>` insertion protocol.
 *
 * Constraints and few-shot examples are adapted from VideoCaptioner's proven split prompt design
 * (unchanged original text, insert tags only, dual length limits). Feedback rounds feed back
 * validator-located errors together with the previous output—since the translator interface is
 * single-turn, embedding the previous output simulates a multi-turn feedback loop.
 */

import type { RefineLimits } from './types';

export function buildSegmentationSystemPrompt(limits: RefineLimits): string {
  return `You are a professional subtitle segmentation expert. Your task is to split continuous transcript text into subtitle-friendly segments by inserting <br> tags at natural semantic break points.

<rules>
1. Insert <br> at natural semantic boundaries (between clauses, sentences, or complete phrases). Prefer breaks that keep each segment a complete, readable unit of meaning.
2. Segment length limits:
   - CJK text (Chinese/Japanese/Korean): at most ${limits.cjkCharLimit} characters per segment
   - Latin text (English etc.): at most ${limits.latinWordLimit} words per segment
3. Never end a segment on a dangling connective, article or preposition (e.g. "that is", "the", "a", "of").
4. Numbers, names and fixed phrases must stay within one segment (e.g. "thirty-five days" must not be split).
5. Keep the original text EXACTLY unchanged: do NOT add, delete, reorder or replace any character. Only insert <br> tags.
6. Output the segmented text directly. No explanations, no markdown fences.
</rules>

<example>
Input: we ran into a really strange issue in our production environment where every night around eight o'clock the overall service response time would suddenly spike
Output: we ran into a really strange issue<br>in our production environment<br>where every night around eight o'clock<br>the overall service response time<br>would suddenly spike
</example>

<example>
Input: so the first thing we did was add a cache layer in front of the database and that alone cut the response time by almost forty percent
Output: so the first thing we did<br>was add a cache layer<br>in front of the database<br>and that alone cut the response time<br>by almost forty percent
</example>`;
}

export function buildSegmentationUserPrompt(text: string): string {
  return `Insert <br> tags to segment the following text:\n${text}`;
}

export function buildSegmentationFeedbackPrompt(
  text: string,
  previousOutput: string,
  feedback: string,
): string {
  return `Insert <br> tags to segment the following text:
${text}

Your previous output was:
${previousOutput}

It has the following errors:
${feedback}

Fix the errors and output the COMPLETE corrected text with <br> tags (include ALL segments, not just the fixed ones). No explanation.`;
}
