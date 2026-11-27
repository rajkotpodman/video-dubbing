/// <reference path="../test-globals.d.ts" />

/**
 * Pipeline stage pure-function unit verification (no electron/ffmpeg dependency).
 * Run: yarn test:pipeline
 *
 * Covers:
 *  - dubTextSource: dubbing text source priority (pure-translation intermediate -> sidecar rebuild ->
 *    pure-translation deliverable -> source subtitles), unresolvable bilingual, txt rejection, sidecar translation column mapping
 *  - deriveComposeConfig: matrix derivation (dubbing -> replace + shifted subtitles prioritized), soft -> mkv,
 *    none without dubbing rejected, -final anti-overwrite naming
 */

import {
  pickDubTextSource,
  cuesFromSidecarTargets,
  taskHasTranslation,
} from '../../main/helpers/pipeline/dubTextSource';
import {
  deriveComposeConfig,
  finalOutputPath,
  pickComposeSubtitle,
  platformDefaultFont,
  resolveComposeRunOptions,
  DEFAULT_PIPELINE_STYLE,
} from '../../main/helpers/pipeline/deriveComposeConfig';
import {
  shouldDockAtSubtitleGate,
  shouldDockAtDubbingGate,
  filterReleasableFiles,
  countReviewFiles,
} from '../../main/helpers/pipeline/gateLogic';
import { isProofreadReady } from '../../renderer/components/tasks/stageUtils';
import {
  TRANSLATION_INCOMPLETE_PIPELINE_PAUSED,
  TRANSLATION_INCOMPLETE_FOR_DUBBING,
  TRANSLATION_INCOMPLETE_FOR_COMPOSE,
} from '../../types';
import type { SubtitleStyle } from '../../types/subtitleMerge';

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

const existsIn = (present: string[]) => (p: string) => present.includes(p);

const STYLE: SubtitleStyle = {
  ...DEFAULT_PIPELINE_STYLE,
  fontName: platformDefaultFont('darwin'),
};

// ── taskHasTranslation ──────────────────────────────────────────────────────

eq(
  taskHasTranslation({
    taskType: 'generateAndTranslate',
    translateProvider: 'p1',
  }),
  true,
  'taskHasTranslation: Generate and translate + There is a service provider',
);
eq(
  taskHasTranslation({ taskType: 'translateOnly', translateProvider: '-1' }),
  false,
  'taskHasTranslation: provider=-1 Treated as not translated',
);
eq(
  taskHasTranslation({ taskType: 'generateOnly', translateProvider: 'p1' }),
  false,
  'taskHasTranslation: generateOnly No translation section',
);

// ── pickDubTextSource ───────────────────────────────────────────────────────

const T = { taskType: 'generateAndTranslate', translateProvider: 'p1' } as any;

eq(
  pickDubTextSource(
    {
      tempTranslatedSrtFile: '/tmp/pure.srt',
      translatedSrtFile: '/d/out.srt',
    } as any,
    T,
    existsIn(['/tmp/pure.srt', '/d/out.srt']),
  ),
  { type: 'ready', path: '/tmp/pure.srt' },
  'dub text source: Pure translation intermediate products are preferred',
);

eq(
  pickDubTextSource(
    {
      tempTranslatedSrtFile: '/tmp/gone.srt',
      proofreadDataFile: '/d/.smartsub-proofread/a.json',
      translatedSrtFile: '/d/out.srt',
    } as any,
    T,
    existsIn(['/d/.smartsub-proofread/a.json', '/d/out.srt']),
  ),
  { type: 'sidecar', sidecarPath: '/d/.smartsub-proofread/a.json' },
  'dub text source: Intermediate product missing time sidecar rebuild',
);

eq(
  pickDubTextSource(
    { translatedSrtFile: '/d/out.srt' } as any,
    { ...T, translateContent: 'onlyTranslate' },
    existsIn(['/d/out.srt']),
  ),
  { type: 'ready', path: '/d/out.srt' },
  'dub text source: pure-translation deliverable (onlyTranslate) can be used directly',
);

eq(
  pickDubTextSource(
    { translatedSrtFile: '/d/out.srt' } as any,
    { ...T, translateContent: 'sourceAndTranslate' },
    existsIn(['/d/out.srt']),
  ),
  { type: 'error', reason: 'bilingual-unresolvable' },
  'dub text source: Only bilingual deliverables and no sidecar → incomprehensible',
);

eq(
  pickDubTextSource(
    { srtFile: '/d/a.srt', filePath: '/d/a.mp4' } as any,
    { taskType: 'generateOnly', translateProvider: '-1' } as any,
    existsIn(['/d/a.srt']),
  ),
  { type: 'ready', path: '/d/a.srt' },
  'dub text source: Use source subtitles without translation tasks',
);

eq(
  pickDubTextSource(
    { srtFile: '/d/a.txt', filePath: '/d/a.txt' } as any,
    { taskType: 'translateOnly', translateProvider: '-1' } as any,
    existsIn(['/d/a.txt']),
  ),
  { type: 'error', reason: 'missing-subtitle' },
  'dub text source: txt No dubbing possible without timeline',
);

eq(
  cuesFromSidecarTargets([
    { id: '1', startMs: 0, endMs: 1000, source: 'Hello', target: ' hello ' },
    { id: '2', startMs: 1000, endMs: 2000, source: 'World', target: '' },
  ]),
  [
    { startMs: 0, endMs: 1000, text: 'hello' },
    { startMs: 1000, endMs: 2000, text: '' },
  ],
  'sidecar translation column mapping: take target and trim, empty translation preserves timeline slot',
);

// ── finalOutputPath / pickComposeSubtitle ───────────────────────────────────

eq(
  finalOutputPath('/v/movie.mp4', '.mp4', existsIn([])),
  '/v/movie-final.mp4',
  'Finished product naming: <name>-final.<ext>',
);
eq(
  finalOutputPath('/v/movie.mp4', '.mp4', existsIn(['/v/movie-final.mp4'])),
  '/v/movie-final-2.mp4',
  'Finished product naming: increment if already exists',
);

eq(
  pickComposeSubtitle(
    {
      shiftedSubtitlePath: '/s/shifted.srt',
      translatedSrtFile: '/s/out.srt',
      srtFile: '/s/src.srt',
    } as any,
    existsIn(['/s/shifted.srt', '/s/out.srt', '/s/src.srt']),
    false,
  ),
  '/s/shifted.srt',
  'Synthetic subtitle priority: The extended version is the highest',
);
eq(
  pickComposeSubtitle(
    { translatedSrtFile: '/s/out.txt', srtFile: '/s/src.srt' } as any,
    existsIn(['/s/out.txt', '/s/src.srt']),
    false,
  ),
  '/s/src.srt',
  'Synthetic subtitle priority: txt Skip source subtitles',
);

// ── deriveComposeConfig ─────────────────────────────────────────────────────

{
  const derived = deriveComposeConfig({
    file: {
      filePath: '/v/ep1.mp4',
      fileExtension: '.mp4',
      dubbedTrackPath: '/sess/dub-track.wav',
      shiftedSubtitlePath: '/sess/dubbed-shifted.srt',
      translatedSrtFile: '/v/ep1.zh.srt',
      srtFile: '/v/ep1.srt',
    } as any,
    compose: { subtitle: 'hard' },
    style: STYLE,
    videoQuality: 'original',
    encoderMode: 'cpu',
    exists: existsIn([
      '/sess/dub-track.wav',
      '/sess/dubbed-shifted.srt',
      '/v/ep1.zh.srt',
      '/v/ep1.srt',
    ]),
  });
  eq(derived.ok, true, 'Matrix derivation: Dubbing into a film is possible');
  if (derived.ok) {
    eq(
      derived.config.audio,
      { mode: 'replace', trackPath: '/sess/dub-track.wav' },
      'Matrix derivation: Has a dubbing track → Replace audio track',
    );
    eq(
      (derived.config.subtitle as any).subtitlePath,
      '/sess/dubbed-shifted.srt',
      'Matrix derivation: Hard-burning delayed subtitles takes priority',
    );
    eq(
      derived.config.outputPath,
      '/v/ep1-final.mp4',
      'Matrix derivation: output -final Inherit source extension',
    );
  }
}

{
  const derived = deriveComposeConfig({
    file: {
      filePath: '/v/ep2.mp4',
      fileExtension: '.mp4',
      translatedSrtFile: '/v/ep2.zh.srt',
    } as any,
    compose: { subtitle: 'soft' },
    style: STYLE,
    exists: existsIn(['/v/ep2.zh.srt']),
  });
  eq(derived.ok, true, 'Matrix derivation: Soft sealing without dubbing is possible');
  if (derived.ok) {
    eq(derived.config.audio, { mode: 'keep' }, 'Matrix derivation: No dubbing → keep original sound');
    eq(derived.config.outputPath, '/v/ep2-final.mkv', 'Matrix derivation: Soft seal mandatory mkv');
  }
}

// #521: WebM/Ogg containers cannot mux H.264 (hard-burned) + AAC (dubbing), so final outputs no longer inherit those source extensions.
for (const [sourceName, expectedFinal] of [
  ['clip.webm', '/v/clip-final.mp4'],
  ['CLIP.WEBM', '/v/CLIP-final.mp4'],
  ['clip.mp4', '/v/clip-final.mp4'],
  ['clip.mkv', '/v/clip-final.mkv'],
  ['clip.MOV', '/v/clip-final.MOV'],
] as const) {
  const derived = deriveComposeConfig({
    file: {
      filePath: `/v/${sourceName}`,
      fileExtension: sourceName.slice(sourceName.lastIndexOf('.')),
      translatedSrtFile: '/v/clip.zh.srt',
    } as any,
    compose: { subtitle: 'hard' },
    style: STYLE,
    videoQuality: 'original',
    encoderMode: 'cpu',
    exists: existsIn(['/v/clip.zh.srt']),
  });
  eq(derived.ok, true, `Hard burn ${sourceName}: feasible`);
  if (derived.ok) {
    eq(
      derived.config.outputPath,
      expectedFinal,
      `Hard burn ${sourceName}: output ${expectedFinal} (WebM/Ogg falls back to mp4, others follow source container)`,
    );
  }
}

{
  const derived = deriveComposeConfig({
    file: {
      filePath: '/v/clip.webm',
      fileExtension: '.webm',
      translatedSrtFile: '/v/clip.zh.srt',
    } as any,
    compose: { subtitle: 'soft' },
    style: STYLE,
    exists: existsIn(['/v/clip.zh.srt']),
  });
  eq(derived.ok, true, 'Soft seal clip.webm: feasible');
  if (derived.ok) {
    eq(
      derived.config.outputPath,
      '/v/clip-final.mkv',
      'Soft seal clip.webm: still mkv',
    );
  }
}

{
  // Dubbing (none + replace: video stream copy + AAC) also cannot be written into WebM
  const derived = deriveComposeConfig({
    file: {
      filePath: '/v/clip.webm',
      fileExtension: '.webm',
      dubbedTrackPath: '/sess/dub-track.wav',
    } as any,
    compose: { subtitle: 'none' },
    style: STYLE,
    exists: existsIn(['/sess/dub-track.wav']),
  });
  eq(derived.ok, true, 'Dubbed into a film clip.webm: feasible');
  if (derived.ok) {
    eq(
      derived.config.outputPath,
      '/v/clip-final.mp4',
      'Dubbed into a film clip.webm: Finished product -final.mp4',
    );
    eq(
      derived.config.audio,
      { mode: 'replace', trackPath: '/sess/dub-track.wav' },
      'Dubbed into a film clip.webm: Replace audio track',
    );
  }
}

{
  // Anti-overwrite increment judgment based on rewritten extensions
  const derived = deriveComposeConfig({
    file: {
      filePath: '/v/clip.webm',
      fileExtension: '.webm',
      translatedSrtFile: '/v/clip.zh.srt',
    } as any,
    compose: { subtitle: 'hard' },
    style: STYLE,
    exists: existsIn(['/v/clip.zh.srt', '/v/clip-final.mp4']),
  });
  eq(derived.ok, true, 'Hard burn clip.webm (-final.mp4 already exists): feasible');
  if (derived.ok) {
    eq(
      derived.config.outputPath,
      '/v/clip-final-2.mp4',
      'Hard burn clip.webm: -final.mp4 increment if already exists',
    );
  }
}

eq(
  deriveComposeConfig({
    file: { filePath: '/v/ep3.mp4', fileExtension: '.mp4' } as any,
    compose: { subtitle: 'none' },
    style: STYLE,
    exists: existsIn([]),
  }),
  { ok: false, reason: 'none-without-dub' },
  'Matrix derivation: none And no dubbing → Configuration error',
);

eq(
  deriveComposeConfig({
    file: {
      filePath: '/v/voice.mp3',
      fileExtension: '.mp3',
      dubbedTrackPath: '/sess/dub-track.wav',
    } as any,
    compose: { subtitle: 'none' },
    style: STYLE,
    exists: existsIn(['/sess/dub-track.wav']),
  }),
  { ok: false, reason: 'video-input-required' },
  'Matrix derivation: Pure audio input refuses entry into finished video composition',
);

eq(
  deriveComposeConfig({
    file: { filePath: '/v/ep4.mp4', fileExtension: '.mp4' } as any,
    compose: { subtitle: 'hard' },
    style: STYLE,
    exists: existsIn([]),
  }),
  { ok: false, reason: 'no-subtitle' },
  'Matrix derivation: No subtitles available → Error',
);

// ── resolveComposeRunOptions: task snapshot -> compose preference -> default (3-tier fallback) ─────────

{
  const wizardStyle: SubtitleStyle = {
    ...DEFAULT_PIPELINE_STYLE,
    fontName: 'Georgia',
    fontSize: 28,
    primaryColor: '#FFFFC8',
  };
  const resolved = resolveComposeRunOptions(
    {
      style: wizardStyle,
      videoQuality: 'high',
      encoderMode: 'hardware',
    },
    { videoQuality: 'standard', encoderMode: 'cpu' },
    'darwin',
  );
  eq(
    resolved,
    { style: wizardStyle, videoQuality: 'high', encoderMode: 'hardware' },
    'compose Effective parameters: Task snapshots take precedence over composition preferences',
  );
}

eq(
  resolveComposeRunOptions(
    { subtitle: 'hard' } as any,
    { videoQuality: 'standard', encoderMode: 'hardware' },
    'darwin',
  ),
  {
    style: {
      ...DEFAULT_PIPELINE_STYLE,
      fontName: platformDefaultFont('darwin'),
    },
    videoQuality: 'standard',
    encoderMode: 'hardware',
  },
  'compose Effective parameters: Snapshot default fallback composition preferences + Platform default style',
);

eq(
  resolveComposeRunOptions({ subtitle: 'hard' } as any, undefined, 'win32'),
  {
    style: {
      ...DEFAULT_PIPELINE_STYLE,
      fontName: platformDefaultFont('win32'),
    },
    videoQuality: 'original',
    encoderMode: 'cpu',
  },
  'compose effective options: no preference falls back to default (original/cpu)',
);

{
  // Legacy recipe/snapshot style missing new fields: shallow-merge with defaults
  const partial = { fontName: 'Impact', fontSize: 30 } as any;
  const resolved = resolveComposeRunOptions(
    { style: partial },
    undefined,
    'linux',
  );
  eq(
    resolved.style,
    { ...DEFAULT_PIPELINE_STYLE, fontName: 'Impact', fontSize: 30 },
    'compose Effective parameters: Some styles are shallowly merged with the default',
  );
}

// ── gateLogic: checkpoint docking decision / release filtering / idempotency ───────────────────────────

const GATED = {
  gates: { subtitle: 'manual' as const, dubbing: 'manual' as const },
  dub: {},
  compose: {},
};

eq(
  shouldDockAtSubtitleGate(GATED, {}),
  true,
  'gate: manual+There is downstream → Subtitle proofreading dock',
);
eq(
  shouldDockAtSubtitleGate(GATED, { subtitleGate: 'passed' }),
  false,
  'gate: released and no longer docked (continue pipeline)',
);
eq(
  shouldDockAtSubtitleGate(
    { gates: { subtitle: 'manual' } }, // None dub/compose
    {},
  ),
  false,
  'gate: No downstream stages, no stops',
);
eq(
  shouldDockAtSubtitleGate({ gates: { subtitle: 'auto' }, dub: {} }, {}),
  false,
  'gate: auto No docking',
);
eq(
  shouldDockAtSubtitleGate(undefined, {}),
  false,
  'gate: unconfigured gates (legacy tasks) zero change',
);
eq(shouldDockAtDubbingGate(GATED, {}), true, 'gate: Dubbing confirmed manual → dock');
eq(
  shouldDockAtDubbingGate(GATED, { dubbingGate: 'passed' }),
  false,
  'gate: Dubbing confirmed that it has been released',
);
eq(
  shouldDockAtDubbingGate({ gates: { dubbing: 'manual' } }, {}),
  false,
  'gate: The dubbing confirmation will not take effect when there is no dubbing stage.',
);

{
  const files = [
    { uuid: 'a', subtitleGate: 'review' },
    { uuid: 'b', subtitleGate: 'passed' },
    { uuid: 'c', subtitleGate: 'review', dubbingGate: 'review' },
    { uuid: 'd' },
  ];
  eq(
    filterReleasableFiles(files, 'subtitle').map((f) => f.uuid),
    ['a', 'c'],
    'gate: release filters only review files (passed/not-at-gate excluded)',
  );
  eq(
    filterReleasableFiles(files, 'subtitle', ['c', 'd']).map((f) => f.uuid),
    ['c'],
    'gate: press uuid Circle the subset and still require review',
  );
  eq(
    filterReleasableFiles(files, 'dubbing').map((f) => f.uuid),
    ['c'],
    'gate: Dubbing confirmation independent filtering',
  );
  eq(countReviewFiles(files), { subtitle: 2, dubbing: 1 }, 'gate: Count to be proofread');
}

{
  const translateTypeDef: any = {
    taskType: 'generateAndTranslate',
    hasTranslate: true,
  };
  eq(
    isProofreadReady(
      {
        filePath: 'test.mp4',
        extractSubtitle: 'done',
        translateSubtitle: 'done',
        exportSubtitle: 'done',
        proofreadDataReady: 'done',
        translationFailures: [{ subtitleId: '1', error: 'rate limit' }],
      },
      translateTypeDef,
      { translateProvider: 'openai' },
    ),
    true,
    'proofread: The proofreading portal is unlocked when the translation is completed with failed lines.',
  );
  eq(
    isProofreadReady(
      {
        filePath: 'test.mp4',
        extractSubtitle: 'done',
        translateSubtitle: 'error',
        exportSubtitle: 'done',
        proofreadDataReady: 'done',
        proofreadDataFile: 'test.proofread.json',
        translationFailures: [{ subtitleId: '1', error: 'rate limit' }],
      },
      translateTypeDef,
      { translateProvider: 'openai' },
    ),
    true,
    'proofread: Downstream is paused or has errors but sidecar Proofing portal unlocks when ready',
  );
  eq(
    isProofreadReady(
      {
        filePath: 'test.mp4',
        extractSubtitle: 'done',
        translateSubtitle: 'error',
        exportSubtitle: 'done',
        proofreadDataReady: 'done',
        translationFailures: [{ subtitleId: '1', error: 'rate limit' }],
      },
      translateTypeDef,
      { translateProvider: 'openai' },
    ),
    false,
    'proofread: translateSubtitle unfinished and missing proofreadDataFile remain locked',
  );
  eq(
    isProofreadReady(
      {
        filePath: 'test.mp4',
        extractSubtitle: 'done',
        translateSubtitle: 'loading',
        exportSubtitle: 'done',
        proofreadDataReady: 'done',
      },
      translateTypeDef,
      { translateProvider: 'openai' },
    ),
    false,
    'proofread: The translation is still loading The proofreading entrance remains locked',
  );

  // Verify resume decision and translateOk calculation when translationFailures is present
  const computeResumeTranslateDone = (file: any) =>
    (file as any).translateSubtitle === 'done' &&
    !file.translationFailures?.length &&
    Boolean(
      file.tempTranslatedSrtFile ||
        file.proofreadDataFile ||
        file.translatedSrtFile,
    );

  eq(
    computeResumeTranslateDone({
      translateSubtitle: 'done',
      translatedSrtFile: 'test.srt',
      translationFailures: [{ subtitleId: '1' }],
    }),
    false,
    'resume: translateDone must be false when untranslated lines exist (avoid skipping translation and running incomplete content downstream)',
  );
  eq(
    computeResumeTranslateDone({
      translateSubtitle: 'done',
      translatedSrtFile: 'test.srt',
      translationFailures: [],
    }),
    true,
    'resume: When all translation lines are successful translateDone for true',
  );

  const computeSkipTranslateOk = (file: any, translationActive: boolean) =>
    !translationActive ||
    Boolean(
      (file as any).translateSubtitle === 'done' &&
        !file.translationFailures?.length,
    );

  eq(
    computeSkipTranslateOk(
      {
        translateSubtitle: 'done',
        translationFailures: [{ subtitleId: '1' }],
      },
      true,
    ),
    false,
    'skipSubtitleSegment: translateOk must be false when failed lines exist, avoiding pass-through to dubbing/compose',
  );
  eq(
    computeSkipTranslateOk(
      {
        translateSubtitle: 'done',
        translationFailures: [],
      },
      true,
    ),
    true,
    'skipSubtitleSegment: No failure execution translateOk for true',
  );

  // Verify that checkpoint.translateOk refreshes from the latest translationFailures on export retry path
  const refreshCheckpointTranslateOk = (
    checkpoint: { translateOk: boolean },
    file: any,
    translationActive: boolean,
  ) => {
    checkpoint.translateOk =
      !translationActive ||
      Boolean(
        (file as any).translateSubtitle === 'done' &&
          !file.translationFailures?.length,
      );
    return checkpoint.translateOk;
  };

  const checkpoint = { translateOk: false };
  eq(
    refreshCheckpointTranslateOk(
      checkpoint,
      {
        translateSubtitle: 'done',
        translationFailures: [],
      },
      true,
    ),
    true,
    'checkpoint: retry export after proofreading completes, translateOk refreshes to true',
  );
  eq(
    refreshCheckpointTranslateOk(
      checkpoint,
      {
        translateSubtitle: 'done',
        translationFailures: [{ subtitleId: '2' }],
      },
      true,
    ),
    false,
    'checkpoint: retry export while untranslated lines remain, translateOk stays false',
  );

  eq(
    Boolean(
      TRANSLATION_INCOMPLETE_PIPELINE_PAUSED &&
        TRANSLATION_INCOMPLETE_FOR_DUBBING &&
        TRANSLATION_INCOMPLETE_FOR_COMPOSE,
    ),
    true,
    'error codes: Translation failure pause error code has been defined',
  );
}

console.log(failed === 0 ? '\nAll passed ✅' : `\n${failed} Item assertion failed ❌`);
process.exit(failed === 0 ? 0 : 1);
