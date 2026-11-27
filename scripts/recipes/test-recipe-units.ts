/**
 * Wizard pure-function unit verification (recipe + pairing, no electron/window dependency).
 * Run: yarn test:recipes
 *
 * Covers:
 *  - recipeSlug/recipeTarget: subtitle-only recipe -> task page slug; with dubbing/video -> wizard ?recipe=
 *  - recipeBlock: model/translate/TTS readiness blocking priority
 *  - recipeToWizardPrefill: gates prefill (default = subtitle proofreading on, dubbing confirmation off)
 *  - recipeStageKeys: user recipe card stage chain description
 *  - Built-in recipe constants shape and builtinCardKey copy key mapping
 *  - pairMediaWithSubtitles: same-name pairing (exact / language-suffix prefix / txt excluded / deduplication)
 */

import {
  BUILTIN_RECIPES,
  builtinCardKey,
  recipeBlock,
  recipeBlockHref,
  recipeHasExtraStages,
  recipeSlug,
  recipeStageKeys,
  recipeTarget,
  recipeToWizardPrefill,
} from '../../renderer/lib/recipes';
import {
  isManuscriptPath,
  pairMediaWithManuscripts,
  pairMediaWithManuscriptsManual,
  pairMediaWithSubtitles,
  pairMediaWithSubtitlesManual,
} from '../../renderer/lib/filePairing';
import type { TaskRecipe } from '../../types/recipe';

let failed = 0;

function eq(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  const ok = a === b;
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : `\n   expected=${b}\n   actual  =${a}`}`,
  );
}

const recipe = (over: Partial<TaskRecipe>): TaskRecipe => ({
  id: 'r1',
  name: 'test',
  goals: { translate: false, dub: false, video: false },
  accepts: 'media',
  ...over,
});

const READY = { hasModels: true, hasProvider: true, ttsReady: true };

// ── recipeSlug / recipeTarget ───────────────────────────────────────────────

eq(
  recipeSlug(recipe({ goals: { translate: false, dub: false, video: false } })),
  'generate',
  'recipeSlug: Pure transcription → generate',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: false, video: false } })),
  'generate-translate',
  'recipeSlug: Transcribe+Translate → generate-translate',
);
eq(
  recipeSlug(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: false, video: false },
    }),
  ),
  'translate',
  'recipeSlug: Subtitle input → translate',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: true, video: false } })),
  null,
  'recipeSlug: includes dubbing -> null (guided wizard)',
);
eq(
  recipeSlug(recipe({ goals: { translate: true, dub: false, video: true } })),
  null,
  'recipeSlug: includes video compose -> null (guided wizard)',
);
eq(
  recipeHasExtraStages(
    recipe({ goals: { translate: true, dub: false, video: false } }),
  ),
  false,
  'recipeHasExtraStages: Pure subtitles → false',
);
eq(
  recipeTarget(
    recipe({ goals: { translate: true, dub: false, video: false } }),
    'zh',
  ),
  '/zh/tasks/generate-translate',
  'recipeTarget: Pure subtitles → Task page routing',
);
eq(
  recipeTarget(
    recipe({ id: 'u 1', goals: { translate: true, dub: true, video: true } }),
    'en',
  ),
  '/en/tasks/new?recipe=u%201',
  'recipeTarget: with extra stages -> wizard ?recipe= (id escaped)',
);

// ── recipeBlock ─────────────────────────────────────────────────────────────

eq(
  recipeBlock(
    recipe({ goals: { translate: true, dub: true, video: true } }),
    READY,
  ),
  null,
  'recipeBlock: All ready → null',
);
eq(
  recipeBlock(recipe({ goals: { translate: true, dub: true, video: true } }), {
    ...READY,
    hasModels: false,
  }),
  'model',
  'recipeBlock: media input missing model -> model (highest priority)',
);
eq(
  recipeBlock(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: false, video: false },
    }),
    { ...READY, hasModels: false },
  ),
  null,
  'recipeBlock: Subtitle input does not require a model',
);
eq(
  recipeBlock(recipe({ goals: { translate: true, dub: true, video: false } }), {
    ...READY,
    hasProvider: false,
  }),
  'provider',
  'recipeBlock: Gou translation lacks service provider → provider',
);
eq(
  recipeBlock(recipe({ goals: { translate: false, dub: true, video: true } }), {
    ...READY,
    hasProvider: false,
  }),
  null,
  'recipeBlock: If you don’t translate, you won’t check the service provider.',
);
eq(
  recipeBlock(
    recipe({ goals: { translate: false, dub: true, video: false } }),
    { ...READY, ttsReady: false },
  ),
  'tts',
  'recipeBlock: hook dub gap TTS → tts',
);
eq(recipeBlockHref('zh', 'model'), '/zh/engines', 'recipeBlockHref: model');
eq(
  recipeBlockHref('zh', 'provider'),
  '/zh/translation',
  'recipeBlockHref: provider',
);
eq(recipeBlockHref('en', 'tts'), '/en/ttsServices', 'recipeBlockHref: tts');

// ── recipeToWizardPrefill ───────────────────────────────────────────────────

{
  const p = recipeToWizardPrefill(
    recipe({ goals: { translate: true, dub: true, video: true } }),
  );
  eq(
    [p.subtitleGateOn, p.dubbingGateOn, p.config],
    [true, false, null],
    'prefill: no config -> subtitle proofreading on by default, dubbing confirmation off',
  );
}
{
  const p = recipeToWizardPrefill(
    recipe({
      goals: { translate: true, dub: true, video: true },
      config: {
        gates: { subtitle: 'auto', dubbing: 'manual' },
        sourceLanguage: 'en',
      },
    }),
  );
  eq(
    [p.subtitleGateOn, p.dubbingGateOn, p.goals.dub],
    [false, true, true],
    'prefill: gates gear backfill + goals copy',
  );
  eq(
    (p.config as Record<string, unknown>)?.sourceLanguage,
    'en',
    'prefill: Ordinary config Shallow merge fields remain unchanged',
  );
}
{
  const p = recipeToWizardPrefill(
    recipe({
      config: {
        sourceLanguage: 'en',
        speakerDiarization: true,
        speakerDiarizationCount: 3,
        speakerDiarizationEmbedInSubtitle: true,
      },
    }),
  );
  eq(
    p.config,
    {
      sourceLanguage: 'en',
      speakerDiarization: true,
      speakerDiarizationCount: 3,
      speakerDiarizationEmbedInSubtitle: true,
    },
    'prefill: User recipes retain role separation fields',
  );
}

// ── recipeStageKeys ─────────────────────────────────────────────────────────

eq(
  recipeStageKeys(
    recipe({ goals: { translate: true, dub: true, video: true } }),
  ),
  ['transcribe', 'translate', 'dubbing', 'compose'],
  'stageKeys: media Whole chain',
);
eq(
  recipeStageKeys(
    recipe({
      accepts: 'subtitle',
      goals: { translate: true, dub: true, video: false },
    }),
  ),
  ['translate', 'dubbing'],
  'stageKeys: Subtitle input without transliteration',
);

// ── Built-in recipe constants ────────────────────────────────────────────────────────────

eq(BUILTIN_RECIPES.length, 4, 'builtin: 4 built-in recipe');
eq(
  BUILTIN_RECIPES.map((r) => builtinCardKey(r.id)),
  ['pipeline', 'generateTranslate', 'generate', 'translate'],
  'builtin: Copy key mapping follows the old card',
);
eq(
  BUILTIN_RECIPES.map((r) => recipeSlug(r)),
  [null, 'generate-translate', 'generate', 'translate'],
  'builtin: one-stop goes to wizard, others go directly to task page (null returned)',
);
eq(
  BUILTIN_RECIPES[0].config?.gates,
  { subtitle: 'manual', dubbing: 'auto' },
  'builtin: one-stop default gate = subtitle proofreading on, dubbing confirmation off',
);
eq(
  BUILTIN_RECIPES.every((r) => r.builtin === true),
  true,
  'builtin: All marked builtin',
);

// ── pairMediaWithSubtitles ──────────────────────────────────────────────────

const pf = (filePath: string) => ({
  filePath,
  fileName: filePath
    .split('/')
    .pop()!
    .replace(/\.[^.]+$/, ''),
});

{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.srt'), pf('/v/b.srt')],
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'pair: Exact namesake pairing',
  );
  eq(
    [r.unpairedMedia.length, r.unpairedSubtitles.length],
    [0, 0],
    'pair: All matches, no remaining',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4')],
    [pf('/v/a.zh.srt'), pf('/v/a.en.srt')],
  );
  eq(
    r.pairs[0]?.subtitle.fileName,
    'a.en',
    'pair: language-suffix prefix match (lexicographically first when multiple candidates)',
  );
  eq(
    r.unpairedSubtitles.map((s) => s.fileName),
    ['a.zh'],
    'pair: Unselected candidates are classified as unpaired',
  );
}
{
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/v/ab.mp4')],
    [pf('/v/ab.srt')],
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.map((m) => m.fileName),
    ],
    [[['ab', 'ab']], ['a']],
    'pair: stem prefix does not mismatch (a does not consume ab.srt)',
  );
}
{
  const r = pairMediaWithSubtitles([pf('/v/a.mp4')], [pf('/v/a.txt')]);
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedSubtitles.length],
    [0, 1, 1],
    'pair: txt Not participating in matching',
  );
}
{
  // The same subtitle will not be used repeatedly by two videos
  const r = pairMediaWithSubtitles(
    [pf('/v/a.mp4'), pf('/w/a.mkv')],
    [pf('/v/a.srt')],
  );
  eq(
    [r.pairs.length, r.unpairedMedia.map((m) => m.filePath)],
    [1, ['/w/a.mkv']],
    'pair: single use per subtitle (first come, first served)',
  );
}

// ── pairMediaWithSubtitlesManual ────────────────────────────────────────────

{
  // Name mismatch (demo.mp4 <-> demo_1.srt): not auto-paired, succeeds after manual assignment
  const auto = pairMediaWithSubtitlesManual(
    [pf('/v/demo.mp4')],
    [pf('/v/demo_1.srt')],
    new Map(),
  );
  eq(
    [auto.pairs.length, auto.unpairedMedia.length],
    [0, 1],
    'manual: When there is no assignment demo_1 No mismatch demo',
  );
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/demo.mp4')],
    [pf('/v/demo_1.srt')],
    new Map([['/v/demo.mp4', '/v/demo_1.srt']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.length,
    ],
    [[['demo', 'demo_1']], 0],
    'manual: Manually assigned compatible file names are inconsistent',
  );
}
{
  // Manually claim another video's auto-paired subtitle: displaced video returns to auto pool (no candidate -> unpaired)
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/b.srt')],
    new Map([['/v/a.mp4', '/v/b.srt']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
      r.unpairedMedia.map((m) => m.fileName),
    ],
    [[['a', 'b']], ['b']],
    'manual: manual assignment overrides auto same-name match, displaced video becomes unpaired',
  );
}
{
  // Unassigned media auto-pairs as usual; invalid assignment (subtitle removed) falls back to auto
  const r = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.srt'), pf('/v/b.srt')],
    new Map([['/v/a.mp4', '/v/gone.srt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.subtitle.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'manual: invalid assignment ignored, falls back to same-name auto pairing',
  );
}
{
  // txt manual assignment rejected (no timeline); duplicate assignment of same subtitle is first come, first served
  const txt = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4')],
    [pf('/v/x.txt')],
    new Map([['/v/a.mp4', '/v/x.txt']]),
  );
  eq(
    [txt.pairs.length, txt.unpairedSubtitles.map((s) => s.fileName)],
    [0, ['x']],
    'manual: txt Assignment rejected',
  );
  const dup = pairMediaWithSubtitlesManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/s.srt')],
    new Map([
      ['/v/a.mp4', '/v/s.srt'],
      ['/v/b.mp4', '/v/s.srt'],
    ]),
  );
  eq(
    [
      dup.pairs.map((p) => p.media.fileName),
      dup.unpairedMedia.map((m) => m.fileName),
    ],
    [['a'], ['b']],
    'manual: Duplicate assignment of the same subtitle is in media order on a first-come, first-served basis.',
  );
}

// ── pairMediaWithManuscripts ────────────────────────────────────────────────

{
  eq(
    [
      isManuscriptPath('/docs/notes.txt'),
      isManuscriptPath('/docs/notes.md'),
      isManuscriptPath('/docs/notes.markdown'),
      isManuscriptPath('/docs/sub.srt'),
      isManuscriptPath('/docs/sub.vtt'),
    ],
    [true, true, true, false, false],
    'isManuscriptPath: supports txt/md/markdown, ignores srt/vtt',
  );
}

{
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4'), pf('/v/b.mkv')],
    [pf('/v/a.txt'), pf('/v/b.md')],
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [
      ['a', 'a'],
      ['b', 'b'],
    ],
    'pair-manuscript: Exact namesake pairing',
  );
  eq(
    [r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 0],
    'pair-manuscript: All matches, no remaining',
  );
}

{
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4')],
    [pf('/v/a.zh.md'), pf('/v/a.en.txt')],
  );
  eq(
    r.pairs[0]?.manuscript.fileName,
    'a.en',
    'pair-manuscript: Prefix matching takes the first lexicographic order',
  );
  eq(
    r.unpairedManuscripts.map((s) => s.fileName),
    ['a.zh'],
    'pair-manuscript: Unselected candidate manuscripts are classified as unpaired',
  );
}

{
  // Single video + single manuscript permissive pairing (even with different filenames)
  const r = pairMediaWithManuscripts(
    [pf('/v/lesson.mp4')],
    [pf('/v/notes.txt')],
  );
  eq(
    [
      r.pairs.length,
      r.pairs[0]?.media.fileName,
      r.pairs[0]?.manuscript.fileName,
    ],
    [1, 'lesson', 'notes'],
    'pair-manuscript: single video + Single document tolerance automatic matching',
  );
}

{
  // Multiple videos with only one differently-named manuscript: no random guessing, stays unpaired
  const r = pairMediaWithManuscripts(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/other.txt')],
  );
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 2, 1],
    'pair-manuscript: Multiple videos with different names will not be mixed together',
  );
}

{
  // Non-manuscript files (such as srt) do not participate in manuscript matching
  const r = pairMediaWithManuscripts([pf('/v/a.mp4')], [pf('/v/a.srt')]);
  eq(
    [r.pairs.length, r.unpairedMedia.length, r.unpairedManuscripts.length],
    [0, 1, 1],
    'pair-manuscript: srt Not participating in manuscript matching',
  );
}

// ── pairMediaWithManuscriptsManual ──────────────────────────────────────────

{
  // Manually assign manuscript (when 1 unassigned media and 1 manuscript remain, auto-trigger permissive pairing)
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/s1.txt'), pf('/v/s2.txt')],
    new Map([['/v/a.mp4', '/v/s2.txt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [
      ['a', 's2'],
      ['b', 's1'],
    ],
    'manual-manuscript: Manually assigned documents take effect and individual permissive matches remain',
  );
}

{
  // Manually assign manuscript (when > 1 unassigned media remain, do not randomly pair differently-named ones)
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4'), pf('/v/c.mp4')],
    [pf('/v/s1.txt'), pf('/v/s2.txt'), pf('/v/s3.txt')],
    new Map([['/v/a.mp4', '/v/s2.txt']]),
  );
  eq(
    r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
    [['a', 's2']],
    'manual-manuscript: Do not mix the remaining media with the same name.',
  );
}

{
  // Explicitly disable matching '__none__'
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/a.txt'), pf('/v/b.txt')],
    new Map([['/v/a.mp4', '__none__']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
      r.skippedMedia.map((m) => m.fileName),
    ],
    [[['b', 'b']], ['a']],
    'manual-manuscript: explicit skip __none__ Not participating in matching',
  );
}

{
  // Manually assign an external path not in manuscriptFiles (auto-synthesizes entry)
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4')],
    [],
    new Map([['/v/a.mp4', '/external/path/script.md']]),
  );
  eq(
    [
      r.pairs.length,
      r.pairs[0]?.manuscript.filePath,
      r.pairs[0]?.manuscript.fileName,
    ],
    [1, '/external/path/script.md', 'script'],
    'manual-manuscript: Supports automatic synthesis of document entries using externally specified paths',
  );
}

{
  // 1 remaining media and 1 manuscript triggers single-file permissive pairing (even if total > 1)
  const r = pairMediaWithManuscriptsManual(
    [pf('/v/a.mp4'), pf('/v/b.mp4')],
    [pf('/v/notes.txt')],
    new Map([['/v/a.mp4', '__none__']]),
  );
  eq(
    [
      r.pairs.map((p) => [p.media.fileName, p.manuscript.fileName]),
      r.skippedMedia.map((m) => m.fileName),
    ],
    [[['b', 'notes']], ['a']],
    'manual-manuscript: after skipping or manually binding some media, remaining single media and single manuscript still pair permissively',
  );
}

// ── Summary ────────────────────────────────────────────────────────────────────

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll recipe unit cases passed');
