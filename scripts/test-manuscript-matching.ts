/// <reference path="./test-globals.d.ts" />
/**
 * Manuscript matching pure logic + File/IPC contract tests (no Electron, no network).
 *
 * Covers:
 * - task config off by default, path snapshot resolution
 * - Markdown visible text normalization and segmentation
 * - monotonic alignment, clause granularity differences, distant anchor recovery, high/low confidence safety margin
 * - matching only changes text, timeline and extra cue fields remain unchanged
 * - UTF-8 / UTF-16 manuscript reading, extension/empty manuscript validation
 * - IPC selection payload does not carry the text of the manuscript
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MANUSCRIPT_MAX_BYTES,
  MANUSCRIPT_MAX_COMPARABLE_CHARS,
  MANUSCRIPT_MAX_UNITS,
  ManuscriptFileError,
  getManuscriptConfig,
  matchManuscriptToCues,
  normalizeManuscriptText,
  readManuscriptFile,
  replaceMatchedSrtCueTexts,
  segmentManuscript,
  toManuscriptSelectionPayload,
} from '../main/helpers/manuscriptMatching';
import { atomicReplaceTextFile } from '../main/helpers/atomicFile';
import {
  isPinnedTaskConfigSnapshot,
  omitTaskManuscript,
} from '../types/taskConfig';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson === expectedJson) {
    passed += 1;
  } else {
    failed += 1;
    console.error(
      `✗ ${name}\n    expected: ${expectedJson}\n    actual:   ${actualJson}`,
    );
  }
}

function ok(condition: boolean, name: string): void {
  eq(Boolean(condition), true, name);
}

function comparable(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

async function expectFileError(
  promise: Promise<unknown>,
  code: string,
  name: string,
): Promise<void> {
  try {
    await promise;
    eq('resolved', code, name);
  } catch (error) {
    eq(
      error instanceof ManuscriptFileError ? error.code : 'unknown',
      code,
      name,
    );
  }
}

async function run(): Promise<void> {
  // config / snapshot
  eq(getManuscriptConfig(undefined), null, 'config: Off by default');
  eq(getManuscriptConfig({ manuscriptPath: '   ' }), null, 'config: blank close');
  eq(
    getManuscriptConfig({
      manuscriptPath: ' C:\\scripts\\episode.md ',
      manuscriptName: ' Issue 1.md ',
    }),
    { path: 'C:\\scripts\\episode.md', name: 'Issue 1.md' },
    'config: Path and display name trim Then enter the task snapshot',
  );
  eq(
    getManuscriptConfig(
      { manuscriptPath: '/global/script.md', manuscriptName: 'global.md' },
      { manuscriptPath: '/file/specific.txt', manuscriptName: 'specific.txt' },
    ),
    { path: '/file/specific.txt', name: 'specific.txt' },
    'config: File-specific documents take precedence over global documents',
  );
  eq(
    getManuscriptConfig(
      { manuscriptPath: '/global/script.md', manuscriptName: 'global.md' },
      { manuscriptPath: '__none__' },
    ),
    null,
    'config: file explicit __none__ Skip matching and prevent global fallback',
  );
  eq(
    getManuscriptConfig(
      { manuscriptPath: '/global/script.md', manuscriptName: 'global.md' },
      { manuscriptPath: '   ' },
    ),
    { path: '/global/script.md', name: 'global.md' },
    'config: Safely fall back to the global document when the file document is blank',
  );

  // normalization / segmentation
  const markdown = [
    '---',
    'title: hidden metadata',
    '---',
    '# Chapter 1',
    '- Welcome to read **SmartSub**.',
    '[Documentation link](https://example.com) URL will not be preserved.',
  ].join('\n');
  const normalizedMarkdown = normalizeManuscriptText(markdown, true);
  ok(
    !normalizedMarkdown.includes('title: hidden'),
    'markdown: frontmatter Remove',
  );
  ok(!normalizedMarkdown.includes('https://'), 'markdown: link URL Remove');
  ok(
    normalizedMarkdown.includes('Welcome to read SmartSub'),
    'markdown: Visible text preserved',
  );
  eq(
    (await segmentManuscript('first sentence\u3002Second sentence. last paragraph')).length,
    3,
    'segment: End of Chinese and English sentences + tail section',
  );

  const longUnpunctuated = 'a'.repeat(128 * 1024);
  const segmentStartedAt = Date.now();
  const longUnits = await segmentManuscript(longUnpunctuated);
  const segmentElapsed = Date.now() - segmentStartedAt;
  eq(
    longUnits.join(''),
    longUnpunctuated,
    'segment: Linear segmentation of long segments without punctuation without losing words',
  );
  ok(
    segmentElapsed < 5000,
    `performance: 128 KiB unpunctuated paragraph should complete within 5 seconds (actual ${segmentElapsed}ms)`,
  );

  // exact/high-confidence matching with skipped title
  const sourceCues = [
    {
      text: 'Hello everyone, welcome to this video',
      startMs: 0,
      endMs: 2100,
      speaker: 'A',
    },
    {
      text: 'Today we introduce the document matching function',
      startMs: 2100,
      endMs: 4800,
      speaker: 'A',
    },
    {
      text: 'This feature will retain the original timeline',
      startMs: 4800,
      endMs: 7200,
      speaker: 'B',
    },
  ];
  const matched = await matchManuscriptToCues(
    sourceCues,
    [
      'Chapter 1: Product introduction',
      'Hello everyone, Welcome to this video.',
      'Today we introduce the document matching function.',
      'This feature will retain the original timeline.',
    ].join('\n'),
  );
  eq(matched.replacedCues, 3, 'align: title can be skipped, three high-confidence substitutions');
  eq(
    matched.cues.map((cue) => [cue.startMs, cue.endMs]),
    sourceCues.map((cue) => [cue.startMs, cue.endMs]),
    'invariant: The timeline remains completely unchanged',
  );
  eq(
    matched.cues.map((cue) => cue.speaker),
    ['A', 'A', 'B'],
    'invariant: cue Extra fields reserved',
  );
  ok(
    comparable(matched.cues.map((cue) => cue.text).join('')).includes(
      comparable('Document matching function'),
    ),
    'align: ASR Typos corrected by the manuscript',
  );

  // two cues to one manuscript sentence
  const regrouped = await matchManuscriptToCues(
    [
      { text: 'hello world', startMs: 0, endMs: 1000 },
      { text: 'this is a test', startMs: 1000, endMs: 2200 },
    ],
    'Hello, world, this is a test.',
  );
  eq(regrouped.replacedCues, 2, 'align: 2 cue ↔ 1 Manuscript unit');
  eq(
    comparable(regrouped.cues.map((cue) => cue.text).join('')),
    comparable('Hello, world, this is a test.'),
    'align: Redistribute document text without losing words',
  );
  ok(
    regrouped.cues.every((cue) => cue.text.trim().length > 0),
    'align: 1 Document unit button cue Safe distribution of weights',
  );

  const mergedUnits = await matchManuscriptToCues(
    [
      {
        text: 'alpha beta gamma delta',
        startMs: 0,
        endMs: 2200,
      },
    ],
    'Alpha beta. Gamma delta.',
  );
  eq(mergedUnits.replacedCues, 1, 'align: 1 cue ↔ 2 Manuscript unit');
  ok(
    mergedUnits.cues[0].text.includes('. Gamma'),
    'align: Keep readable spaces when merging English document units',
  );

  // Far anchor recovery after many unspoken units.
  const gapScript = [
    'First spoken sentence.',
    ...Array.from(
      { length: 35 },
      (_, index) => `Unspoken stage direction number ${index}.`,
    ),
    'Second spoken sentence after the long omitted section.',
  ].join('\n');
  const recovered = await matchManuscriptToCues(
    [
      { text: 'first spoken sentence', startMs: 0, endMs: 1000 },
      {
        text: 'second spoken sentence after the long omitted section',
        startMs: 9000,
        endMs: 12000,
      },
    ],
    gapScript,
  );
  eq(recovered.replacedCues, 2, 'align: reverts to the rare triplets anchor point after exceeding the local window');

  const unrelated = [
    { text: 'completely unrelated recognition', startMs: 0, endMs: 1000 },
  ];
  const safeFallback = await matchManuscriptToCues(
    unrelated,
    'The correct text describes another completely different content.',
  );
  eq(safeFallback.replacedCues, 0, 'safety: Low confidence does not replace');
  eq(safeFallback.cues, unrelated, 'safety: Low confidence complete reversion to original ASR');

  const uniqueModerate = await matchManuscriptToCues(
    [{ text: 'the product is redy for lunch today' }],
    'The project is ready for launch today.',
  );
  eq(
    uniqueModerate.replacedCues,
    1,
    'margin: Different groups at the same location are not mistakenly considered as a better position',
  );
  const repeatedModerate = await matchManuscriptToCues(
    [{ text: 'the product is redy for lunch today' }],
    [
      'The project is ready for launch today.',
      'A stage direction that is not spoken.',
      'The project is ready for launch today.',
    ].join('\n'),
  );
  eq(
    repeatedModerate.replacedCues,
    0,
    'margin: Safe rejection when two different positions are approximately equivalent',
  );

  const localeStable = await matchManuscriptToCues(
    [{ text: 'istanbul integration is deterministic' }],
    'Istanbul integration is deterministic.',
  );
  eq(localeStable.replacedCues, 1, 'normalization: The case does not change with the system area');

  const reorderedClauses = await matchManuscriptToCues(
    [
      { text: 'Let’s introduce Chinese first', startMs: 0, endMs: 1000 },
      { text: 'Then introduce the final summary in English', startMs: 1000, endMs: 2000 },
    ],
    'We will introduce English first, then introduce Chinese and finally summarize.',
  );
  eq(
    reorderedClauses.replacedCues,
    0,
    'safety: bigram The sets are the same but the word order cannot be replaced.',
  );
  const longReorderedClauses = await matchManuscriptToCues(
    [
      {
        text: 'In the first part of this comprehensive and detailed course presentation, we will first introduce Chinese, then introduce English, and finally summarize all content and provide practical suggestions to help you understand and apply these knowledge to solve real-world problems.',
      },
    ],
    'In the first part of this comprehensive and detailed course presentation, we will first introduce English, then introduce Chinese, and finally summarize all content and provide practical suggestions to help you understand and apply these knowledge to solve real-world problems.',
  );
  eq(
    longReorderedClauses.replacedCues,
    0,
    'safety: Long context cannot dilute the risk of word order swapping',
  );
  const threeCueLocalReorder = await matchManuscriptToCues(
    [
      {
        text: '\u5728\u672c\u6b21\u5168\u9762\u800c\u8be6\u7ec6\u7684\u8bfe\u7a0b\u4ecb\u7ecd\u4e2d\u6211\u4eec\u5c06\u4f9d\u6b21\u8ba8\u8bba\u6240\u6709\u91cd\u8981\u5185\u5bb9\u5e76\u9996\u5148\u4ecb\u7ecd',
      },
      {
        text: '\u4e2d\u6587\u7136\u540e\u4ecb\u7ecd\u82f1\u6587\u6700\u540e\u603b\u7ed3\u5168\u90e8\u5185\u5bb9\u5e76\u63d0\u4f9b\u5b9e\u7528\u5efa\u8bae',
      },
      {
        text: '\u5e2e\u52a9\u5927\u5bb6\u7406\u89e3\u5e76\u8fd0\u7528\u8fd9\u4e9b\u77e5\u8bc6\u6765\u89e3\u51b3\u5b9e\u9645\u95ee\u9898',
      },
    ],
    '\u5728\u672c\u6b21\u5168\u9762\u800c\u8be6\u7ec6\u7684\u8bfe\u7a0b\u4ecb\u7ecd\u4e2d\u6211\u4eec\u5c06\u4f9d\u6b21\u8ba8\u8bba\u6240\u6709\u91cd\u8981\u5185\u5bb9\u5e76\u9996\u5148\u4ecb\u7ecd\u82f1\u6587\u7136\u540e\u4ecb\u7ecd\u4e2d\u6587\u6700\u540e\u603b\u7ed3\u5168\u90e8\u5185\u5bb9\u5e76\u63d0\u4f9b\u5b9e\u7528\u5efa\u8bae\u5e2e\u52a9\u5927\u5bb6\u7406\u89e3\u5e76\u8fd0\u7528\u8fd9\u4e9b\u77e5\u8bc6\u6765\u89e3\u51b3\u5b9e\u9645\u95ee\u9898',
  );
  eq(
    threeCueLocalReorder.replacedCues,
    0,
    'safety: 3 cue Local word order interchanges in long contexts must not be diluted',
  );
  const longTwoCharacterWordReorder = await matchManuscriptToCues(
    [
      {
        text: 'In this comprehensive and detailed course presentation, we will discuss all important content in sequence and first introduce apples, then combine cases to detail the discussion of bananas, and finally summarize all content and provide practical suggestions to help you understand and apply these knowledge to solve real-world problems.',
      },
    ],
    'In this comprehensive and detailed course presentation, we will discuss all important content in sequence and first introduce bananas, then combine cases to detail the discussion of apples, and finally summarize all content and provide practical suggestions to help you understand and apply these knowledge to solve real-world problems.',
  );
  eq(
    longTwoCharacterWordReorder.replacedCues,
    0,
    'safety: Two consecutive double words in a long context cannot be diluted',
  );
  const mediumTwoCharacterWordReorder = await matchManuscriptToCues(
    [
      {
        text: 'Today, we will first analyze requirements, then gradually explain design, and finally combine examples to verify the entire process and ensure that every learner can understand the core method and correctly apply it.',
      },
    ],
    'Today, we will first analyze design, then gradually explain requirements, and finally combine examples to verify the entire process and ensure that every learner can understand the core method and correctly apply it.',
  );
  eq(
    mediumTwoCharacterWordReorder.replacedCues,
    0,
    'safety: two consecutive double words in the middle context should not be diluted',
  );
  const alignedTypo = await matchManuscriptToCues(
    [{ text: 'Today we introduce the document matching function' }],
    'Today we introduce the document matching function',
  );
  eq(
    alignedTypo.replacedCues,
    1,
    'order gate: Keep a middle section in the original order ASR Typo correction ability',
  );
  const tenCharacterSubstitution = await matchManuscriptToCues(
    [{ text: 'Today we introduce the document matching function' }],
    'Today we introduce the document matching function',
  );
  eq(
    tenCharacterSubstitution.replacedCues,
    1,
    'single edit: 10 Replacements and additions and deletions of text use the same budget.',
  );
  const missingCharacter = await matchManuscriptToCues(
    [{ text: 'Today we introduce the text matching function' }],
    'Today we introduce the document matching function',
  );
  eq(
    missingCharacter.replacedCues,
    1,
    'single edit: Missing a Chinese character in a short sentence can still be corrected by the manuscript',
  );
  const extraCharacter = await matchManuscriptToCues(
    [{ text: 'Today we introduce the manuscript matching function' }],
    'Today we introduce the document matching function',
  );
  eq(
    extraCharacter.replacedCues,
    1,
    'single edit: Symmetrical error tolerance between recognizing one more Chinese character in a short sentence and missing it',
  );
  const unsafeShortSingleEdit = await matchManuscriptToCues(
    [{ text: '\u4eca\u5929\u4ecb\u7ecd\u5339\u914d' }],
    '\u4eca\u5929\u4ecb\u53ec\u5339\u914d',
  );
  eq(
    unsafeShortSingleEdit.replacedCues,
    0,
    'single edit safety: Do not relax the editing budget for one Chinese character if the text is too short',
  );
  const unsafeShortSubstitution = await matchManuscriptToCues(
    [{ text: '\u4eca\u5929\u6765\u4ecb\u7ecd\u5339\u914d' }],
    '\u4eca\u5929\u4ecb\u7ecd\u5339\u914d',
  );
  eq(
    unsafeShortSubstitution.replacedCues,
    0,
    'single edit safety: Replacement of text that is too short will not be relaxed either.',
  );
  const repeatedNgramSingleEdit = await matchManuscriptToCues(
    [{ text: 'Ha ha ha ha Today, we introduce the function of text matching' }],
    'Ha ha ha ha Today, we introduce the function of text matching',
  );
  eq(
    repeatedNgramSingleEdit.replacedCues,
    1,
    'order anchors: do not let normal single-character additions or deletions produce pseudo-reordering',
  );
  // Two aligned substitutions in repeated content leave one coincidental
  // off-LIS anchor (displacement 10), which is noise rather than a supported
  // local reorder.
  const coincidentalAnchorCrossing = await matchManuscriptToCues(
    [{ text: '\u7532\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e19\u4e01' }],
    '\u4e01\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e59\u4e19\u620a',
  );
  eq(
    coincidentalAnchorCrossing.replacedCues,
    1,
    'order anchors: single chance crossing Not enough to determine local order change',
  );
  const twoAlignedSubstitutions = await matchManuscriptToCues(
    [{ text: '\u4eca\u5929\u6211\u4eec\u5728\u8fd9\u91cc\u8be6\u7ec6\u6d4b\u8bd5\u6587\u7a3f\u5339\u914d\u529f\u80fd\u7684\u6574\u4f53\u51c6\u786e\u6027\u4e0e\u7a33\u5b9a\u6027' }],
    '\u4eca\u5929\u6211\u4eec\u5728\u8fd9\u91cc\u8be6\u7ec6\u6d4b\u8bd5\u6587\u672c\u5339\u914d\u529f\u7528\u7684\u6574\u4f53\u51c6\u786e\u6027\u4e0e\u7a33\u5b9a\u6027',
  );
  eq(
    twoAlignedSubstitutions.replacedCues,
    1,
    'order anchors: Two common typos must not be misjudged as a partial order change.',
  );

  const cancellation = new AbortController();
  const cancellationPromise = matchManuscriptToCues(
    Array.from({ length: 500 }, () => ({
      text: 'a repeated cue that requires matching work',
    })),
    'a'.repeat(128 * 1024),
    { signal: cancellation.signal },
  );
  setTimeout(() => cancellation.abort(), 0);
  try {
    await cancellationPromise;
    eq('resolved', 'AbortError', 'cancel: The calculation should respond to AbortSignal');
  } catch (error) {
    eq((error as Error).name, 'AbortError', 'cancel: Calculating response AbortSignal');
  }

  const originalSrt = [
    '7',
    '00:00:00,000 --> 00:00:01,000',
    'unmatched first line',
    'unmatched second line',
    '',
    '9',
    '00:00:01,000 --> 00:00:02,000',
    'old matched text',
    '',
  ].join('\r\n');
  const patchedSrt = replaceMatchedSrtCueTexts(
    originalSrt,
    new Map([[1, 'corrected matched text']]),
  );
  eq(
    patchedSrt,
    originalSrt.replace('old matched text', 'corrected matched text'),
    'srt: replace only matched cues, leaving unmatched multi-line/index/timestamp/CRLF untouched',
  );

  eq(
    omitTaskManuscript({
      model: 'base',
      manuscriptPath: 'C:\\private\\episode.md',
      manuscriptName: 'episode.md',
    }),
    { model: 'base' },
    'config: The document path does not enter the global userConfig',
  );
  ok(
    isPinnedTaskConfigSnapshot({
      manuscriptPath: 'C:\\private\\episode.md',
    }),
    'config: Task snapshot pinned with documents',
  );
  eq(
    isPinnedTaskConfigSnapshot({ model: 'base' }),
    false,
    'config: Normal task configurations can still be edited',
  );

  // File + IPC contract.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-manuscript-'));
  try {
    const utf8Path = path.join(tmpDir, 'episode.md');
    fs.writeFileSync(utf8Path, '# Title\n\nHello everyone, welcome to watch.', 'utf-8');
    const utf8 = await readManuscriptFile(utf8Path);
    eq(utf8.encoding, 'utf-8', 'file: UTF-8 identify');
    eq(utf8.text, 'Title\n\nHello everyone, welcome to watch.', 'file: Markdown Read and normalize');

    const payload = toManuscriptSelectionPayload(utf8);
    eq(
      Object.prototype.hasOwnProperty.call(payload, 'text'),
      false,
      'ipc: selection payload No return/Persistence text',
    );
    eq(
      Object.prototype.hasOwnProperty.call(payload, 'units'),
      false,
      'ipc: selection payload Do not return pre-segmented text',
    );
    eq(payload.path, utf8Path, 'ipc: selection payload Return absolute path');
    ok(payload.characterCount > 0 && payload.size > 0, 'ipc: Return verification metadata');

    const utf16Path = path.join(tmpDir, 'utf16.txt');
    const utf16Body = Buffer.from('UTF16 Reference manuscript', 'utf16le');
    fs.writeFileSync(
      utf16Path,
      Buffer.concat([Buffer.from([0xff, 0xfe]), utf16Body]),
    );
    const utf16 = await readManuscriptFile(utf16Path);
    eq(utf16.encoding, 'utf-16le', 'file: UTF-16LE BOM identify');
    eq(utf16.text, 'UTF16 Reference manuscript', 'file: UTF-16LE Text');

    const utf16BePath = path.join(tmpDir, 'utf16be.txt');
    const utf16BeBody = Buffer.from('UTF16BE Manuscript', 'utf16le');
    for (let index = 0; index + 1 < utf16BeBody.length; index += 2) {
      const first = utf16BeBody[index];
      utf16BeBody[index] = utf16BeBody[index + 1];
      utf16BeBody[index + 1] = first;
    }
    fs.writeFileSync(
      utf16BePath,
      Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BeBody]),
    );
    const utf16Be = await readManuscriptFile(utf16BePath);
    eq(utf16Be.encoding, 'utf-16be', 'file: UTF-16BE BOM identify');
    eq(utf16Be.text, 'UTF16BE Manuscript', 'file: UTF-16BE Text');

    const gb18030Path = path.join(tmpDir, 'gb18030.txt');
    // GBK bytes for "Chinese manuscript"; the GB18030 decoder is a superset of GBK.
    fs.writeFileSync(
      gb18030Path,
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xce, 0xc4, 0xb8, 0xe5]),
    );
    const gb18030 = await readManuscriptFile(gb18030Path);
    eq(gb18030.encoding, 'gb18030', 'file: GBK/GB18030 Fallback recognition');
    eq(gb18030.text, '\u4e2d\u6587\u6587\u7a3f', 'file: GB18030 Text');

    const oversizedPath = path.join(tmpDir, 'oversized.txt');
    fs.writeFileSync(
      oversizedPath,
      Buffer.alloc(MANUSCRIPT_MAX_BYTES + 1, 0x61),
    );
    await expectFileError(
      readManuscriptFile(oversizedPath),
      'tooLarge',
      'file: 1 MiB raw cap',
    );

    const grewAfterStatPath = path.join(tmpDir, 'grew-after-stat.txt');
    fs.writeFileSync(grewAfterStatPath, 'small', 'utf-8');
    const originalReadFile = fs.promises.readFile;
    (fs.promises as any).readFile = async (
      requestedPath: fs.PathLike,
      ...args: unknown[]
    ) =>
      requestedPath === grewAfterStatPath
        ? Buffer.alloc(MANUSCRIPT_MAX_BYTES + 1, 0x61)
        : (originalReadFile as any)(requestedPath, ...args);
    try {
      await expectFileError(
        readManuscriptFile(grewAfterStatPath),
        'tooLarge',
        'file: stat The latter growth is still determined by actual buffer size rejection',
      );
    } finally {
      (fs.promises as any).readFile = originalReadFile;
    }

    const tooManyCharactersPath = path.join(tmpDir, 'too-many-chars.txt');
    fs.writeFileSync(
      tooManyCharactersPath,
      'a'.repeat(MANUSCRIPT_MAX_COMPARABLE_CHARS + 1),
      'utf-8',
    );
    await expectFileError(
      readManuscriptFile(tooManyCharactersPath),
      'tooComplex',
      'file: After normalization comparable character limit',
    );

    const tooManyUnitsPath = path.join(tmpDir, 'too-many-units.txt');
    fs.writeFileSync(
      tooManyUnitsPath,
      Array.from({ length: MANUSCRIPT_MAX_UNITS + 1 }, () => 'a.').join('\n'),
      'utf-8',
    );
    await expectFileError(
      readManuscriptFile(tooManyUnitsPath),
      'tooComplex',
      'file: Document segmentation unit limit',
    );

    const atomicPath = path.join(tmpDir, 'atomic.srt');
    fs.writeFileSync(atomicPath, 'original subtitle', 'utf-8');
    await atomicReplaceTextFile(atomicPath, 'replacement subtitle');
    eq(
      fs.readFileSync(atomicPath, 'utf-8'),
      'replacement subtitle',
      'atomic: flush/close Successfully replaced',
    );
    fs.writeFileSync(atomicPath, 'must survive rename failure', 'utf-8');
    try {
      await atomicReplaceTextFile(atomicPath, 'must not become visible', {
        operations: {
          open: fs.promises.open.bind(fs.promises),
          rm: fs.promises.rm.bind(fs.promises),
          rename: async () => {
            throw new Error('simulated rename failure');
          },
        } as any,
      });
      eq('resolved', 'rejected', 'atomic: rename failure should reject');
    } catch {
      eq(
        fs.readFileSync(atomicPath, 'utf-8'),
        'must survive rename failure',
        'atomic: rename failure leaves original untouched',
      );
    }
    eq(
      fs
        .readdirSync(tmpDir)
        .some(
          (name) => name.startsWith('.atomic.srt.') && name.endsWith('.tmp'),
        ),
      false,
      'atomic: failure cleans sibling temp',
    );

    const unsupportedPath = path.join(tmpDir, 'episode.rtf');
    fs.writeFileSync(unsupportedPath, 'text', 'utf-8');
    await expectFileError(
      readManuscriptFile(unsupportedPath),
      'unsupported',
      'file: Non-whitelisted extension denied',
    );

    const emptyPath = path.join(tmpDir, 'empty.txt');
    fs.writeFileSync(emptyPath, ' \r\n\t', 'utf-8');
    await expectFileError(
      readManuscriptFile(emptyPath),
      'empty',
      'file: Empty manuscript rejection',
    );

    // Multi-file independent document configuration verification (Multi-file independent manuscript matching)
    const file1Manuscript = path.join(tmpDir, 'v1_script.txt');
    fs.writeFileSync(
      file1Manuscript,
      'This is the independent and exclusive manuscript content of video one.',
      'utf-8',
    );
    const file2Manuscript = path.join(tmpDir, 'v2_script.txt');
    fs.writeFileSync(
      file2Manuscript,
      'This is the independent and exclusive manuscript content of video two.',
      'utf-8',
    );
    const globalManuscript = path.join(tmpDir, 'global_script.txt');
    fs.writeFileSync(globalManuscript, 'This is the content of the overall manuscript.', 'utf-8');

    const globalForm = {
      manuscriptPath: globalManuscript,
      manuscriptName: 'global_script',
    };

    // video1Configured with exclusive documents
    const cfg1 = getManuscriptConfig(globalForm, {
      filePath: '/videos/v1.mp4',
      fileName: 'v1',
      manuscriptPath: file1Manuscript,
      manuscriptName: 'v1_script',
    });
    eq(cfg1?.path, file1Manuscript, 'multi-file: video1Prioritize access to exclusive documents');
    eq(cfg1?.name, 'v1_script', 'multi-file: video1Exclusive document name');

    // video2Configured with exclusive documents
    const cfg2 = getManuscriptConfig(globalForm, {
      filePath: '/videos/v2.mp4',
      fileName: 'v2',
      manuscriptPath: file2Manuscript,
      manuscriptName: 'v2_script',
    });
    eq(cfg2?.path, file2Manuscript, 'multi-file: video2Prioritize access to exclusive documents');
    eq(cfg2?.name, 'v2_script', 'multi-file: video2Exclusive document name');

    // video3Explicitly disable a document (__none__)
    const cfg3 = getManuscriptConfig(globalForm, {
      filePath: '/videos/v3.mp4',
      fileName: 'v3',
      manuscriptPath: '__none__',
    });
    eq(cfg3, null, 'multi-file: video3Explicitly disable return null (Skip document matching)');

    // video4 has no dedicated manuscript configured, falling back to global
    const cfg4 = getManuscriptConfig(globalForm, {
      filePath: '/videos/v4.mp4',
      fileName: 'v4',
    });
    eq(cfg4?.path, globalManuscript, 'multi-file: video4Fallback to using global documents');

    // video5When there is no global document and no dedicated document null
    const cfg5 = getManuscriptConfig(
      {},
      {
        filePath: '/videos/v5.mp4',
        fileName: 'v5',
      },
    );
    eq(cfg5, null, 'multi-file: video5When there is no exclusive and no global null');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nmanuscript matching: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
