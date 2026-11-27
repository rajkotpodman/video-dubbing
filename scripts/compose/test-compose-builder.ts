/**
 * Unit tests for composeCommandBuilder (pure functions, no electron/ffmpeg dependency).
 * Run: yarn test:compose
 *
 * Equivalence contract (matches the per-argument implementation before consolidation):
 * - hard+keep explicitly keeps video/all audio tracks; soft keeps original subtitles and injects new default track
 * - none+replace/mix/addTrack ≡ old audioPipeline's
 *   replaceAudioTrack / duckMixIntoVideo / addAudioTrack
 */

import path from 'node:path';
import {
  buildComposePlan,
  composePlanRequiresMkv,
  type ComposePlanInput,
} from '../../main/helpers/compose/composeCommandBuilder';

let failed = 0;

function assertDeepEqual(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  const ok = a === b;
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : `\n   expected=${b}\n   actual  =${a}`}`,
  );
}

function assertEqual(actual: unknown, expected: unknown, label: string) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : ` | expected=${expected} actual=${actual}`}`,
  );
}

function assertThrows(fn: () => unknown, label: string) {
  try {
    fn();
    failed++;
    console.log(`❌ ${label} | expected to throw`);
  } catch {
    console.log(`✅ ${label}`);
  }
}

/** Throws an error whose message matches: distinguishes "error thrown by new guard" from "unrelated error elsewhere". */
function assertThrowsMatching(
  fn: () => unknown,
  pattern: RegExp,
  label: string,
) {
  try {
    fn();
    failed++;
    console.log(`❌ ${label} | expected to throw`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const ok = pattern.test(message);
    if (!ok) failed++;
    console.log(
      `${ok ? '✅' : '❌'} ${label}${ok ? '' : ` | message=${message}`}`,
    );
  }
}

const VIDEO = '/media/movie.mp4';
const TRACK = '/media/dub.wav';
const SUB = '/media/movie.srt';
const TEMP_TRACK = path.join('/media', '.dub-track-T.m4a');

const HARD = {
  mode: 'hard' as const,
  filter: "ass='/tmp/burn.ass'",
  encoderArgs: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18'],
  needsNv12: false,
};

const HW_HARD = {
  ...HARD,
  encoderArgs: ['-c:v', 'h264_nvenc', '-rc', 'vbr', '-cq', '19', '-b:v', '0'],
  needsNv12: true,
};

/** buildComposePlan appends even width/height crop after subtitle filter (libx264 rejects odd width/height). */
const EVEN = 'crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0';

const DUCK_FILTERS = [
  '[1:a]asplit=2[sc][dub]',
  '[0:a][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=300[bg]',
  '[bg][dub]amix=inputs=2:duration=first:normalize=0[mix]',
];

for (const subtitle of [
  HARD,
  { mode: 'none' as const },
  { mode: 'soft' as const, subtitlePath: SUB },
]) {
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/silent.mkv',
    subtitle,
    audio: { mode: 'mix', trackPath: TRACK },
    hasOriginalAudio: false,
  });
  assertEqual(
    plan.complexFilter,
    undefined,
    `${subtitle.mode}+mix silent source: no missing audio filter input`,
  );
  assertEqual(
    plan.outputOptions.includes('1:a'),
    true,
    `${subtitle.mode}+mix silent source: selected voice track mapped`,
  );
}

// ── hard+keep: explicit audio and video mapping to prevent also selecting original soft subtitles ──────────────────────

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: HARD,
    audio: { mode: 'keep' },
  });
  assertDeepEqual(plan.inputs, [VIDEO], 'hard+keep: Single video input');
  assertEqual(
    plan.videoFilter,
    `ass='/tmp/burn.ass',${EVEN}`,
    'hard+keep: subtitle filter + Even width and height crop',
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:V',
      '-map',
      '0:a?',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      '-y',
    ],
    'hard+keep(mp4): keep all audio tracks, do not mux soft subtitles (includes faststart)',
  );
  assertEqual(plan.prep, undefined, 'hard+keep: No preparatory steps');
}

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mkv',
    subtitle: HARD,
    audio: { mode: 'keep' },
  });
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:V',
      '-map',
      '0:a?',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-c:a',
      'copy',
      '-y',
    ],
    'hard+keep(mkv): non-MP4 container has no faststart',
  );
}

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: HW_HARD,
    audio: { mode: 'keep' },
  });
  assertEqual(
    plan.videoFilter,
    `ass='/tmp/burn.ass',${EVEN},format=nv12`,
    'hard(hardware)+keep: append format=nv12 after even crop',
  );
}

// ── soft subtitles explicit mapping ──────────────────────────────────────────────────────

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mkv',
    subtitle: { mode: 'soft', subtitlePath: SUB },
    audio: { mode: 'keep' },
  });
  assertDeepEqual(plan.inputs, [VIDEO, SUB], 'soft+keep: two inputs (video + subtitle)');
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:v',
      '-map',
      '0:a?',
      '-map',
      '1:s:0',
      '-map',
      '0:s?',
      '-map',
      '0:t?',
      '-c',
      'copy',
      '-c:s:0',
      'srt',
      '-disposition:s:0',
      'default',
      '-y',
    ],
    'soft+keep: new default subtitle + original subtitles/attachments kept, excluding data streams',
  );
  assertEqual(plan.videoFilter, undefined, 'soft+keep: No video filter');
}

// ── Equivalence: none+audio ≡ three old audioPipeline forms ────────────────────────────

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: { mode: 'none' },
    audio: { mode: 'replace', trackPath: TRACK },
  });
  assertDeepEqual(plan.inputs, [VIDEO, TRACK], 'none+replace: video+audio track input');
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '0:s?',
      '-c:v',
      'copy',
      '-c:s',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-y',
    ],
    'none+replace: with the old replaceAudioTrack Consistent parameter by parameter',
  );
}

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: { mode: 'none' },
    audio: { mode: 'mix', trackPath: TRACK },
  });
  assertDeepEqual(
    plan.complexFilter,
    DUCK_FILTERS,
    'none+mix: ducking filter matches old duckMixIntoVideo (default ratio=8)',
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:v',
      '-map',
      '[mix]',
      '-map',
      '0:s?',
      '-c:v',
      'copy',
      '-c:s',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-y',
    ],
    'none+mix: Output options are consistent with the old implementation',
  );
}

{
  const plan = buildComposePlan(
    {
      videoPath: VIDEO,
      outputPath: '/media/out.mkv',
      subtitle: { mode: 'none' },
      audio: { mode: 'addTrack', trackPath: TRACK },
    },
    { tempTag: 'T' },
  );
  assertDeepEqual(
    plan.prep,
    { kind: 'encodeAac', src: TRACK, dst: TEMP_TRACK },
    'none+addTrack: pre-encode aac temp file first (preserves two-step form)',
  );
  assertDeepEqual(
    plan.inputs,
    [VIDEO, TEMP_TRACK],
    'none+addTrack: The main command input is video+pre-programmed aac',
  );
  assertDeepEqual(
    plan.outputOptions,
    ['-map', '0', '-map', '1:a', '-c', 'copy', '-y'],
    'none+addTrack: with the old addAudioTrack Consistent parameter by parameter',
  );
}

// ── New combinations: hard × audio track ─────────────────────────────────────────────────────

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: HARD,
    audio: { mode: 'replace', trackPath: TRACK },
  });
  assertDeepEqual(plan.inputs, [VIDEO, TRACK], 'hard+replace: Two inputs');
  assertEqual(
    plan.videoFilter,
    `ass='/tmp/burn.ass',${EVEN}`,
    'hard+replace: -vf filter',
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:V',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      '-y',
    ],
    'hard+replace: Complete burning and track changing in a single pass',
  );
}

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: HW_HARD,
    audio: { mode: 'mix', trackPath: TRACK, duckRatio: 12 },
  });
  assertEqual(plan.videoFilter, undefined, 'hard+mix: no -vf (merged into complex)');
  assertDeepEqual(
    plan.complexFilter,
    [
      `[0:v]ass='/tmp/burn.ass',${EVEN},format=nv12[vout]`,
      '[1:a]asplit=2[sc][dub]',
      '[0:a][sc]sidechaincompress=threshold=0.03:ratio=12:attack=20:release=300[bg]',
      '[bg][dub]amix=inputs=2:duration=first:normalize=0[mix]',
    ],
    'hard+mix: Video filters incorporated complex Figure + Customize duckRatio',
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '[vout]',
      '-map',
      '[mix]',
      '-c:v',
      'h264_nvenc',
      '-rc',
      'vbr',
      '-cq',
      '19',
      '-b:v',
      '0',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      '-y',
    ],
    'hard+mix: map Label output + Hardware encoding parameters',
  );
}

{
  const plan = buildComposePlan(
    {
      videoPath: VIDEO,
      outputPath: '/media/out.mp4',
      subtitle: HARD,
      audio: { mode: 'addTrack', trackPath: TRACK },
    },
    { tempTag: 'T' },
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:V',
      '-map',
      '0:a?',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      '-y',
    ],
    'hard+addTrack: keep original audio tracks + pre-encoded aac extra track (audio unified copy)',
  );
}

// ── New combinations: soft × audio track ─────────────────────────────────────────────────────

{
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mkv',
    subtitle: { mode: 'soft', subtitlePath: SUB },
    audio: { mode: 'replace', trackPath: TRACK },
  });
  assertDeepEqual(plan.inputs, [VIDEO, TRACK, SUB], 'soft+replace: Three inputs');
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:s:0',
      '-map',
      '0:s?',
      '-map',
      '0:t?',
      '-c',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-c:s:0',
      'srt',
      '-disposition:s:0',
      'default',
      '-y',
    ],
    'soft+replace: Video stream copy + change track + Old and new subtitle tracks',
  );
}

{
  const plan = buildComposePlan(
    {
      videoPath: VIDEO,
      outputPath: '/media/out.mkv',
      subtitle: { mode: 'soft', subtitlePath: SUB },
      audio: { mode: 'addTrack', trackPath: TRACK },
    },
    { tempTag: 'T' },
  );
  assertDeepEqual(
    plan.inputs,
    [VIDEO, TEMP_TRACK, SUB],
    'soft+addTrack: preprogrammed tracks + Subtitle input order',
  );
  assertDeepEqual(
    plan.outputOptions,
    [
      '-map',
      '0:v',
      '-map',
      '0:a?',
      '-map',
      '1:a',
      '-map',
      '2:s:0',
      '-map',
      '0:s?',
      '-map',
      '0:t?',
      '-c',
      'copy',
      '-c:s:0',
      'srt',
      '-disposition:s:0',
      'default',
      '-y',
    ],
    'soft+addTrack: Keep original audio track/subtitles/Accessories + Additional rail + New subtitle track',
  );
}

// ── Constraints and illegal combinations ──────────────────────────────────────────────────────────

assertThrows(
  () =>
    buildComposePlan({
      videoPath: VIDEO,
      outputPath: '/media/out.mp4',
      subtitle: { mode: 'none' },
      audio: { mode: 'keep' },
    }),
  'none+keep: nothing to process, reject',
);

assertEqual(
  composePlanRequiresMkv({
    subtitle: { mode: 'soft' },
    audio: { mode: 'keep' },
  }),
  false,
  'soft support MKV or MP4',
);
for (const mode of ['keep', 'replace', 'mix'] as const) {
  const plan = buildComposePlan({
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: { mode: 'soft', subtitlePath: SUB },
    audio: mode === 'keep' ? { mode } : { mode, trackPath: TRACK },
  });
  assertEqual(
    plan.outputOptions[plan.outputOptions.indexOf('-c:s') + 1],
    'mov_text',
    `MP4 soft+${mode}: mov_text subtitle codec`,
  );
  assertEqual(
    plan.outputOptions.includes('libx264'),
    false,
    `MP4 soft+${mode}: no video encoding`,
  );
  assertEqual(
    plan.outputOptions.includes('+faststart'),
    true,
    `MP4 soft+${mode}: faststart`,
  );
}
assertThrows(
  () =>
    buildComposePlan({
      videoPath: VIDEO,
      outputPath: '/media/out.avi',
      subtitle: { mode: 'soft', subtitlePath: SUB },
      audio: { mode: 'keep' },
    }),
  'soft rejects unsupported containers',
);
{
  const streams = [
    {
      subIndex: 0,
      codec: 'hdmv_pgs_subtitle',
      isText: false,
      isDefault: true,
      isForced: true,
    },
  ];
  const input: ComposePlanInput = {
    videoPath: VIDEO,
    outputPath: '/media/out.mp4',
    subtitle: { mode: 'soft', subtitlePath: SUB },
    audio: { mode: 'keep' },
    embeddedSubtitles: streams,
  };
  assertThrows(
    () => buildComposePlan(input),
    'MP4 rejects bitmap subtitles with MKV guidance',
  );
  const plan = buildComposePlan({ ...input, outputPath: '/media/out.mkv' });
  assertEqual(
    plan.outputOptions[plan.outputOptions.indexOf('-c:s:0') + 1],
    'srt',
    'MKV encodes only the injected track',
  );
  assertEqual(
    plan.outputOptions.includes('-c:s'),
    false,
    'MKV existing bitmap/text tracks are copied',
  );
  assertEqual(
    plan.outputOptions[plan.outputOptions.indexOf('-disposition:s:1') + 1],
    '-default',
    'original default flag removed without removing forced',
  );
}
assertEqual(
  composePlanRequiresMkv({
    subtitle: { mode: 'hard' },
    audio: { mode: 'addTrack' },
  }),
  true,
  'addTrack need mkv',
);
assertEqual(
  composePlanRequiresMkv({
    subtitle: { mode: 'hard' },
    audio: { mode: 'replace' },
  }),
  false,
  'hard+replace Not mandatory mkv',
);

// ── #521: WebM/Ogg containers cannot write the compose engine's H.264/AAC output, rejected at build time ─────────

for (const outputPath of [
  '/media/out.webm',
  '/media/OUT.WEBM',
  '/media/out.ogv',
  '/media/out.ogg',
]) {
  for (const [label, subtitle, audio] of [
    ['hard+keep', HARD, { mode: 'keep' }],
    ['hard+replace', HARD, { mode: 'replace', trackPath: TRACK }],
    ['hard+mix', HARD, { mode: 'mix', trackPath: TRACK }],
    ['hard+addTrack', HARD, { mode: 'addTrack', trackPath: TRACK }],
    ['none+replace', { mode: 'none' }, { mode: 'replace', trackPath: TRACK }],
    ['none+mix', { mode: 'none' }, { mode: 'mix', trackPath: TRACK }],
    ['none+addTrack', { mode: 'none' }, { mode: 'addTrack', trackPath: TRACK }],
  ] as const) {
    assertThrowsMatching(
      () => buildComposePlan({ videoPath: VIDEO, outputPath, subtitle, audio }),
      /WebM\/Ogg/,
      `${label}: ${outputPath} rejected (WebM/Ogg cannot write H.264/AAC)`,
    );
  }
}
assertThrows(
  () =>
    buildComposePlan({
      videoPath: VIDEO,
      outputPath: '/media/out.webm',
      subtitle: { mode: 'soft', subtitlePath: SUB },
      audio: { mode: 'keep' },
    }),
  'soft: .webm Still rejected by soft subtitle container rules',
);

// ── #521: audio rules for hard+keep — WebM/Ogg source written to MP4-family output transcodes audio to AAC only ───────────

function hardKeepAudioArgs(
  videoPath: string,
  outputPath: string,
  subtitle: typeof HARD = HARD,
): string[] {
  const { outputOptions } = buildComposePlan({
    videoPath,
    outputPath,
    subtitle,
    audio: { mode: 'keep' },
  });
  const index = outputOptions.indexOf('-c:a');
  return outputOptions.slice(
    index,
    outputOptions[index + 1] === 'aac' ? index + 4 : index + 2,
  );
}

for (const [source, output] of [
  ['/media/clip.webm', '/media/clip_subtitled.mp4'],
  ['/media/clip.WEBM', '/media/clip_subtitled.MP4'],
  ['/media/clip.webm', '/media/clip_subtitled.mov'],
  ['/media/clip.webm', '/media/clip_subtitled.m4v'],
  ['/media/clip.ogv', '/media/clip_subtitled.mp4'],
  ['/media/clip.ogg', '/media/clip_subtitled.mp4'],
]) {
  assertDeepEqual(
    hardKeepAudioArgs(source, output),
    ['-c:a', 'aac', '-b:a', '192k'],
    `hard+keep ${source.split('.').pop()}→${output.split('.').pop()}: Opus/Vorbis turn AAC 192k`,
  );
}
assertDeepEqual(
  hardKeepAudioArgs('/media/clip.webm', '/media/clip_subtitled.mp4', HW_HARD),
  ['-c:a', 'aac', '-b:a', '192k'],
  'hard(Hardware)+keep webm→mp4: AAC Rules are encoder independent',
);
for (const [source, output] of [
  // User manually chooses .mkv: Matroska accepts Opus/Vorbis, keep direct copy
  ['/media/clip.webm', '/media/clip_subtitled.mkv'],
  ['/media/clip.mp4', '/media/clip_subtitled.mp4'],
  ['/media/clip.mkv', '/media/clip_subtitled.mp4'],
  ['/media/clip.mov', '/media/clip_subtitled.mp4'],
  ['/media/clip.avi', '/media/clip_subtitled.avi'],
]) {
  assertDeepEqual(
    hardKeepAudioArgs(source, output),
    ['-c:a', 'copy'],
    `hard+keep ${source.split('.').pop()}→${output.split('.').pop()}: keep -c:a copy (existing behavior)`,
  );
}
assertDeepEqual(
  buildComposePlan({
    videoPath: '/media/clip.webm',
    outputPath: '/media/clip_subtitled.mp4',
    subtitle: HARD,
    audio: { mode: 'keep' },
  }).outputOptions,
  [
    '-map',
    '0:V',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '18',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-y',
  ],
  'hard+keep webm→mp4: full arguments (libx264 + AAC + faststart)',
);
assertEqual(
  buildComposePlan({
    videoPath: '/media/clip.webm',
    outputPath: '/media/clip_subtitled.mkv',
    subtitle: HARD,
    audio: { mode: 'keep' },
  }).outputOptions.includes('-movflags'),
  false,
  'hard+keep webm→mkv: non-MP4 container has no faststart',
);

// ── MP4 with cover art (attached pic): hard burn only re-encodes real video stream ────────────────

/** Extracts all `-map` targets, such as ['0:V', '0:a?', '1:a']. */
function mapTargets(outputOptions: string[]): string[] {
  return outputOptions.flatMap((option, index) =>
    option === '-map' ? [outputOptions[index + 1]] : [],
  );
}

// yt-dlp --embed-thumbnail and YoutubeDownloader embed a `Video: mjpeg … (attached pic)` cover stream in MP4.
// Hard burn routes every mapped video stream through the subtitle filter to libx264: `-map 0:v` would also map the cover,
// causing MP4 header write failure (`Could not find tag for codec h264 in stream #1`), leaving only "Conversion failed!" in the old UI.
// `0:V` (uppercase) matches only real video streams. Soft mux / no subtitles use -c copy, which leaves the cover intact, so they still use 0:v (see cases above).
for (const [label, audio] of [
  ['keep', { mode: 'keep' }],
  ['replace', { mode: 'replace', trackPath: TRACK }],
  ['addTrack', { mode: 'addTrack', trackPath: TRACK }],
] as const) {
  const { outputOptions } = buildComposePlan(
    { videoPath: VIDEO, outputPath: '/media/out.mp4', subtitle: HARD, audio },
    { tempTag: 'T' },
  );
  const targets = mapTargets(outputOptions);
  assertEqual(
    targets.includes('0:V'),
    true,
    `hard+${label}: map only real video stream (-map 0:V), cover art not fed to libx264`,
  );
  assertEqual(
    targets.includes('0:v'),
    false,
    `hard+${label}: does not map 0:v (would re-encode attached pic too)`,
  );
}

// ── Hard-burned output width and height must be even ──────────────────────────────────────────────────

// libx264 under yuv420p rejects odd width/height: `[libx264] width not divisible by 2 (853x480)`.
// Sources like VP9/AV1/MPEG-4 can have odd resolutions, leaving only "Conversion failed!" in the old UI.
// Appending crop after the subtitle filter rounds width and height down to even numbers (drops the extra 1 pixel on the right/bottom, no scaling or black bars;
// no-op when already even); subtitles are still rendered against the original frame with positions unchanged.
// Hardware encoders keep format=nv12 at the end of the chain, so they also receive even dimensions.
// Soft mux / no subtitles use -c copy and have no filter chain.

/** Extracts the filter chain applied to video in plan (-vf, or first line of complex graph in hard+mix). */
function videoChain(plan: ReturnType<typeof buildComposePlan>): string {
  if (plan.videoFilter !== undefined) return plan.videoFilter;
  const line = plan.complexFilter?.[0] ?? '';
  return line.replace(/^\[0:v\]/, '').replace(/\[vout\]$/, '');
}

for (const [encoder, subtitle] of [
  ['cpu', HARD],
  ['hw', HW_HARD],
] as const) {
  for (const audio of [
    { mode: 'keep' },
    { mode: 'replace', trackPath: TRACK },
    { mode: 'addTrack', trackPath: TRACK },
    { mode: 'mix', trackPath: TRACK },
  ] as const) {
    const plan = buildComposePlan(
      { videoPath: VIDEO, outputPath: '/media/out.mp4', subtitle, audio },
      { tempTag: 'T' },
    );
    assertEqual(
      videoChain(plan),
      `ass='/tmp/burn.ass',${EVEN}${subtitle.needsNv12 ? ',format=nv12' : ''}`,
      `hard(${encoder})+${audio.mode}: subtitle filter → Even width and height crop${subtitle.needsNv12 ? ' → format=nv12' : ''}`,
    );
  }
}

for (const subtitle of [
  { mode: 'none' },
  { mode: 'soft', subtitlePath: SUB },
] as const) {
  for (const audio of [
    { mode: 'keep' },
    { mode: 'replace', trackPath: TRACK },
    { mode: 'addTrack', trackPath: TRACK },
    { mode: 'mix', trackPath: TRACK },
  ] as const) {
    // none+keep has nothing to do; the builder rejects it directly (see case above).
    if (subtitle.mode === 'none' && audio.mode === 'keep') continue;
    const plan = buildComposePlan(
      { videoPath: VIDEO, outputPath: '/media/out.mkv', subtitle, audio },
      { tempTag: 'T' },
    );
    assertEqual(
      /crop=/.test(JSON.stringify(plan)),
      false,
      `${subtitle.mode}+${audio.mode}: stream-copy path does not insert even crop (no video re-encode)`,
    );
  }
}

console.log(failed === 0 ? '\nAll passed ✅' : `\n${failed} assertion(s) failed ❌`);
process.exit(failed === 0 ? 0 : 1);
