/// <reference path="./test-globals.d.ts" />
/**
 * AI subtitle refinement pure logic unit tests (openspec: add-ai-subtitle-refine, no Electron / no network).
 *
 * Covers the subtitleRefine pure function layer:
 *  - protocol: window text assembly / `<br>` output parsing
 *  - types: width-based length limit derivation / language detection
 *  - validator: equivalence + diff localization + per-segment length limits + feedback copy
 *  - alignment: exact offset alignment (word level) / approximate proportional interpolation alignment (cue level)
 *  - windowing: 300–500 token windows / chapter-level pause early cuts
 *  - guards: over-wide re-splitting (gap splitting disabled) / short fragment merging / minimum display duration
 *
 * Run: npm run test:refine
 * Real LLM requests belong to segmentationRunner (main process orchestration layer) and are not covered by this script.
 */
import { diffArrays } from 'diff';
import {
  buildWindowText,
  buildCueWindowText,
  parseBrSegments,
} from '../main/helpers/subtitleRefine/protocol';
import {
  limitsFromCueOptions,
  normalizeForCompare,
  isMainlyCjk,
  RefineWord,
} from '../main/helpers/subtitleRefine/types';
import {
  anchorSegmentsToOriginal,
  describeDifferences,
  REPORT_MIN_SIMILARITY,
} from '../main/helpers/subtitleRefine/anchoring';
import {
  compareValidations,
  formatSimilarity,
  validateSegmentation,
} from '../main/helpers/subtitleRefine/validator';
import {
  alignSegmentsToWords,
  alignSegmentsToCues,
} from '../main/helpers/subtitleRefine/alignment';
import {
  splitWordsIntoWindows,
  splitCuesIntoWindows,
} from '../main/helpers/subtitleRefine/windowing';
import { applySegmentationGuards } from '../main/helpers/subtitleRefine/guards';
import {
  collectSuspectWords,
  filterSuspectWordsForBatch,
} from '../main/helpers/subtitleRefine/wordSources';
import type { TokenTriple } from '../main/helpers/subtitleSegmentation';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function ok(cond: boolean, name: string): void {
  eq(!!cond, true, name);
}

/** Build a CJK word stream: one character per token (matching Whisper CJK token form), gaps[i] = pause before token i in ms. */
function cjkWords(
  text: string,
  opts?: { perCharMs?: number; gaps?: Record<number, number> },
): RefineWord[] {
  const per = opts?.perCharMs ?? 220;
  const words: RefineWord[] = [];
  let t = 0;
  Array.from(text).forEach((ch, i) => {
    t += opts?.gaps?.[i] ?? 0;
    words.push({ text: ch, start: t, end: t + per });
    t += per;
  });
  return words;
}

/** Build an English word stream: leading space per word (matching Whisper token form). */
function enWords(
  sentence: string,
  opts?: { perWordMs?: number; gaps?: Record<number, number> },
): RefineWord[] {
  const per = opts?.perWordMs ?? 300;
  const words: RefineWord[] = [];
  let t = 0;
  sentence.split(' ').forEach((w, i) => {
    t += opts?.gaps?.[i] ?? 0;
    words.push({ text: (i === 0 ? '' : ' ') + w, start: t, end: t + per });
    t += per;
  });
  return words;
}

// ---------------- protocol ----------------

eq(
  buildWindowText(enWords('so the first thing')),
  'so the first thing',
  'protocol: English word splicing and folding leading spaces',
);
eq(buildWindowText(cjkWords('Hello everyone')), 'Hello everyone', 'protocol: CJK word splicing');
eq(
  buildCueWindowText([
    ['00:00:00,000', '00:00:01,000', 'hello world'],
    ['00:00:01,000', '00:00:02,000', 'again'],
  ]),
  'hello world again',
  'protocol: cue Text is connected by spaces',
);
eq(
  parseBrSegments('Hello everyone<br>Let\'s talk today'),
  ['Hello everyone', 'Let\'s talk today'],
  'protocol: Basics <br> cut',
);
eq(
  parseBrSegments('```\nHello everyone<br/>today\n```'),
  ['Hello everyone', 'today'],
  'protocol: Peeling off code fences + <br/> Variants',
);
eq(
  parseBrSegments('abc\ndef<BR>ghi'),
  ['abcdef', 'ghi'],
  'protocol: Line break delete (no breakpoint) + uppercase variant',
);
eq(parseBrSegments('<br>a<br><br>b<br>'), ['a', 'b'], 'protocol: Remove empty sections');

// ---------------- types / limits ----------------

eq(
  limitsFromCueOptions(undefined),
  {
    maxWidth: 40,
    cjkCharLimit: 18,
    latinWordLimit: 8,
    lengthCheckEnabled: true,
  },
  'limits: Default 40 → CJK18 / latin8',
);
eq(
  limitsFromCueOptions({ maxWidth: 20 }),
  {
    maxWidth: 20,
    cjkCharLimit: 8,
    latinWordLimit: 4,
    lengthCheckEnabled: true,
  },
  'limits: Narrow width clamped to lower limit',
);
const unlimitedLimits = limitsFromCueOptions({
  maxWidth: Number.POSITIVE_INFINITY,
});
eq(unlimitedLimits.lengthCheckEnabled, false, 'limits: Turn off verification without limiting length');
eq(unlimitedLimits.cjkCharLimit, 18, 'limits: There is no limit to the length, but the prompt word is still limited to the default length.');

ok(
  isMainlyCjk('\u6211\u4eec\u4f7f\u7528 Kubernetes \u505a\u6269\u7f29\u5bb9'),
  'lang: Chinese and English mixed judgment CJK',
);
ok(!isMainlyCjk('so the first thing we did'), 'lang: Pure English vs. Latin');
eq(normalizeForCompare(' a b\nc '), 'abc', 'norm: Go to all blank');

// ---------------- validator ----------------

const limits = limitsFromCueOptions(undefined);
const vOk = validateSegmentation(
  "Hello everyone, let's chat today",
  ['Hello everyone', "let's chat today"],
  limits,
);
eq(vOk.ok, true, 'validator: Legal output passes');
eq(vOk.feedback, '', 'validator: No feedback when passing');

const vModified = validateSegmentation(
  "Hello everyone, let's chat today",
  ['Hello everyone', "let's really chat today"],
  limits,
);
eq(vModified.contentOk, false, 'validator: Interpolation judgment content failed');
ok(vModified.feedback.includes('inserted'), 'validator: feedback positioning insert');

const vDeleted = validateSegmentation(
  'It uses the backpropagation algorithm',
  ['It uses backpropagation algorithm'],
  limits,
);
eq(vDeleted.contentOk, false, 'validator: word deletion judgment content failed');
ok(vDeleted.feedback.includes('deleted'), 'validator: Feedback positioning delete');

const longCjk = '\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u58f9';
const vLength = validateSegmentation(longCjk, [longCjk], limits);
eq(vLength.contentOk, true, 'validator: Very long but consistent in content');
eq(vLength.ok, false, 'validator: Failure to pass if the length is too long');
eq(vLength.lengthViolations[0].unit, 'chars', 'validator: CJK By word count');
ok(
  vLength.feedback.includes('Length violations'),
  'validator: Extra long feedback prompts are then divided into',
);
eq(
  validateSegmentation(longCjk, [longCjk], unlimitedLimits).ok,
  true,
  'validator: If the length is not limited, overlength will be allowed.',
);

const enSentence = 'so the first thing we did was add a cache layer';
const vEn = validateSegmentation(enSentence, [enSentence], limits);
eq(vEn.lengthViolations[0].unit, 'words', 'validator: Latin by word count');
eq(vEn.lengthViolations[0].count, 11, 'validator: Latin word count');

eq(
  validateSegmentation('abc', [], limits).ok,
  false,
  'validator: Empty result does not pass',
);

// ---------------- validator · compareValidations (#507: Keep the best one) ----------------

const halfLong = '\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341';
const longCjkFix = halfLong + halfLong;
const cmpOneLong = validateSegmentation(longCjkFix, [longCjkFix], limits); // Consistent content, 1 over-long segment
const cmpTwoLong = validateSegmentation(
  longCjkFix + longCjkFix,
  [longCjkFix, longCjkFix],
  limits,
); // Consistent content, 2 over-long segments (2 over each)
const cmpOneHuge = validateSegmentation(
  longCjkFix + longCjkFix,
  [longCjkFix + longCjkFix],
  limits,
); // Consistent content, 1 over-long segment (22 over)
const cmpValid = validateSegmentation(longCjkFix, [halfLong, halfLong], limits); // Full compliance
const cmpBroken = validateSegmentation(
  'Hello everyone, let\u2019s chat today',
  ['Hello everyone'],
  limits,
); // Truncated, unusable content
const cmpOvershoot4 = validateSegmentation(
  longCjkFix + '\u4e00\u4e8c',
  [longCjkFix + '\u4e00\u4e8c'],
  limits,
);
const cmpOvershoot3 = validateSegmentation(
  longCjkFix + '\u4e00\u4e8c',
  [longCjkFix + '\u4e00', '\u4e8c'],
  limits,
);

ok(
  compareValidations(cmpOneLong, vModified) > 0 &&
    compareValidations(vModified, cmpOneLong) < 0,
  'compare: Usable content (even if over-long) beats rewritten content',
);
ok(
  compareValidations(cmpValid, cmpOneLong) > 0,
  'compare: Full compliance is better than carrying over-long segments',
);
ok(
  compareValidations(cmpOneHuge, cmpTwoLong) > 0,
  'compare: Fewer over-long segments takes priority (even if a single segment has a larger overshoot)',
);
ok(
  compareValidations(cmpOvershoot3, cmpOvershoot4) > 0,
  'compare: When the number of super-long segments is the same, the one with the smaller excess amount will take precedence.',
);
eq(compareValidations(cmpOneLong, cmpOneLong), 0, 'compare: A tie with the same result');
ok(
  compareValidations(vModified, cmpBroken) > 0,
  'compare: If neither is available, the one with higher similarity will be given priority.',
);

// ---------------- anchoring · Deviations within tolerance are re-anchored to the original text at model breakpoints (#507) ----------------

const driftOriginal =
  'So, the first thing we did was add a cache layer. In front of the database, and that alone cut the response time by almost forty percent. Then we moved on to the next problem, which was the slow image resizing job that blocked every upload.';
// Model breakpoints (no punctuation, all lowercase): breaks at semantic boundaries.
const driftBreaks = [
  'so the first thing we did',
  'was add a cache layer',
  'in front of the database',
  'and that alone cut the response time',
  'by almost forty percent',
  'then we moved on to the next problem',
  'which was the slow image resizing job',
  'that blocked every upload',
];
// Expected: original punctuation and capitalization are preserved verbatim, and closing punctuation belongs to the segment it ends.
const driftExpected = [
  'So, the first thing we did',
  'was add a cache layer.',
  'In front of the database,',
  'and that alone cut the response time',
  'by almost forty percent.',
  'Then we moved on to the next problem,',
  'which was the slow image resizing job',
  'that blocked every upload.',
];

const anchoredPunct = anchorSegmentsToOriginal(driftOriginal, driftBreaks);
eq(
  anchoredPunct?.segments,
  driftExpected,
  'anchor: punctuation/case differences -- breakpoints map to original text, keeping punctuation in place',
);
eq(anchoredPunct?.similarity, 1, 'anchor: Similarity when the skeleton is consistent 1');
eq(anchoredPunct?.editedChars, 0, 'anchor: No characters are changed when the skeleton is consistent');

// A few letters changed (spelling "correction" / typos): still split from the original text, leaving the original text unaffected.
const typoBreaks = driftBreaks.map((segment) =>
  segment.replace('forty', 'fourty').replace('next', 'nxt'),
);
const anchoredTypo = anchorSegmentsToOriginal(driftOriginal, typoBreaks);
eq(anchoredTypo?.segments, driftExpected, 'anchor: A small amount of word changes will not affect the breakpoint location');
eq(anchoredTypo?.editedChars, 2, 'anchor: Count of changed characters (insert r, delete e)');
ok(
  (anchoredTypo?.similarity ?? 0) > 0.99 && (anchoredTypo?.similarity ?? 1) < 1,
  'anchor: The similarity with a small number of word changes is slightly lower than 1',
);

// Word deletions + substitutions (spoken cleanup, synonym replacement) remain within tolerance.
const editedBreaks = driftBreaks.map((segment) =>
  segment.replace('alone ', '').replace('job', 'task'),
);
eq(
  anchorSegmentsToOriginal(driftOriginal, editedBreaks)?.segments,
  driftExpected,
  'anchor: Word deletions and word substitutions are still within tolerance',
);

// Out of tolerance: most of the sentence deleted / completely unrelated / empty output -> no re-anchoring (falls back to rejection and feedback).
eq(
  anchorSegmentsToOriginal(driftOriginal, driftBreaks.slice(0, 3)),
  null,
  'anchor: Throw away most of the text and get rejected',
);
eq(
  anchorSegmentsToOriginal(driftOriginal, [
    'Sorry, I am unable to help with that request.',
  ]),
  null,
  'anchor: Completely irrelevant text is rejected',
);
eq(anchorSegmentsToOriginal(driftOriginal, []), null, 'anchor: Empty output is rejected');
eq(anchorSegmentsToOriginal('', ['abc']), null, 'anchor: Empty original text rejected');
// Tolerance scales with text size: a single change in short text exceeds the limit, matching the existing "single-word difference is rejected" assertion.
eq(
  anchorSegmentsToOriginal('Hello everyone, let\u2019s chat today', [
    'Hello everyone',
    "Let's talk today",
  ]),
  null,
  'anchor: One change in the short text will not be released',
);

// Punctuation attachment: closing punctuation attaches left; opening brackets / quotes / currency symbols attach right.
const quoteOriginal =
  'He said, "Hello there." Then (quietly) left. It costs $5.';
eq(
  anchorSegmentsToOriginal(quoteOriginal, [
    'he said',
    'hello there',
    'then quietly',
    'left',
    'it costs',
    '5',
  ])?.segments,
  ['He said,', '"Hello there."', 'Then (quietly)', 'left.', 'It costs', '$5.'],
  'anchor: Closing punctuation attaches left, opening quote/bracket/currency attaches right',
);

// Segments containing only punctuation do not generate breakpoints.
eq(
  anchorSegmentsToOriginal('Hello... world again', [
    'hello',
    '...',
    'world again',
  ])?.segments,
  ['Hello...', 'world again'],
  'anchor: A pure punctuation segment is merged into the previous segment without generating empty segments',
);

// Fullwidth/halfwidth, precomposed and decomposed forms of diacritical marks and syllables are treated as the same character.
eq(
  anchorSegmentsToOriginal('\uFF28\uFF45\uFF4C\uFF4C\uFF4F Wörld again', ['hello', 'wörld again'])
    ?.segments,
  ['\uFF28\uFF45\uFF4C\uFF4C\uFF4F', 'Wörld again'],
  'anchor: Full-width letters and pre-combined/Decomposed diacritical equivalents',
);

// Auxiliary astral characters (surrogate pairs) are not split in the middle.
eq(
  anchorSegmentsToOriginal('𐀀𐀁\uFF0C𐀂𐀃', ['𐀀𐀁', '𐀂𐀃'])?.segments,
  ['𐀀𐀁\uFF0C', '𐀂𐀃'],
  'anchor: Surrogate pairs are not split',
);

// Validator integration: strictly equivalent paths remain unchanged; deviations within tolerance are accepted and aligned segments use the original slices.
const exactSegments = ['so the first thing we did', 'was add a cache layer'];
const vExact = validateSegmentation(
  'so the first thing we did was add a cache layer',
  exactSegments,
  limits,
);
eq(vExact.ok, true, 'validator: Strict equivalence passes as usual');
eq(vExact.tolerated, false, 'validator: Strictly equal paths do not mark tolerances');
eq(vExact.alignSegments, exactSegments, 'validator: Strictly equivalent paths follow model segments');

const vDrift = validateSegmentation(driftOriginal, driftBreaks, limits);
eq(vDrift.ok, true, 'validator: punctuation/Case deviation allowed');
eq(vDrift.contentOk, true, 'validator: Deviation within tolerance contentOk');
eq(vDrift.tolerated, true, 'validator: Mark as tolerance release');
eq(vDrift.alignSegments, driftExpected, 'validator: Align with original text slices');
eq(vDrift.similarity, 1, 'validator: The skeleton consistent similarity is 1');
eq(vDrift.feedback, '', 'validator: No feedback when releasing');

// Overlength check against aligned segments: deviations within tolerance must also be constrained by length limits.
const vDriftLong = validateSegmentation(
  driftOriginal,
  [
    driftBreaks[0],
    driftBreaks[1],
    driftBreaks[2],
    driftBreaks.slice(3).join(' '),
  ],
  limits,
);
eq(vDriftLong.contentOk, true, 'validator: Deviation is released but the length limit is still checked');
eq(vDriftLong.ok, false, 'validator: Extra long segments make it impossible to ok');
eq(vDriftLong.lengthViolations.length, 1, 'validator: Only the merged ultra-long segments are in violation');
ok(
  vDriftLong.feedback.includes('Length violations') &&
    !vDriftLong.feedback.includes('Content was modified'),
  'validator: Feedback only mentions length, without mentioning content modification',
);

// Content that has been truly rewritten will still be rejected with location feedback (existing behavior).
const vRewritten = validateSegmentation(
  driftOriginal,
  driftBreaks.slice(0, 3),
  limits,
);
eq(vRewritten.contentOk, false, 'validator: Throw away most of the text and still judge the content as failed');
ok(
  vRewritten.feedback.includes('Content was modified'),
  'validator: Still give positioning feedback when rejected',
);

// Strict equivalence is better than tolerance acceptance under the same conditions.
const cmpExact = validateSegmentation(longCjk, [longCjk], limits);
const cmpTolerated = { ...cmpExact, tolerated: true };
ok(
  compareValidations(cmpExact, cmpTolerated) > 0 &&
    compareValidations(cmpTolerated, cmpExact) < 0,
  'compare: If the rest are the same, strict equality takes precedence over tolerance release.',
);

// ---------------- validator · When rejected, truthfully report similarity and locate each edit (#507 follow-up) ----------------
//
// The failure path originally used only "common prefix/suffix" to estimate similarity: one change near the start and end counted everything in between as different,
// turning a 94.5% matching answer into 4.1% in the log, and retry feedback only mentioned the first point. Pinned below with the same text
// for the new behavior: approx. 200-word window where the model replaced ten words with synonyms and copied the rest verbatim.

const lectureOriginal =
  'So today I want to talk about how we think about memory in modern computers. ' +
  'When a program starts, the operating system gives it a block of virtual memory, and that block is split into small pages. ' +
  'Each page can live in physical memory or it can be pushed out to disk when the machine runs low. ' +
  'Now, the interesting part is that the program never sees any of that. ' +
  'It just reads and writes addresses as if it owned the whole machine. ' +
  'The hardware translates every address on the fly, using a small cache called the translation lookaside buffer. ' +
  'If the translation is already cached, the access is fast. ' +
  'If it is not, the processor has to walk the page table, which can take hundreds of cycles. ' +
  'This is why locality matters so much. ' +
  'Programs that touch memory in a predictable order get far better performance than programs that jump around. ' +
  'I have seen simple loops run ten times faster just by changing the order of two nested indices. ' +
  'So before you reach for a clever algorithm, check how your data is laid out in memory, because that is usually where the real cost hides.';
const lectureEdits: Array<[string, string]> = [
  ['talk', 'speak'],
  ['block', 'chunk'],
  ['pushed out', 'moved out'],
  ['interesting', 'important'],
  ['translates', 'converts'],
  ['hundreds', 'dozens'],
  ['predictable', 'regular'],
  ['ten times faster', 'much faster'],
  ['clever', 'fancy'],
  ['usually', 'often'],
];
/** Model answer: rewrite the original text with the given edits, breaking every 12 words. */
function lectureCopy(edits: Array<[string, string]>): string[] {
  let text = lectureOriginal;
  for (const [from, to] of edits) text = text.replace(from, to);
  const words = text.split(/\s+/);
  const segments: string[] = [];
  for (let i = 0; i < words.length; i += 12) {
    segments.push(words.slice(i, i + 12).join(' '));
  }
  return segments;
}

const vScattered = validateSegmentation(
  lectureOriginal,
  lectureCopy(lectureEdits),
  unlimitedLimits,
);
eq(
  vScattered.contentOk,
  false,
  'diagnostics: Ten scattered word changes (94.5%) is below 0.96, so still flagged as rewritten',
);
eq(
  vScattered.similarityExact,
  true,
  'diagnostics: The difference is within the diagnostic budget, so similarity is an exact value',
);
ok(
  Math.abs(vScattered.similarity - 0.945) < 0.005,
  `diagnostics: Similarity truthfully reflects 94.5%, rather than the low value estimated from prefix/suffix spans (actual ${vScattered.similarity})`,
);
eq(
  formatSimilarity(vScattered),
  '94.5%',
  'diagnostics: The similarity in the log is written as 94.5%',
);

const scatteredLines = vScattered.feedback.split('\n');
ok(
  scatteredLines[0].startsWith(
    'Content was modified (94.5% of the letters match, 96% required; 10 differences)',
  ),
  `diagnostics: The first line of feedback gives the true similarity, threshold, and number of differences (actual ${scatteredLines[0].slice(0, 100)})`,
);
ok(
  scatteredLines[0].includes('[talk]') &&
    scatteredLines[0].includes('"[speak]"'),
  'diagnostics: The first line includes the first difference (only the first line of the fallback log is taken)',
);
for (const [from, to] of [
  ['block', 'chunk'],
  ['pushed', 'moved'],
  ['interesting', 'important'],
  ['translates', 'converts'],
]) {
  ok(
    vScattered.feedback.includes(`[${from}]`) &&
      vScattered.feedback.includes(`"[${to}]"`),
    `diagnostics: Feedback is listed point by point ${from} → ${to}`,
  );
}
ok(
  vScattered.feedback.includes('and 5 more'),
  'diagnostics: exceed 5 Please note several more places at each time',
);
ok(
  !vScattered.feedback.includes('[hundreds]'),
  'diagnostics: Show only the first 5 differences without stuffing a full page of diffs into the model',
);
ok(
  vScattered.feedback.includes('Keep the original text EXACTLY unchanged'),
  'diagnostics: Still ends with the "verbatim" requirement',
);

// Similarity caliber is consistent with acceptance check: deviations within tolerance remain exact, and minor rewrites also yield exact values.
eq(formatSimilarity(vDrift), '100.0%', 'diagnostics: The similarity format of tolerance release remains unchanged');

// Entire section rewritten (middle 40%, head and tail intact): true similarity is only about 60%, exceeding the diagnostics budget.
const middleRewritten = (() => {
  const words = lectureOriginal.split(' ');
  const from = Math.floor(words.length * 0.3);
  const to = Math.floor(words.length * 0.7);
  return [
    words
      .map((word, i) => (i >= from && i < to ? 'x'.repeat(word.length) : word))
      .join(' '),
  ];
})();
const vMiddle = validateSegmentation(
  lectureOriginal,
  middleRewritten,
  unlimitedLimits,
);
eq(vMiddle.contentOk, false, 'diagnostics: The middle part was rewritten and was judged to be rewritten.');
eq(
  vMiddle.similarityExact,
  false,
  'diagnostics: Similarity is not an exact value when diagnostic budget is exceeded',
);
eq(
  formatSimilarity(vMiddle),
  '<75%',
  'diagnostics: Write "<75%" when over budget instead of making up a percentage',
);
ok(
  vMiddle.similarity <= REPORT_MIN_SIMILARITY,
  'diagnostics: Inexact similarity does not exceed the lower budget limit, so it does not outweigh exact values when sorting',
);
ok(
  vMiddle.feedback.split('\n')[0].includes('below 75%'),
  'diagnostics: been substantially rewritten when the first line of description is below 75%',
);
ok(
  vMiddle.feedback.split('\n')[0].includes(' was changed to "[x'),
  'diagnostics: When substantially rewritten, the whole region is shown verbatim so it can be read directly',
);
ok(
  vMiddle.feedback.includes('Keep the original text EXACTLY unchanged'),
  'diagnostics: When substantially rewritten, still ends with the "verbatim" requirement',
);

// Ranking using true similarity: ten scattered word changes (94.5%) are closer to the original text than "rewriting the entire middle section" (approx. 60%).
ok(
  compareValidations(vScattered, vMiddle) > 0 &&
    compareValidations(vMiddle, vScattered) < 0,
  'compare: the answer with ten scattered corrections is better than the answer with a whole segment rewritten in the middle',
);

// describeDifferences: pure function layer.
const reportSwap = describeDifferences(
  'the quick brown fox jumps over the lazy dog today',
  ['the quick brown fox leaps over the lazy dog today'],
);
eq(reportSwap?.hunks.length, 1, 'diff: There is only one difference if you change the word');
eq(reportSwap?.hunks[0].original, 'jumps', 'diff: The original text is expanded to the whole word');
eq(reportSwap?.hunks[0].produced, 'leaps', 'diff: Model side expansion to whole words');
ok(
  !!reportSwap?.hunks[0].before.endsWith('fox ') &&
    !!reportSwap?.hunks[0].after.startsWith(' over'),
  'diff: difference with context',
);

const reportInsert = describeDifferences('we measured the latency twice', [
  'we measured the p99 latency twice',
]);
eq(reportInsert?.hunks.length, 1, 'diff: There is only one difference with one more word.');
eq(reportInsert?.hunks[0].original, '', 'diff: When inserting between words, the original text side is empty');
eq(reportInsert?.hunks[0].produced, 'p99', 'diff: When inserting between words, the inserted word is given.');
ok(
  !!reportInsert?.hunks[0].before.trimEnd().endsWith('the') &&
    !!reportInsert?.hunks[0].after.trimStart().startsWith('latency'),
  'diff: The insertion point falls between words instead of sticking to the previous word',
);

const reportDelete = describeDifferences('we measured the very latency twice', [
  'we measured the latency twice',
]);
eq(reportDelete?.hunks.length, 1, 'diff: One less word, only one difference');
eq(reportDelete?.hunks[0].original, 'very', 'diff: When deleting between words, the deleted word is given.');
eq(reportDelete?.hunks[0].produced, '', 'diff: When deleting between words, the model side is empty.');

const reportCjk = describeDifferences(
  '\u6211\u4eec\u5728\u751f\u4ea7\u73af\u5883\u9047\u5230\u4e86\u4e00\u4e2a\u5947\u602a\u7684\u95ee\u9898',
  ['\u6211\u4eec\u5728\u751f\u4ea7\u73af\u5883\u9047\u5230\u4e86\u4e00\u4e2a\u5947\u7279\u7684\u95ee\u9898'],
);
eq(reportCjk?.hunks.length, 1, 'diff: CJK Changing one word only makes one difference');
eq(reportCjk?.hunks[0].original, '\u602a', 'diff: CJK does not expand to whole words, only records changed characters');
eq(reportCjk?.hunks[0].produced, '\u7279', 'diff: CJK On the model side, only the changed characters are shown.');
ok(
  !!reportCjk?.hunks[0].before.endsWith('\u5947') &&
    !!reportCjk?.hunks[0].after.startsWith('\u7684'),
  'diff: CJK difference with context',
);

const reportLecture = describeDifferences(
  lectureOriginal,
  lectureCopy(lectureEdits),
);
eq(
  reportLecture?.hunks.map((hunk) => hunk.original),
  [
    'talk',
    'block',
    'pushed',
    'interesting',
    'translates',
    'hundreds',
    'predictable',
    'ten times',
    'clever',
    'usually',
  ],
  'diff: The ten changes are given one by one in the order of the original text, with intra-word fragments merged',
);
eq(
  reportLecture?.hunks.map((hunk) => hunk.produced),
  [
    'speak',
    'chunk',
    'moved',
    'important',
    'converts',
    'dozens',
    'regular',
    'much',
    'fancy',
    'often',
  ],
  'diff: One-to-one correspondence between the model side and the original text side',
);

// Same caliber as acceptance check: for deviations within tolerance, diagnostics give the same similarity and only list words that actually changed.
const reportTypo = describeDifferences(driftOriginal, typoBreaks);
eq(
  reportTypo?.similarity,
  anchoredTypo?.similarity,
  'diff: Similarity within tolerance is consistent with reanchoring',
);
eq(
  reportTypo?.hunks.map((hunk) => [hunk.original, hunk.produced]),
  [
    ['forty', 'fourty'],
    ['next', 'nxt'],
  ],
  'diff: Individual letters have been changed and only those two words are listed.',
);
eq(
  describeDifferences(driftOriginal, driftBreaks),
  { similarity: 1, exact: true, hunks: [] },
  'diff: There is no difference to be listed except for punctuation and capitalization.',
);

// Over budget (entire paragraph rewritten): no point-by-point comparison, only report the whole region between the common prefix and suffix,
// with similarity as the lower bound and exact = false.
const reportGarbage = describeDifferences(lectureOriginal, [
  'Sorry, I am unable to help with that request.',
]);
eq(reportGarbage?.exact, false, 'diff: Completely unrelated texts are not compared point by point.');
ok(
  (reportGarbage?.similarity ?? 1) < REPORT_MIN_SIMILARITY,
  'diff: Similarity is only the lower bound of the budget when the budget is exceeded.',
);
eq(reportGarbage?.hunks.length, 1, 'diff: Only one hunk when over budget (whole region)');
ok(
  !!reportGarbage?.hunks[0].original.startsWith('today I want to talk'),
  'diff: The whole region is given in the original wording (with spaces), rather than stripped alphanumeric strings',
);
eq(
  reportGarbage?.hunks[0].produced,
  'Sorry, I am unable to help with that request',
  'diff: The model side is also a whole block of text with original wording (ending punctuation is outside the region)',
);

const reportMiddle = describeDifferences(lectureOriginal, middleRewritten);
eq(reportMiddle?.exact, false, 'diff: The middle section was rewritten over budget');
eq(reportMiddle?.hunks.length, 1, 'diff: The middle section has been rewritten and only one block is reported.');
ok(
  !!reportMiddle?.hunks[0].produced.startsWith('x') &&
    !!reportMiddle?.hunks[0].original.includes(' '),
  'diff: The entire region starts from the first word that is rewritten',
);
// The lower bound is never higher than the true similarity (the longest common subsequence is no shorter than the common prefix/suffix).
ok(
  (reportMiddle?.similarity ?? 1) <= 0.6 + 1e-9 &&
    (reportMiddle?.similarity ?? 0) > 0.5,
  `diff: when middle 40% is rewritten, the lower bound is roughly the prefix+suffix ratio (actual ${reportMiddle?.similarity})`,
);

eq(describeDifferences('', ['abc']), null, 'diff: Return empty text null');
eq(describeDifferences('abc', []), null, 'diff: Empty output returns null');
eq(
  describeDifferences('abc', ['...', '!!']),
  null,
  'diff: Output no alphanumeric returns null',
);

// Give feedback even when there is no comparable content (the model only returned punctuation).
const vNoLetters = validateSegmentation('abc def', ['...', '!!'], limits);
eq(vNoLetters.contentOk, false, 'validator: If the output does not contain alphanumeric characters, it will fail.');
eq(vNoLetters.similarity, 0, 'validator: There is no comparable content. The similarity is 0');
eq(vNoLetters.similarityExact, true, 'validator: When there is no comparable content 0 is the exact value');
ok(
  vNoLetters.feedback.includes('Content was modified') &&
    vNoLetters.feedback.includes('Keep the original text EXACTLY unchanged'),
  'validator: Give feedback even when there is no comparable content',
);

// Large windows with heavy diffs must also have a cap: diagnostics complete in milliseconds without blocking the main process.
{
  const bigOriginal = Array.from(
    { length: 600 },
    (_, i) => `word${i % 97}x${(i * 7) % 13}`,
  ).join(' ');
  const bigWrecked = bigOriginal
    .split(' ')
    .map((word, i) => (i % 3 === 0 ? 'zzzzzzzz' : word))
    .join(' ');
  const startedAt = Date.now();
  const bigReport = describeDifferences(bigOriginal, [bigWrecked]);
  const elapsed = Date.now() - startedAt;
  eq(bigReport?.exact, false, 'diff: A third of the words were replaced over budget');
  ok(elapsed < 2000, `diff: Diagnostics have an upper time bound when a large window is heavily rewritten (${elapsed}ms)`);
}

// Fixed-seed property-based test: catch Unicode / punctuation boundary misalignments that handwritten examples miss.
{
  let seed = 20260928;
  const rnd = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const int = (lo: number, hi: number): number =>
    lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(items: T[]): T => items[Math.floor(rnd() * items.length)];

  const LATIN = [
    ...'the first thing we did was add a cache layer in front of database and that alone cut response time by almost forty percent'.split(
      ' ',
    ),
    'café',
    'naïve',
    "don't",
    'U.S.',
    '50%',
    '$5',
    '(note)',
    '"quoted"',
    'ﬁne',
    '\uFF28\uFF45\uFF4C\uFF4C\uFF4F',
  ];
  const CJK = Array.from(
    'We encountered a particularly strange problem in our production environment, which is that the service\'s response time would suddenly increase around 8 PM every day.',
  );
  const ASTRAL = ['𐀀', '𐀁', '😀'];
  const PUNCT = ['', '', '', ',', '.', '!', '?', ';', '…', '\u3002', '\uFF0C'];

  const skeleton = (text: string): string =>
    Array.from(text.normalize('NFKD').toLowerCase())
      .filter((ch) => /[\p{L}\p{N}\p{M}]/u.test(ch))
      .join('');
  const squash = (text: string): string => text.replace(/\s+/g, '');
  const hasLoneSurrogate = (text: string): boolean => {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        i++;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  /** Independent true skeleton similarity: complete diff without head/tail trimming or budget limit. */
  const trueSimilarity = (a: string, b: string): number => {
    const x = Array.from(skeleton(a));
    const y = Array.from(skeleton(b));
    let edits = 0;
    for (const change of diffArrays(x, y)) {
      if (change.added || change.removed) edits += change.count ?? 0;
    }
    return 1 - edits / (x.length + y.length);
  };

  const problems: string[] = [];
  const stats = {
    wild: 0,
    wildAccepted: 0,
    faithful: 0,
    faithfulRejected: 0,
    exactReports: 0,
    coarseReports: 0,
    oracleChecks: 0,
  };

  for (let iteration = 0; iteration < 4000; iteration++) {
    const kind = pick(['latin', 'cjk', 'mixed']);
    const words: string[] = [];
    for (let i = int(20, 100); i > 0; i--) {
      if (kind === 'cjk' || (kind === 'mixed' && rnd() < 0.5)) {
        let word = '';
        for (let k = int(1, 4); k > 0; k--) {
          word += rnd() < 0.05 ? pick(ASTRAL) : pick(CJK);
        }
        words.push(word + pick(PUNCT));
      } else {
        words.push(pick(LATIN) + pick(PUNCT));
      }
    }
    const joiner = kind === 'cjk' ? '' : ' ';
    const original = words.join(joiner);

    const cuts = new Set<number>();
    for (let b = int(0, 10); b > 0; b--) cuts.add(int(1, words.length - 1));
    const bounds = [...cuts].sort((x, y) => x - y).concat(words.length);

    const mode = pick([
      'exact',
      'nopunct',
      'nopunct',
      'edits',
      'wild',
      'rewrite',
    ]);
    const produced: string[] = [];
    let from = 0;
    for (const cut of bounds) {
      let segment = words.slice(from, cut).join(joiner);
      from = cut;
      if (mode !== 'exact') {
        segment = segment.replace(/[\p{P}\p{S}]/gu, '').toLowerCase();
      }
      if (mode === 'edits' && segment.length > 4 && rnd() < 0.3) {
        const chars = Array.from(segment);
        const at = int(1, chars.length - 2);
        if (/\p{L}/u.test(chars[at])) chars[at] = chars[at] + chars[at];
        segment = chars.join('');
      }
      if (mode === 'wild') {
        segment = Array.from(segment)
          .filter(() => rnd() > 0.15)
          .join('');
      }
      if (mode === 'rewrite' && rnd() < 0.5) {
        // Reverse order (by code point): same letters but completely scrambled order, equivalent to rewriting the whole segment.
        segment = Array.from(segment).reverse().join('');
      }
      if (segment.trim()) produced.push(segment);
    }

    let anchored: ReturnType<typeof anchorSegmentsToOriginal>;
    try {
      anchored = anchorSegmentsToOriginal(original, produced);
    } catch (error) {
      problems.push(`threw on ${JSON.stringify({ original, produced })}`);
      continue;
    }

    // Diagnostics (describeDifferences): never throws; similarity agrees with independent full diff (when over budget,
    // no higher than its lower bound); surrogate pairs are not split in hunks, and no empty hunk with both sides empty.
    let report: ReturnType<typeof describeDifferences>;
    try {
      report = describeDifferences(original, produced);
    } catch (error) {
      problems.push(
        `describeDifferences threw on ${JSON.stringify({ original, produced })}`,
      );
      continue;
    }
    if (report) {
      if (report.exact) stats.exactReports++;
      else stats.coarseReports++;
      const oracle =
        iteration % 4 === 0
          ? trueSimilarity(original, produced.join(' '))
          : null;
      if (oracle !== null) stats.oracleChecks++;
      const fragments = report.hunks.flatMap((hunk) => [
        hunk.before,
        hunk.original,
        hunk.produced,
        hunk.after,
      ]);
      const where = JSON.stringify({ original, produced, report });
      if (fragments.some(hasLoneSurrogate)) {
        problems.push(`lone surrogate in a hunk: ${where}`);
      } else if (
        report.hunks.some((hunk) => !hunk.original && !hunk.produced)
      ) {
        problems.push(`empty hunk: ${where}`);
      } else if (report.exact && report.similarity < REPORT_MIN_SIMILARITY) {
        problems.push(`exact report below the budget floor: ${where}`);
      } else if (
        !report.exact &&
        (report.similarity >= REPORT_MIN_SIMILARITY ||
          report.hunks.length !== 1)
      ) {
        problems.push(
          `coarse report is not one region under the floor: ${where}`,
        );
      } else if (
        report.exact &&
        report.similarity < 1 &&
        !report.hunks.length
      ) {
        problems.push(`similarity below 1 without a difference: ${where}`);
      } else if (
        report.exact &&
        report.hunks.some(
          (hunk) => skeleton(hunk.original) === skeleton(hunk.produced),
        )
      ) {
        problems.push(`a hunk without a difference: ${where}`);
      } else if (
        anchored &&
        (!report.exact || report.similarity !== anchored.similarity)
      ) {
        problems.push(`report disagrees with the anchor: ${where}`);
      } else if (
        oracle !== null &&
        report.exact &&
        Math.abs(report.similarity - oracle) > 1e-9
      ) {
        problems.push(
          `similarity ${report.similarity} != full diff ${oracle}: ${where}`,
        );
      } else if (
        oracle !== null &&
        !report.exact &&
        !(report.similarity <= oracle + 1e-9 && oracle < REPORT_MIN_SIMILARITY)
      ) {
        problems.push(`lower bound above the full diff ${oracle}: ${where}`);
      }
    }

    if (mode === 'wild') {
      stats.wild++;
      if (anchored) stats.wildAccepted++;
    }
    if (mode === 'exact' || mode === 'nopunct') {
      stats.faithful++;
      if (!anchored) {
        stats.faithfulRejected++;
        problems.push(`rejected a faithful copy ${JSON.stringify(produced)}`);
        continue;
      }
    }
    if (!anchored) continue;

    // Never drop words, duplicate words, produce empty segments, or split surrogate pairs.
    if (squash(anchored.segments.join('')) !== squash(original)) {
      problems.push(`text lost/duplicated: ${JSON.stringify(anchored)}`);
    } else if (
      anchored.segments.some((s) => !s.trim() || hasLoneSurrogate(s))
    ) {
      problems.push(`bad segment: ${JSON.stringify(anchored.segments)}`);
    } else if (
      (mode === 'exact' || mode === 'nopunct') &&
      JSON.stringify(anchored.segments.map(skeleton)) !==
        JSON.stringify(produced.map(skeleton).filter(Boolean))
    ) {
      // When only punctuation/casing changes, breakpoints must land at the exact positions given by the model.
      problems.push(`breaks moved: ${JSON.stringify({ produced, anchored })}`);
    }
  }

  eq(problems.slice(0, 3), [], 'anchor Random nature: No missing words/Dislocation/Abnormal');
  ok(
    stats.exactReports > 1000 && stats.coarseReports > 100,
    `diff Random nature: sufficient samples of exact / over-budget reports (${stats.exactReports} / ${stats.coarseReports})`,
  );
  ok(
    stats.oracleChecks > 500,
    'diff Random nature: complete with independence diff The sample size for verification is sufficient',
  );
  eq(stats.faithfulRejected, 0, 'anchor Random nature: Just lose punctuation/Case is never rejected');
  ok(stats.faithful > 1000, 'anchor Random nature: Faithful sample size is sufficient');
  ok(
    stats.wildAccepted / stats.wild < 0.02,
    'anchor Random nature: Lost randomly 15% Basically all characters are rejected',
  );
}

// ---------------- alignment · exact (word level) ----------------

// Example: hesitant pause splitting numbers (550ms between "three" and "five days" where rules would split; semantic unit should span across).
const case3Text =
  '\u6574\u4e2a\u8fc1\u79fb\u8fc7\u7a0b\u4e00\u5171\u82b1\u4e86\u4e09\u5341\u4e94\u5929\u6bd4\u6211\u4eec\u539f\u672c\u9884\u671f\u7684\u8981\u5feb\u5f97\u591a';
const case3Words = cjkWords(case3Text, { gaps: { 11: 550, 14: 400 } });
const case3Aligned = alignSegmentsToWords(case3Words, [
  '\u6574\u4e2a\u8fc1\u79fb\u8fc7\u7a0b',
  '\u4e00\u5171\u82b1\u4e86\u4e09\u5341\u4e94\u5929',
  '\u6bd4\u6211\u4eec\u539f\u672c\u9884\u671f\u7684\u8981\u5feb\u5f97\u591a',
]);
ok(case3Aligned !== null, 'align-word: Alignment successful');
eq(case3Aligned!.length, 3, 'align-word: Sanjo');
eq(case3Aligned![1].cue[2], '\u4e00\u5171\u82b1\u4e86\u4e09\u5341\u4e94\u5929', 'align-word: semantic unit across pauses');
eq(case3Aligned![1].cue[0], '00:00:01,320', 'align-word: The starting point is the real time of the first word');
eq(case3Aligned![1].cue[1], '00:00:03,630', 'align-word: The last point is the real time of the last word');
eq(case3Aligned![1].words!.length, 8, 'align-word: carry word slice');

// Breakpoint inserted inside a word: snap to the end of the word, deducting the remainder from the next segment.
const snapAligned = alignSegmentsToWords(enWords('hello world'), [
  'hel',
  'lo world',
]);
ok(snapAligned !== null, 'align-word: Intra-word breakpoints can be aligned');
eq(
  snapAligned!.map((a) => a.cue[2]),
  ['hello', 'world'],
  'align-word: Intra-word breakpoints adsorb word boundaries',
);

eq(
  alignSegmentsToWords(cjkWords('Hello everyone'), ['everyone', 'OK']),
  null,
  'align-word: Inconsistent characters return null (defensive)',
);

// ---------------- alignment · approximate (cue level) ----------------

const approxCues: TokenTriple[] = [
  ['00:00:00,000', '00:00:04,000', '\u5927\u5bb6\u597d\u4eca\u5929\u6211\u4eec\u804a\u804a'],
  ['00:00:04,000', '00:00:08,000', '\u5982\u4f55\u7528\u4e09\u5341\u5929\u5b66\u4f1a\u8fd9\u95e8\u8bed\u8a00'],
];
const approxAligned = alignSegmentsToCues(approxCues, [
  '\u5927\u5bb6\u597d',
  '\u4eca\u5929\u6211\u4eec\u804a\u804a\u5982\u4f55\u7528\u4e09\u5341\u5929',
  '\u5b66\u4f1a\u8fd9\u95e8\u8bed\u8a00',
]);
ok(approxAligned !== null, 'align-cue: Alignment successful');
eq(approxAligned!.length, 3, 'align-cue: Sanjo');
eq(approxAligned![0][0], '00:00:00,000', 'align-cue: The first starting point is inherited cue border');
eq(approxAligned![1][0], '00:00:01,333', 'align-cue: Proportional interpolation of points within bars');
eq(approxAligned![1][1], '00:00:06,000', 'align-cue: Interpolation across strip end points');
eq(approxAligned![2][1], '00:00:08,000', 'align-cue: The last point of the last bar is inherited cue border');

eq(
  alignSegmentsToCues(approxCues, ['The content does not match']),
  null,
  'align-cue: Inconsistent characters returned null',
);

// ---------------- windowing ----------------

const uniform = cjkWords('\u5b57'.repeat(1200));
const uniformWindows = splitWordsIntoWindows(uniform);
eq(
  uniformWindows.map((w) => w.length),
  [300, 300, 300, 300],
  'window: Uniform speech flow is cut at the start of the target region (within 300–500)',
);
eq(
  uniformWindows.reduce((sum, w) => sum + w.length, 0),
  1200,
  'window: No words lost',
);

const gapped = cjkWords('\u5b57'.repeat(700), { gaps: { 100: 5000 } });
const gappedWindows = splitWordsIntoWindows(gapped);
eq(gappedWindows[0].length, 100, 'window: Chapter-level pause and early cut');

eq(
  splitWordsIntoWindows(cjkWords('\u77ed\u53e5')).map((w) => w.length),
  [2],
  'window: If it is shorter than the upper limit, the window will not be divided.',
);

const manyCues: TokenTriple[] = [];
for (let i = 0; i < 60; i += 1) {
  manyCues.push([
    `00:00:${String(i).padStart(2, '0')},000`,
    `00:00:${String(i).padStart(2, '0')},900`,
    'One, two, three, four, five, six, seven, eight, ninety',
  ]);
}
const cueRanges = splitCuesIntoWindows(manyCues);
ok(cueRanges.length > 1, 'window-cue: Long list divided into multiple windows');
eq(cueRanges[0][0], 0, 'window-cue: front window from 0 from');
eq(cueRanges[cueRanges.length - 1][1], 60, 'window-cue: Last window covers to the end');

// ---------------- guards ----------------

// Extra-wide cue (30 chars = width 60 > 40) with word-level timestamps -> re-split using real word times, without splitting on inter-word pauses.
const wideText =
  '\u8fd9\u662f\u4e00\u6761\u975e\u5e38\u957f\u7684\u5b57\u5e55\u5185\u5bb9\u5305\u542b\u4e86\u5f88\u591a\u9700\u8981\u88ab\u62a4\u680f\u91cd\u65b0\u5207\u5206\u7684\u6587\u5b57';
const wideWords = cjkWords(wideText, { gaps: { 10: 700 } });
const guarded = applySegmentationGuards(
  [
    {
      cue: ['00:00:00,000', '00:00:09,000', wideText],
      words: wideWords,
    },
  ],
  { cueOptions: { maxWidth: 40 } },
);
ok(guarded.length >= 2, 'guards: Ultrawide is recut');
ok(
  guarded.every((c) => Array.from(c[2]).length * 2 <= 40),
  'guards: Each strip should not be too wide after re-cutting',
);
eq(guarded.map((c) => c[2]).join(''), wideText, 'guards: Re-cut without losing words');

// A 700ms pause between words must not cause semantic units to be re-split on gaps (gap splitting is disabled) --
// verify with a cue that is within width and has a large internal pause.
const pauseText = 'It took a total of thirty-five days';
const pauseWords = cjkWords(pauseText, { gaps: { 5: 700 } });
const pauseGuarded = applySegmentationGuards(
  [
    {
      cue: ['00:00:00,000', '00:00:02,460', pauseText],
      words: pauseWords,
    },
  ],
  { cueOptions: { maxWidth: 40 } },
);
eq(pauseGuarded.length, 1, 'guards: Compliance cue not be gap Chopped twice');
eq(pauseGuarded[0][2], pauseText, 'guards: Compliance cue Text as is');

const preservedPause = applySegmentationGuards(
  [{ cue: ['00:00:00,000', '00:00:02,460', pauseText], words: pauseWords }],
  {
    cueOptions: { maxWidth: 40, maxGapSeconds: 0.25 },
    preserveSpeechPauses: true,
  },
);
ok(
  preservedPause.length > 1,
  'guards: explicit pause preservation also splits otherwise compliant AI cues',
);
eq(
  preservedPause.map((cue) => cue[2]).join(''),
  pauseText,
  'guards: pause split preserves text',
);
const toMs = (t: string) => {
  const [h, m, s] = t.replace(',', '.').split(':').map(Number);
  return Math.round((h * 3600 + m * 60 + s) * 1000);
};
ok(
  preservedPause.some(
    (cue, i) => i > 0 && toMs(cue[0]) - toMs(preservedPause[i - 1][1]) >= 700,
  ),
  'guards: no merge or display extension consumes pause',
);
const pauseRanges = splitCuesIntoWindows(
  [
    ['00:00:00,000', '00:00:00,200', 'First'],
    ['00:00:00,600', '00:00:00,800', 'I'],
    ['00:00:01,200', '00:00:01,500', 'agree'],
  ],
  { preserveGapMs: 250 },
);
eq(
  pauseRanges,
  [
    [0, 1],
    [1, 2],
    [2, 3],
  ],
  'window-cue: segment-only AI cannot merge across explicit pause boundaries',
);
const durationGuarded = applySegmentationGuards(
  [
    {
      cue: [
        '00:00:00,000',
        '00:00:09,000',
        'This sentence has many words and takes a long time to say',
      ],
    },
  ],
  { cueOptions: { maxWidth: Infinity, maxDurationSeconds: 3 } },
);
ok(
  durationGuarded.length >= 3,
  'guards: segment-only duration cap works without width limit',
);
ok(
  durationGuarded.every((cue) => toMs(cue[1]) - toMs(cue[0]) <= 3001),
  'guards: duration cap survives fragment merge and display extension',
);

// Over-wide cue without word-level timestamps: fall back to text-level proportional interpolation.
const approxGuarded = applySegmentationGuards(
  [
    {
      cue: [
        '00:00:00,000',
        '00:00:06,000',
        'This is a very long subtitle content without word-level time stamps support, and needs text-level fallback cutting.',
      ],
    },
  ],
  { cueOptions: { maxWidth: 40 } },
);
ok(approxGuarded.length >= 2, 'guards: Approximate pattern ultra-wide pocket bottom cut');

// Minimum display duration: extend end time of overly short cues forward (without overlapping the next cue).
const shortGuarded = applySegmentationGuards(
  [
    { cue: ['00:00:00,000', '00:00:00,200', 'short'] },
    { cue: ['00:00:05,000', '00:00:06,000', 'The next subtitle is far away'] },
  ],
  {},
);
ok(
  (() => {
    const [s, e] = [shortGuarded[0][0], shortGuarded[0][1]];
    const toSec = (t: string) => {
      const [h, m, rest] = t.split(':');
      return Number(h) * 3600 + Number(m) * 60 + Number(rest.replace(',', '.'));
    };
    return toSec(e) - toSec(s) >= 0.7;
  })(),
  'guards: Minimum display duration extension',
);

// ---------------- suspect words ----------------

ok(
  collectSuspectWords([
    { text: 'hello', start: 0, end: 100, p: 0.2 },
    { text: 'world', start: 100, end: 200, p: 0.9 },
    { text: 'hello', start: 200, end: 300, p: 0.1 },
  ]).join(',') === 'hello',
  'suspect: Low confidence deduplication',
);

ok(
  filterSuspectWordsForBatch(['hello', 'ghost'], ['say hello there']).join(
    ',',
  ) === 'hello',
  'suspect: Only keep words that appear in this batch',
);

// ---------------- summary ----------------

console.log(`\nrefine units: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
