#!/usr/bin/env node
/**
 * sherpa-onnx non-ASCII path fix verification (assertions).
 *
 * The probe (`probe-sherpa.mjs`) showed the native library fails to open paths containing Chinese characters;
 * verify here that the app workarounds take effect in the same environment:
 *  - Bundled VAD / denoiser models work normally after being staged to a pure ASCII directory (no more `vad is nullptr`);
 *  - Worker WAV read/write on non-ASCII paths falls back to JS and produces byte-identical output to the native implementation on ASCII paths;
 *  - Real `sherpa-worker.js` detects the exact same speech segments with "staged VAD model + non-ASCII audio" as the all-ASCII control;
 *  - Failed WAV writes throw an exception instead of silently returning `false`.
 *
 * On Windows, assert that staging and JS fallback actually occurred; on other platforms (where the native library
 * can open the original paths), only verify consistent behavior so it is easy to run locally.
 * Exit code: non-zero if any assertion fails.
 * Run `node scripts/fetch-sherpa-native.mjs` first to fetch the native library for the current platform.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NON_ASCII_DIR,
  appendSummary,
  copyInto,
  countLines,
  createChecks,
  machineInfo,
  makeSpeechWav,
  makeLongAudioDir,
  prepareWorkDirs,
  repoRoot,
  runCase,
  sherpaLibDir,
} from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const probeCase = path.join(here, 'sherpa-case.cjs');
const verifyCase = path.join(here, 'verify-sherpa-case.cjs');
const NULL_VAD = /vad is nullptr/i;
const isWindows = process.platform === 'win32';

console.log(`machine: ${JSON.stringify(machineInfo())}`);
console.log(`non-ASCII directory name: ${NON_ASCII_DIR}`);
const libDir = sherpaLibDir();
console.log(`SHERPA_ONNX_LIB_DIR: ${libDir}`);
if (!fs.existsSync(path.join(libDir, 'sherpa-onnx.node'))) {
  console.error(
    'sherpa-onnx.node not found: run `node scripts/fetch-sherpa-native.mjs` first',
  );
  process.exit(1);
}

const dirs = prepareWorkDirs('sherpa-verify');
const sources = {
  vad: path.join(
    repoRoot,
    'extraResources',
    'sherpa',
    'vad',
    'silero_vad.onnx',
  ),
  denoise: path.join(
    repoRoot,
    'extraResources',
    'sherpa',
    'denoise',
    'gtcrn_simple.onnx',
  ),
};
const ascii = {
  vad: copyInto(dirs.ascii, sources.vad),
  denoise: copyInto(dirs.ascii, sources.denoise),
  speech: makeSpeechWav(path.join(dirs.ascii, 'speech.wav')),
};
const nonAscii = {
  vad: copyInto(dirs.nonAscii, sources.vad),
  denoise: copyInto(dirs.nonAscii, sources.denoise),
  speech: copyInto(dirs.nonAscii, ascii.speech),
};

const env = { SHERPA_ONNX_LIB_DIR: libDir };
const run = (script, payload) => runCase(script, payload, { env });
const resultOf = (r) =>
  r.result && typeof r.result === 'object' ? r.result : {};
const failureText = (r) =>
  resultOf(r).error ||
  r.spawnError ||
  `exit status ${r.status} ${r.signal || ''}`;
/** Only attach the reason if it fails so passing assertions remain on one line. */
const whyNot = (r) => (resultOf(r).ok === true ? '' : failureText(r));

const checks = createChecks();
const { check } = checks;

/** Staging result: on Windows the path must be replaced with an exact copy at a pure ASCII path; on other platforms keep the original path. */
function checkStaging(label, res) {
  if (isWindows) {
    check(
      `${label}: bundled model is staged to an ASCII path`,
      res.unchanged === false && res.stagedAscii === true,
      `staged=${res.staged}`,
    );
    check(
      `${label}: the staged copy is byte-identical to the source`,
      res.identical === true,
    );
  } else {
    check(
      `${label}: nothing to stage off Windows (path unchanged)`,
      res.unchanged === true,
    );
  }
}

console.log('\n--- controls (ASCII paths) ---');
const controlVad = run(probeCase, {
  kind: 'vad',
  model: ascii.vad,
  audio: ascii.speech,
});
const controlSegments = resultOf(controlVad).segments;
check(
  'control: VAD finds speech with ASCII paths',
  resultOf(controlVad).ok === true && controlSegments > 0,
  `segments=${controlSegments}`,
);
const controlWorker = run(probeCase, {
  kind: 'worker-detect-speech',
  model: ascii.vad,
  audio: ascii.speech,
});
const controlWorkerSegments = resultOf(controlWorker).segments;
check(
  'control: sherpa-worker detectSpeech works with ASCII paths',
  resultOf(controlWorker).ok === true && controlWorkerSegments > 0,
  `segments=${controlWorkerSegments}`,
);

console.log('\n--- staged VAD model ---');
{
  const r = run(verifyCase, {
    kind: 'staged-vad',
    model: nonAscii.vad,
    audio: ascii.speech,
    userDataDir: dirs.nonAscii,
  });
  const res = resultOf(r);
  check('staged VAD: case completed', res.ok === true, whyNot(r));
  checkStaging('staged VAD', res);
  check(
    'staged VAD: finds the same speech segments as the ASCII control',
    res.segments === controlSegments,
    `segments=${res.segments}, control=${controlSegments}`,
  );
  check(
    'staged VAD: no "vad is nullptr" on stderr',
    countLines(r.stderr, NULL_VAD) === 0,
    `lines=${countLines(r.stderr, NULL_VAD)}`,
  );
}

console.log('\n--- staged denoiser model ---');
{
  const r = run(verifyCase, {
    kind: 'staged-denoiser',
    model: nonAscii.denoise,
    userDataDir: dirs.nonAscii,
  });
  const res = resultOf(r);
  check('staged denoiser: model loads', res.ok === true, whyNot(r));
  checkStaging('staged denoiser', res);
}

console.log('\n--- wav read / write on a non-ASCII path ---');
{
  const r = run(verifyCase, {
    kind: 'wav-roundtrip',
    nonAsciiOut: path.join(dirs.nonAscii, 'out.wav'),
    asciiOut: path.join(dirs.ascii, 'out.wav'),
    speechNonAscii: nonAscii.speech,
    speechAscii: ascii.speech,
  });
  const res = resultOf(r);
  check('wav-io: case completed', res.ok === true, whyNot(r));
  check(
    'wav-io: the file written on the non-ASCII path is byte-identical to the native writer output',
    res.bytesIdentical === true,
    `size=${res.fileSize}`,
  );
  check(
    'wav-io: reading it back matches the native reader exactly',
    Array.isArray(res.roundTripSamples) &&
      res.roundTripSamples[0] === res.roundTripSamples[1] &&
      res.roundTripSamples[0] > 0 &&
      res.roundTripMaxDiff === 0 &&
      res.roundTripSampleRate === 16000,
    `samples=${JSON.stringify(res.roundTripSamples)}, maxDiff=${res.roundTripMaxDiff}`,
  );
  check(
    'wav-io: reading real speech on the non-ASCII path matches the native reader on the ASCII copy',
    Array.isArray(res.speechSamples) &&
      res.speechSamples[0] === res.speechSamples[1] &&
      res.speechSamples[0] > 0 &&
      res.speechMaxDiff === 0,
    `samples=${JSON.stringify(res.speechSamples)}, maxDiff=${res.speechMaxDiff}`,
  );
  check(
    'wav-io: a failed write is an exception, not a silent false',
    typeof res.loudError === 'string' && /Failed to write/.test(res.loudError),
    `error=${res.loudError}`,
  );
}

console.log('\n--- real sherpa-worker.js ---');
{
  const r = run(verifyCase, {
    kind: 'worker-detect-speech',
    model: nonAscii.vad,
    audio: nonAscii.speech,
    userDataDir: dirs.nonAscii,
  });
  const res = resultOf(r);
  check(
    'worker detectSpeech: staged VAD + non-ASCII audio completes',
    res.ok === true,
    whyNot(r),
  );
  checkStaging('worker detectSpeech', res);
  check(
    'worker detectSpeech: same speech segments as the all-ASCII control',
    res.segments === controlWorkerSegments,
    `segments=${res.segments}, control=${controlWorkerSegments}`,
  );
  check(
    'worker detectSpeech: no "vad is nullptr" on stderr',
    countLines(r.stderr, NULL_VAD) === 0,
    `lines=${countLines(r.stderr, NULL_VAD)}`,
  );
}
{
  const r = run(verifyCase, {
    kind: 'worker-denoise',
    model: nonAscii.denoise,
    audio: nonAscii.speech,
    outFile: path.join(dirs.nonAscii, 'denoised.wav'),
    userDataDir: dirs.nonAscii,
  });
  const res = resultOf(r);
  check(
    'worker denoise: staged model, reads and writes wav on non-ASCII paths',
    res.ok === true,
    res.ok === true
      ? `samples=${res.samples}, sampleRate=${res.sampleRate}`
      : failureText(r),
  );
}

// #573: task attempts can exceed MAX_PATH even with ordinary ASCII usernames.
const longDir = makeLongAudioDir(dirs.ascii);
const longSpeech = copyInto(longDir, ascii.speech, 'tempAudioFile.wav');
{
  const r = run(verifyCase, {
    kind: 'wav-roundtrip',
    nonAsciiOut: path.join(longDir, 'out.wav'),
    asciiOut: path.join(dirs.ascii, 'long-control.wav'),
    speechNonAscii: longSpeech,
    speechAscii: ascii.speech,
  });
  const res = resultOf(r);
  check(
    'long ASCII path: WAV read/write matches native short-path output',
    res.ok === true &&
      res.bytesIdentical === true &&
      res.roundTripMaxDiff === 0 &&
      res.speechMaxDiff === 0,
    whyNot(r),
  );
}
{
  const r = run(verifyCase, {
    kind: 'worker-detect-speech',
    model: ascii.vad,
    audio: longSpeech,
    userDataDir: dirs.ascii,
  });
  const res = resultOf(r);
  check(
    'long ASCII path: real sherpa worker finds the same speech segments',
    res.ok === true && res.segments === controlWorkerSegments,
    whyNot(r),
  );
}
{
  const r = run(verifyCase, {
    kind: 'worker-denoise',
    model: ascii.denoise,
    audio: longSpeech,
    outFile: path.join(longDir, 'denoised.wav'),
    userDataDir: dirs.ascii,
  });
  check(
    'long ASCII path: real sherpa worker reads and writes denoised audio',
    resultOf(r).ok === true,
    whyNot(r),
  );
}

appendSummary(
  [
    '### sherpa-onnx fix verification (non-ASCII and long paths)',
    '',
    `machine: \`${JSON.stringify(machineInfo())}\``,
    '',
    ...checks.rows.map(
      (row) =>
        `- ${row.ok ? 'PASS' : '**FAIL**'}: ${row.name}${row.detail ? ` (${row.detail})` : ''}`,
    ),
  ].join('\n'),
);

if (checks.failed > 0) {
  console.error(`\n${checks.failed} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${checks.rows.length} checks passed`);
}
