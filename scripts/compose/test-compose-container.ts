import assert from 'node:assert/strict';
import {
  assertComposeOutputWritable,
  isComposeContainerWritable,
  sourceAudioNeedsAac,
  writableComposeExtension,
} from '../../types/composeContainer';
import {
  summarizeFfmpegFailure,
  withFfmpegFailureReason,
} from '../../main/helpers/compose/ffmpegFailure';
import * as failures from './ffmpeg-failure-fixtures';

/**
 * #521: Every compose engine path writes H.264 (hard-burn re-encode) or AAC (dubbed audio replace/mix),
 * while WebM/Ogg muxers only accept VP8/VP9/AV1 + Vorbis/Opus (verified with ffmpeg 6.0).
 * Container writability is a pure function shared between the main process (queue, command builder, default path) and the renderer.
 *
 * For the same issue users could only see "Conversion failed!": fluent-ffmpeg's err.message dropped
 * the actual reason lines prefixed with `[xxx @ 0x…]`. The second half verifies failure-reason extraction against real stderr captures.
 */

// ── isComposeContainerWritable: blocklist only includes containers verified to reject H.264 ────────────

for (const extension of ['.webm', '.WEBM', '.WebM', '.ogv', '.ogg', '.OGG']) {
  assert.equal(
    isComposeContainerWritable(extension),
    false,
    `${extension} cannot hold H.264/AAC`,
  );
}
for (const extension of [
  '.mp4',
  '.MP4',
  '.mkv',
  '.mov',
  '.m4v',
  '.avi',
  '.flv',
  '.ts',
  '.mts',
  '.m2ts',
  '.3gp',
  '.wmv',
  '.asf',
  '.vob',
  '.rm',
  '.rmvb',
  '',
]) {
  assert.equal(
    isComposeContainerWritable(extension),
    true,
    `${extension || '(none)'} keeps its existing behaviour`,
  );
}
// The caller may pass it directly without the dot.
assert.equal(isComposeContainerWritable('webm'), false);
assert.equal(isComposeContainerWritable('mp4'), true);

// ── writableComposeExtension: returns writable extensions as-is (preserving case), falls back to .mp4 otherwise ─────

for (const [input, expected] of [
  ['.webm', '.mp4'],
  ['.WEBM', '.mp4'],
  ['.ogv', '.mp4'],
  ['.ogg', '.mp4'],
  ['.mp4', '.mp4'],
  ['.MP4', '.MP4'],
  ['.mkv', '.mkv'],
  ['.MKV', '.MKV'],
  ['.mov', '.mov'],
  ['.avi', '.avi'],
  ['', ''],
] as const) {
  assert.equal(
    writableComposeExtension(input),
    expected,
    `${input || '(none)'} -> ${expected || '(none)'}`,
  );
}

// ── assertComposeOutputWritable: rejects at engine entry, error message offers actionable fixes ──

for (const rejected of [
  '/v/clip_subtitled.webm',
  'C:\\Videos\\SmartSub\\clip_subtitled.webm',
  '/v/CLIP.WEBM',
  '/v/a.ogv',
  '/v/a.ogg',
]) {
  assert.throws(
    () => assertComposeOutputWritable(rejected),
    (error: unknown) =>
      error instanceof Error &&
      /WebM\/Ogg/.test(error.message) &&
      /\.mp4/.test(error.message) &&
      /\.mkv/.test(error.message),
    `${rejected} must be rejected with guidance`,
  );
}
assert.throws(
  () => assertComposeOutputWritable('/v/clip_subtitled.webm'),
  /"\.webm"/,
  'the message names the offending extension',
);
for (const accepted of [
  '/v/out.mp4',
  '/v/out.mkv',
  '/v/out.MOV',
  '/v/no-extension',
  // Check only the final filename: .webm in a directory name is not the container
  'C:\\a.webm\\out.mp4',
  '/v/dir.webm/out.mkv',
  '/v/dir.webm/no-extension',
]) {
  assert.doesNotThrow(
    () => assertComposeOutputWritable(accepted),
    `${accepted} is writable`,
  );
}

// ── sourceAudioNeedsAac: only WebM/Ogg source -> MP4-family output needs audio transcoded to AAC ────────

for (const [source, output, expected] of [
  ['.webm', '.mp4', true],
  ['.WEBM', '.MP4', true],
  ['.webm', '.mov', true],
  ['.webm', '.m4v', true],
  ['.ogv', '.mp4', true],
  ['.ogg', '.mp4', true],
  // User manually chooses .mkv: Matroska accepts Opus/Vorbis, keep direct copy
  ['.webm', '.mkv', false],
  // The remaining combinations remain the same -c:a copy
  ['.mp4', '.mp4', false],
  ['.mkv', '.mp4', false],
  ['.mov', '.mp4', false],
  ['.avi', '.mp4', false],
  ['.mp4', '.mkv', false],
  ['', '.mp4', false],
] as const) {
  assert.equal(
    sourceAudioNeedsAac(source, output),
    expected,
    `${source || '(none)'} -> ${output}: AAC=${expected}`,
  );
}

// ── summarizeFfmpegFailure: extract failure reason from real stderr ──────────────────────
// Fixtures are actual fluent-ffmpeg outputs from ffmpeg 6.0 (scripts/compose/ffmpeg-failure-fixtures.ts):
// containing version banner, indented input metadata, `@ 0x…` addresses, trailing Qavg info lines after failure, and "Conversion failed!".

const WEBM_MUXER_REJECTION =
  '[webm] Only VP8 or VP9 or AV1 video and Vorbis or Opus audio and WebVTT subtitles are supported for WebM.';
const WEBM_HEADER_FAILURE =
  '[out#0/webm] Could not write header (incorrect codec parameters ?): Invalid argument';

for (const [label, fixture, expected] of [
  [
    '#521 original: H.264 burn into .webm',
    failures.WEBM_H264_BURN,
    [
      WEBM_MUXER_REJECTION,
      WEBM_HEADER_FAILURE,
      '[vost#0:0/libx264] Error initializing output stream:',
    ],
  ],
  [
    'dubbing export (video copy + AAC) into .webm; trailing Qavg line is not part of the reason',
    failures.DUBBING_REPLACE_WEBM,
    [
      WEBM_MUXER_REJECTION,
      WEBM_HEADER_FAILURE,
      '[aost#0:1/aac] Error initializing output stream:',
    ],
  ],
  [
    'odd-width yuv420p: the screenshot-identical "Conversion failed!" has a different cause',
    failures.ODD_WIDTH_H264,
    [
      '[libx264] width not divisible by 2 (853x480)',
      '[vost#0:0/libx264] Error initializing output stream: Error while opening encoder for output stream #0:0 - maybe incorrect parameters such as bit_rate, rate, width or height',
    ],
  ],
  [
    'missing .ass: the root cause is the top of a six-line cascade, followed by Qavg/queue chatter',
    failures.BAD_ASS_PATH,
    [
      '[Parsed_ass_0] ass_read_file(/tmp/smartsub-521/missing.ass): fopen failed',
      "[Parsed_ass_0] Could not create a libass track when reading file '/tmp/smartsub-521/missing.ass'",
      '[AVFilterGraph] Error initializing filters',
      'Error reinitializing filters!',
      'Failed to inject frame into filter network: Invalid argument',
      'Error while processing the decoded data for stream #0:0',
    ],
  ],
  [
    'unknown encoder (fluent-ffmpeg left the message empty)',
    failures.UNKNOWN_ENCODER,
    ["[vost#0:0] Unknown encoder 'h264_nvenc'"],
  ],
  [
    'missing output directory (a cause line without a [ prefix)',
    failures.OUTPUT_DIR_MISSING,
    ['/tmp/smartsub-521/no-such-dir/out5.mp4: No such file or directory'],
  ],
  [
    'corrupt input: the keyword-less "low score" info line is not part of the reason',
    failures.CORRUPT_INPUT,
    [
      '[mov,mp4,m4a,3gp,3g2,mj2] moov atom not found',
      '/tmp/smartsub-521/garbage.mp4: Invalid data found when processing input',
    ],
  ],
  [
    'no keyword in the cause line; the indented title metadata ("Error budget review - failed rollout") is not picked',
    failures.NO_STREAMS,
    ['[out#0/mp4] Output file does not contain any stream'],
  ],
  [
    'write fails mid-encode (exit code 224): libass/CoreText chatter splits the cause and x264 statistics follow it',
    failures.BROKEN_PIPE_AMID_CHATTER,
    [
      'av_interleaved_write_frame(): Broken pipe',
      '[out#0/mpegts] Error muxing a packet',
      '[out#0/mpegts] Error writing trailer: Broken pipe',
    ],
  ],
] as const) {
  assert.equal(
    summarizeFfmpegFailure(fixture.stderr),
    expected.join('\n'),
    label,
  );
}

// Summary excludes wrapper lines like "Conversion failed!" and `0x…` addresses
for (const fixture of Object.values(failures)) {
  const summary = summarizeFfmpegFailure(fixture.stderr);
  assert.doesNotMatch(summary, /Conversion failed/);
  assert.doesNotMatch(summary, /0x[0-9a-f]{6,}/i);
  assert.notEqual(summary, '', 'every real failure yields a reason');
}

// there is no reason to report for empty input or input with only packaging lines
for (const empty of [undefined, null, '', '   \n\n  ']) {
  assert.equal(summarizeFfmpegFailure(empty), '', `${String(empty)} -> ''`);
}
assert.equal(summarizeFfmpegFailure('Conversion failed!\n'), '');
assert.equal(
  summarizeFfmpegFailure(
    'Fontconfig error: Cannot load default config file: No such file: (null)\nConversion failed!',
  ),
  '',
  'fontconfig noise is not a failure reason',
);

// Windows: CRLF line endings, addresses without 0x prefix
assert.equal(
  summarizeFfmpegFailure(
    [
      'ffmpeg version 6.0 Copyright (c) 2000-2023 the FFmpeg developers',
      '[libx264 @ 000001F2A3B4C5D6] width not divisible by 2 (853x480)',
      '[vost#0:0/libx264 @ 000001F2A3B4D010] Error initializing output stream: Error while opening encoder',
      'Conversion failed!',
    ].join('\r\n'),
  ),
  [
    '[libx264] width not divisible by 2 (853x480)',
    '[vost#0:0/libx264] Error initializing output stream: Error while opening encoder',
  ].join('\n'),
  'CRLF output and 0x-less addresses (Windows)',
);

// ffmpeg overwrites progress lines with bare CR: progress and immediately following reason line must be separated
assert.equal(
  summarizeFfmpegFailure(
    'frame=  100 fps= 50 q=28.0 size=     256kB time=00:00:04.00 bitrate= 524.3kbits/s speed=2.0x    \r[libx264 @ 0x5581a1b2c3d0] width not divisible by 2 (853x480)\nConversion failed!',
  ),
  '[libx264] width not divisible by 2 (853x480)',
  'a progress line overwritten with a bare CR does not swallow the reason',
);

// the noise line between reasons is not truncated
assert.equal(
  summarizeFfmpegFailure(
    [
      '[mp4 @ 0x5581a1b2c3d0] Could not write header (incorrect codec parameters ?): Invalid argument',
      'Fontconfig error: Cannot load default config file: No such file: (null)',
      '[vost#0:0 @ 0x5581a1b2c4e0] Error initializing output stream:',
      'Conversion failed!',
    ].join('\n'),
  ),
  [
    '[mp4] Could not write header (incorrect codec parameters ?): Invalid argument',
    '[vost#0:0] Error initializing output stream:',
  ].join('\n'),
  'noise lines inside the cluster are skipped, not treated as its end',
);

// Lines after a keyword-less line are encoder wrap-up Qavg/queue info lines: fallback shows only the reason itself
assert.equal(
  summarizeFfmpegFailure(
    [
      '[mp4 @ 0x5581a1b2c3d0] Too many packets buffered for output stream 0:1.',
      '[aac @ 0x5581a1b2c4e0] Qavg: 103.618',
      '[aac @ 0x5581a1b2c4e0] 2 frames left in the queue on closing',
      'Conversion failed!',
    ].join('\n'),
  ),
  '[mp4] Too many packets buffered for output stream 0:1.',
  'encoder wrap-up lines are not part of the fallback',
);

// Newer ffmpeg prints "Task finished with error code" / "Terminating thread" after each failed thread;
// they contain the word "error" but are only wrappers: must not truncate when sandwiched between reason lines, and must not be used as the reason
assert.equal(
  summarizeFfmpegFailure(
    [
      '[libx264 @ 0x5581a1b2c3d0] width not divisible by 2 (853x480)',
      '[vost#0:0/libx264 @ 0x5581a1b2c4e0] [enc:libx264 @ 0x5581a1b2c5f0] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.',
      '[vf#0:0 @ 0x5581a1b2c610] Error sending frames to consumers: Invalid argument',
      '[vf#0:0 @ 0x5581a1b2c610] Task finished with error code: -22 (Invalid argument)',
      '[vf#0:0 @ 0x5581a1b2c610] Terminating thread with return code -22 (Invalid argument)',
      '[vost#0:0/libx264 @ 0x5581a1b2c4e0] Could not open encoder before EOF',
      '[vost#0:0/libx264 @ 0x5581a1b2c4e0] Task finished with error code: -22 (Invalid argument)',
      '[vost#0:0/libx264 @ 0x5581a1b2c4e0] Terminating thread with return code -22 (Invalid argument)',
      '[out#0/mp4 @ 0x5581a1b2c720] Nothing was written into output file, because at least one of its streams received no packets.',
      'frame=    0 fps=0.0 q=0.0 Lsize=       0kB time=N/A bitrate=N/A speed=N/A    ',
      'Conversion failed!',
    ].join('\n'),
  ),
  [
    '[libx264] width not divisible by 2 (853x480)',
    '[vost#0:0/libx264] [enc:libx264] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.',
    '[vf#0:0] Error sending frames to consumers: Invalid argument',
    '[vost#0:0/libx264] Could not open encoder before EOF',
  ].join('\n'),
  'newer ffmpeg task-wrapper lines and the progress line are skipped',
);

// After x264 fails, it prints a dozen lines of closing statistics (real output from the broken pipe above): do not treat them as reasons during fallback
assert.equal(
  summarizeFfmpegFailure(
    [
      '[mp4 @ 0x5581a1b2c3d0] Too many packets buffered for output stream 0:1.',
      '[libx264 @ 0x11d6052a0] frame I:1     Avg QP:16.00  size: 59837',
      '[libx264 @ 0x11d6052a0] frame P:15    Avg QP:12.27  size: 45720',
      '[libx264 @ 0x11d6052a0] mb I  I16..4: 100.0%  0.0%  0.0%',
      '[libx264 @ 0x11d6052a0] mb P  I16..4:  6.5%  0.0%  0.0%  P16..4: 11.9%  0.0%  0.0%  0.0%  0.0%    skip:81.6%',
      '[libx264 @ 0x11d6052a0] final ratefactor: 17.47',
      '[libx264 @ 0x11d6052a0] coded y,uvDC,uvAC intra: 7.3% 9.1% 8.5% inter: 7.7% 11.2% 10.0%',
      '[libx264 @ 0x11d6052a0] i16 v,h,dc,p: 91%  5%  3%  1%',
      '[libx264 @ 0x11d6052a0] kb/s:11184.61',
      'Conversion failed!',
    ].join('\n'),
  ),
  '[mp4] Too many packets buffered for output stream 0:1.',
  'x264 statistics are status chatter, not the reason',
);

// Reason lines are often just OS strerror text or `av_xxx(): <strerror>` (strerror wording may not be in the keyword list).
// Preceded by a few lines of neutral info: if the cause is not recognized, fallback would include those info lines instead of just the cause itself
for (const cause of [
  'av_interleaved_write_frame(): Resource temporarily unavailable',
  'av_interleaved_write_frame(): Broken pipe',
  'pipe:1: Broken pipe',
  '/v/out.mp4: Permission denied',
  '/v/out.mp4: No space left on device',
  '/v/out.mp4: Read-only file system',
  '/v/out.mp4: Is a directory',
  '/v/out.mp4/clip.mp4: Not a directory',
  '/v/out.mp4: Input/output error',
  '/v/in.mp4: Operation not permitted',
  '/v/out.mp4: File exists',
  '/v/in.mp4: Too many open files',
  '/v/out.mp4: Disk quota exceeded',
  '/v/in.mp4: Bad file descriptor',
  'tcp://host:1935: Connection refused',
  'tcp://host:1935: Connection reset by peer',
  'tcp://host:1935: Connection timed out',
]) {
  assert.equal(
    summarizeFfmpegFailure(
      [
        '[mpegts @ 0x5581a1b2c3d0] muxer info 1',
        '[mpegts @ 0x5581a1b2c3d0] muxer info 2',
        '[mpegts @ 0x5581a1b2c3d0] muxer info 3',
        cause,
        'Conversion failed!',
      ].join('\n'),
    ),
    cause,
    `${cause} is recognised as the reason`,
  );
}

// When the reason is followed by a few neutral lines (neither noise nor keywords), the reason remains trustworthy
assert.equal(
  summarizeFfmpegFailure(
    [
      '[mp4 @ 0x5581a1b2c3d0] Could not write header (incorrect codec parameters ?): Invalid argument',
      ...Array.from(
        { length: 6 },
        (_, i) => `[mpegts @ 0x5581a1b2c4e0] muxer info ${i}`,
      ),
      'Conversion failed!',
    ].join('\n'),
  ),
  '[mp4] Could not write header (incorrect codec parameters ?): Invalid argument',
  'a handful of neutral lines after the reason do not demote it',
);

// Repeated "Error opening font" printed by libass on macOS is a benign warning (falls back to another font later), not a failure reason
assert.equal(
  summarizeFfmpegFailure(
    [
      "[Parsed_subtitles_0 @ 0x147004400] Error opening font: '/System/Library/PrivateFrameworks/FontServices.framework/Resources/Reserved/PingFangUI.ttc', 0",
      "[Parsed_subtitles_0 @ 0x147004400] Error opening font: '/System/Library/PrivateFrameworks/FontServices.framework/Resources/Reserved/PingFangUI.ttc', 0",
      '[mp4 @ 0x5581a1b2c3d0] Too many packets buffered for output stream 0:1.',
      'Conversion failed!',
    ].join('\n'),
  ),
  '[mp4] Too many packets buffered for output stream 0:1.',
  'benign libass font warnings are not the reason',
);

// Failure reasons appear near the end of output: if a large block of output follows the last keyword line, it is unrelated to this failure,
// and must not hide the real reason that has no keywords
{
  const summary = summarizeFfmpegFailure(
    [
      '[h264 @ 0x7f8a1c004a00] error while decoding MB 12 34, bytestream -5',
      ...Array.from(
        { length: 25 },
        (_, i) => `[mpegts @ 0x7f8a1c0b0000] muxer stat line ${i}`,
      ),
      '[mp4 @ 0x7f8a1c0c0000] Too many packets buffered for output stream 0:1.',
      'Conversion failed!',
    ].join('\n'),
  );
  assert.match(summary, /Too many packets buffered for output stream 0:1\./);
  assert.doesNotMatch(summary, /decoding MB/);
}

// Consecutive warning storms keep only the last 8 lines, and identical lines (ignoring different addresses) collapse into one
{
  const storm = summarizeFfmpegFailure(
    [
      ...Array.from(
        { length: 30 },
        (_, i) =>
          `[h264 @ 0x7f8a1c004a00] error while decoding MB ${i} 5, bytestream -5`,
      ),
      'av_interleaved_write_frame(): No space left on device',
      'Error writing trailer of /v/out.mp4: No space left on device',
      'Conversion failed!',
    ].join('\n'),
  ).split('\n');
  assert.equal(storm.length, 8);
  assert.equal(
    storm[0],
    '[h264] error while decoding MB 24 5, bytestream -5',
    'the latest lines are kept',
  );
  assert.equal(
    storm.at(-1),
    'Error writing trailer of /v/out.mp4: No space left on device',
  );
}
assert.equal(
  summarizeFfmpegFailure(
    [
      '[h264 @ 0x5581a1b2c3d0] Invalid data found when processing input',
      '[h264 @ 0x5581a1b2c3e0] Invalid data found when processing input',
      '[h264 @ 0x5581a1b2c3f0] Invalid data found when processing input',
    ].join('\n'),
  ),
  '[h264] Invalid data found when processing input',
  'consecutive duplicates are collapsed',
);

// Overlong lines are truncated so the UI does not overflow
{
  const [line] = summarizeFfmpegFailure(
    `Error: ${'a'.repeat(1000)}\nConversion failed!`,
  ).split('\n');
  assert.ok(line.length <= 400, `clamped to 400 chars, got ${line.length}`);
  assert.ok(line.endsWith('…'));
}

// ── withFfmpegFailureReason: only rewrites errors like "ffmpeg exited with code N" ──────

{
  const original = new Error(failures.WEBM_H264_BURN.message);
  const rewritten = withFfmpegFailureReason(
    original,
    failures.WEBM_H264_BURN.stderr,
  );
  assert.equal(
    rewritten.message,
    [
      'ffmpeg exited with code 1: ' + WEBM_MUXER_REJECTION,
      WEBM_HEADER_FAILURE,
      '[vost#0:0/libx264] Error initializing output stream:',
    ].join('\n'),
    'the #521 screenshot message now names the WebM muxer rejection',
  );
  assert.equal(
    rewritten.cause,
    original,
    'the original error is kept as cause',
  );
}
for (const fixture of [failures.UNKNOWN_ENCODER, failures.NO_STREAMS]) {
  assert.equal(fixture.message, 'ffmpeg exited with code 1: ');
  assert.match(
    withFfmpegFailureReason(new Error(fixture.message), fixture.stderr).message,
    /^ffmpeg exited with code 1: \[\S+\] \S/,
    'an empty "exited with code 1: " gets its reason',
  );
}
{
  const fixture = failures.BROKEN_PIPE_AMID_CHATTER;
  assert.equal(
    withFfmpegFailureReason(new Error(fixture.message), fixture.stderr).message,
    [
      'ffmpeg exited with code 224: av_interleaved_write_frame(): Broken pipe',
      '[out#0/mpegts] Error muxing a packet',
      '[out#0/mpegts] Error writing trailer: Broken pipe',
    ].join('\n'),
    'exit codes other than 1 are rewritten too',
  );
}
assert.equal(
  withFfmpegFailureReason(
    new Error('ffmpeg exited with code 3221225477: '),
    '[libx264 @ 0x5581a1b2c3d0] width not divisible by 2 (853x480)',
  ).message,
  'ffmpeg exited with code 3221225477: [libx264] width not divisible by 2 (853x480)',
  'large (Windows) exit codes keep their number',
);
assert.equal(
  withFfmpegFailureReason(
    new Error('ffmpeg exited with code -1073741819: '),
    'Unknown encoder x',
  ).message,
  'ffmpeg exited with code -1073741819: Unknown encoder x',
  'negative exit codes keep their number',
);

// Other errors (killed by signal, startup failure, cancelled) or outputs with no usable reason: return the same object unchanged
for (const [error, stderr] of [
  [new Error('ffmpeg was killed with signal SIGKILL'), '[x @ 0x1] Error y'],
  [new Error('spawn ffmpeg ENOENT'), '[x @ 0x1] Error y'],
  [new Error('MERGE_CANCELLED'), '[x @ 0x1] Error y'],
  [new Error('ffmpeg exited with code 1: Conversion failed!\n'), undefined],
  [new Error('ffmpeg exited with code 1: Conversion failed!\n'), null],
  [new Error('ffmpeg exited with code 1: Conversion failed!\n'), ''],
  [
    new Error('ffmpeg exited with code 1: Conversion failed!\n'),
    'Conversion failed!\n',
  ],
] as const) {
  assert.equal(withFfmpegFailureReason(error, stderr), error);
}

console.log(
  JSON.stringify({
    checks:
      'writable-container table (webm/ogv/ogg denied, case-insensitive, others untouched), .mp4 fallback preserving case, engine-entry rejection message with remediation, directory names ignored, WebM/Ogg-to-MP4-family AAC rule, ffmpeg failure reason extracted from nine real ffmpeg 6.0 stderr captures (webm muxer, odd width, cascade, empty message, keyword-less cause, indented metadata, write failure amid libass/CoreText chatter) plus noise/CR/CRLF/trailing-distance/cap/dedupe/clamp edges and exit-code error rewriting',
  }),
);
