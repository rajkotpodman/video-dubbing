#!/usr/bin/env node
/**
 * Built-in whisper.cpp non-ASCII path fix verification (assertions).
 *
 * The probe (`probe-whisper.mjs`) proved the addon cannot read audio paths containing Chinese characters on Windows
 * (only prints `failed to read audio file` and "succeeds" with 0 segments); verify the app workaround here:
 * through `withNativeSafeAudioInput` (the same wrapper layer as `addonLoader.ts`), non-ASCII audio paths are
 * replaced with a PCM buffer, transcription matches the ASCII path in text and segment count, and the addon
 * no longer reports unreadable audio.
 *
 * On Windows, assert that buffered input was actually used; on other platforms (where native decoding works
 * directly), assert that the original path is kept while results still match the control so it is easy to run
 * locally. Exit code: non-zero if any assertion fails.
 *
 * Environment variables: WHISPER_MODEL (required, ggml model file, e.g. ggml-tiny.bin),
 * WHISPER_ADDON (optional, defaults to extraResources/addons/addon.node).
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
} from './lib.mjs';

const verifyCase = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'verify-whisper-case.cjs',
);
const addon =
  process.env.WHISPER_ADDON ||
  path.join(repoRoot, 'extraResources', 'addons', 'addon.node');
const modelSource = process.env.WHISPER_MODEL;
const isWindows = process.platform === 'win32';

console.log(`machine: ${JSON.stringify(machineInfo())}`);
console.log(`non-ASCII directory name: ${NON_ASCII_DIR}`);
console.log(`addon: ${addon}`);
if (!fs.existsSync(addon)) {
  console.error(
    'whisper addon not found: run `node scripts/fetch-whisper-addon.mjs` first',
  );
  process.exit(1);
}
if (!modelSource || !fs.existsSync(modelSource)) {
  console.error('set WHISPER_MODEL to an existing ggml model file');
  process.exit(1);
}

const dirs = prepareWorkDirs('whisper-verify');
const model = copyInto(dirs.ascii, modelSource, 'ggml-model.bin');
const vadModel = copyInto(
  dirs.ascii,
  path.join(repoRoot, 'extraResources', 'ggml-silero-v6.2.0.bin'),
);
const speechAscii = makeSpeechWav(path.join(dirs.ascii, 'speech.wav'));
const speechNonAscii = copyInto(dirs.nonAscii, speechAscii);

const FAILED_READ = /failed to read audio file/i;
const resultOf = (r) =>
  r.result && typeof r.result === 'object' ? r.result : {};
const failureText = (r) =>
  resultOf(r).error ||
  r.spawnError ||
  `exit status ${r.status} ${r.signal || ''}`;
const runWhisper = (audio) =>
  runCase(verifyCase, { addon, model, vadModel, audio }, { timeoutMs: 600000 });

const checks = createChecks();
const { check } = checks;

const control = runWhisper(speechAscii);
const controlRes = resultOf(control);
check(
  'control: transcribes the ASCII-path audio',
  controlRes.ok === true && controlRes.segments > 0 && controlRes.text,
  controlRes.ok
    ? `segments=${controlRes.segments}, text="${String(controlRes.text).slice(0, 80)}"`
    : failureText(control),
);
check(
  'control: ASCII path is passed to the addon untouched',
  controlRes.usedPcm === false,
);

const fixed = runWhisper(speechNonAscii);
const fixedRes = resultOf(fixed);
check(
  'non-ASCII audio path: transcription completes',
  fixedRes.ok === true,
  fixedRes.ok === true ? '' : failureText(fixed),
);
if (isWindows) {
  check(
    'non-ASCII audio path: handed to the addon as a PCM buffer',
    fixedRes.usedPcm === true,
    (fixedRes.logs || []).join(' | '),
  );
} else {
  check(
    'non-ASCII audio path: nothing to adapt off Windows (path passed untouched)',
    fixedRes.usedPcm === false,
  );
}
check(
  'non-ASCII audio path: the addon does not report an unreadable audio file',
  countLines(fixed.stderr, FAILED_READ) === 0,
  `"failed to read audio file" lines=${countLines(fixed.stderr, FAILED_READ)}`,
);
check(
  'non-ASCII audio path: same segment count as the ASCII control',
  fixedRes.segments === controlRes.segments && fixedRes.segments > 0,
  `segments=${fixedRes.segments}, control=${controlRes.segments}`,
);
check(
  'non-ASCII audio path: same text as the ASCII control',
  typeof fixedRes.text === 'string' && fixedRes.text === controlRes.text,
  `text="${String(fixedRes.text).slice(0, 80)}"`,
);

const longSpeech = copyInto(
  makeLongAudioDir(dirs.ascii),
  speechAscii,
  'tempAudioFile.wav',
);
const longResult = runWhisper(longSpeech);
const longRes = resultOf(longResult);
check(
  'long ASCII audio path: transcription matches the short-path control',
  longRes.ok === true &&
    longRes.segments === controlRes.segments &&
    longRes.segments > 0 &&
    longRes.text === controlRes.text,
  longRes.ok === true
    ? `path length=${longSpeech.length}`
    : failureText(longResult),
);
check(
  'long ASCII audio path: uses PCM input only on Windows',
  longRes.usedPcm === isWindows,
);
check(
  'long ASCII audio path: no unreadable-audio error',
  countLines(longResult.stderr, FAILED_READ) === 0,
);

appendSummary(
  [
    '### whisper.cpp fix verification (non-ASCII and long audio paths)',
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
