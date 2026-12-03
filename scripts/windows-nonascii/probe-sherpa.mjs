#!/usr/bin/env node
/**
 * sherpa-onnx Chinese-path probe: reproduction only; it does not assert a root cause.
 *
 * In paths containing a Chinese directory name, test both the sherpa-onnx native
 * interface and the real sherpa-worker.js when opening the bundled VAD model,
 * denoising model, and WAV file. Compare each result with an ASCII path and
 * print whether the control passed, the issue reproduced, or the issue did not
 * reproduce. This is for validating the hypothesis that native libraries use
 * narrow-character APIs and cannot open paths containing Chinese characters.
 *
 * Exit code: return 0 only if the controls fail; otherwise the probe is not reliable.
 * Run `node scripts/fetch-sherpa-native.mjs` first to obtain the native library
 * for the current platform.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NON_ASCII_DIR,
  appendSummary,
  copyInto,
  countLines,
  machineInfo,
  makeSpeechWav,
  prepareWorkDirs,
  repoRoot,
  runCase,
  sampleLines,
  sherpaLibDir,
} from './lib.mjs';

const caseScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'sherpa-case.cjs',
);
const NULL_VAD = /vad is nullptr/i;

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

// fixture:Put one copy of the same batch of documents in ASCII Catalog and Chinese Catalog.
const dirs = prepareWorkDirs('sherpa');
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
const files = {
  ascii: {
    vad: copyInto(dirs.ascii, sources.vad),
    denoise: copyInto(dirs.ascii, sources.denoise),
    speech: makeSpeechWav(path.join(dirs.ascii, 'speech.wav')),
  },
};
files.nonAscii = {
  vad: copyInto(dirs.nonAscii, sources.vad),
  denoise: copyInto(dirs.nonAscii, sources.denoise),
  speech: copyInto(dirs.nonAscii, files.ascii.speech),
};

const resultOf = (r) =>
  r.result && typeof r.result === 'object' ? r.result : {};
const failureText = (r) =>
  resultOf(r).error ||
  r.spawnError ||
  `exit status ${r.status} ${r.signal || ''}`;

function evaluateVad(r) {
  const nullptrLines = countLines(r.stderr, NULL_VAD);
  const res = resultOf(r);
  return {
    works: res.ok === true && nullptrLines === 0 && res.segments > 0,
    bug: nullptrLines > 0,
    detail: res.ok
      ? `segments=${res.segments}, "vad is nullptr" lines=${nullptrLines}`
      : `error=${failureText(r)}`,
  };
}

function evaluateRead(r) {
  const res = resultOf(r);
  return {
    works: res.ok === true,
    bug: res.ok !== true,
    detail: res.ok ? `samples=${res.samples}` : `error=${failureText(r)}`,
  };
}

function evaluateWrite(r) {
  const res = resultOf(r);
  return {
    works: res.ok === true,
    bug: res.returned === false || res.exists === false,
    detail: `writeWave returned ${res.returned}, file exists=${res.exists}, size=${res.size}${
      res.ok ? '' : res.error ? `, error=${res.error}` : ''
    }`,
  };
}

function evaluateDenoiser(r) {
  const res = resultOf(r);
  return {
    works: res.ok === true,
    bug: res.ok !== true,
    detail: res.ok ? 'created' : `error=${failureText(r)}`,
  };
}

function evaluateWorker(r) {
  const nullptrLines = countLines(r.stderr, NULL_VAD);
  const res = resultOf(r);
  return {
    works: res.ok === true && nullptrLines === 0 && res.segments > 0,
    bug: nullptrLines > 0 || res.ok === false,
    detail: res.ok
      ? `done with segments=${res.segments}, "vad is nullptr" lines=${nullptrLines}`
      : `error=${failureText(r)}, "vad is nullptr" lines=${nullptrLines}`,
  };
}

const out = path.join;
const cases = [
  {
    name: 'VAD model, ASCII path',
    control: true,
    evaluate: evaluateVad,
    payload: { kind: 'vad', model: files.ascii.vad, audio: files.ascii.speech },
  },
  {
    name: 'VAD model, non-ASCII path',
    evaluate: evaluateVad,
    payload: {
      kind: 'vad',
      model: files.nonAscii.vad,
      audio: files.ascii.speech,
    },
  },
  {
    name: 'readWave, ASCII path',
    control: true,
    evaluate: evaluateRead,
    payload: { kind: 'readWave', file: files.ascii.speech },
  },
  {
    name: 'readWave, non-ASCII path',
    evaluate: evaluateRead,
    payload: { kind: 'readWave', file: files.nonAscii.speech },
  },
  {
    name: 'writeWave, ASCII path',
    control: true,
    evaluate: evaluateWrite,
    payload: { kind: 'writeWave', file: out(dirs.ascii, 'out.wav') },
  },
  {
    name: 'writeWave, non-ASCII path',
    evaluate: evaluateWrite,
    payload: { kind: 'writeWave', file: out(dirs.nonAscii, 'out.wav') },
  },
  {
    name: 'denoiser model, ASCII path',
    control: true,
    evaluate: evaluateDenoiser,
    payload: { kind: 'denoiser', model: files.ascii.denoise },
  },
  {
    name: 'denoiser model, non-ASCII path',
    evaluate: evaluateDenoiser,
    payload: { kind: 'denoiser', model: files.nonAscii.denoise },
  },
  {
    name: 'sherpa-worker detectSpeech, ASCII paths',
    control: true,
    evaluate: evaluateWorker,
    payload: {
      kind: 'worker-detect-speech',
      model: files.ascii.vad,
      audio: files.ascii.speech,
    },
  },
  {
    name: 'sherpa-worker detectSpeech, non-ASCII VAD model',
    evaluate: evaluateWorker,
    payload: {
      kind: 'worker-detect-speech',
      model: files.nonAscii.vad,
      audio: files.ascii.speech,
    },
  },
  {
    name: 'sherpa-worker detectSpeech, non-ASCII audio',
    evaluate: evaluateWorker,
    payload: {
      kind: 'worker-detect-speech',
      model: files.ascii.vad,
      audio: files.nonAscii.speech,
    },
  },
];

let controlFailed = false;
const rows = [];
for (const c of cases) {
  const r = runCase(caseScript, c.payload, {
    env: { SHERPA_ONNX_LIB_DIR: libDir },
  });
  const e = c.evaluate(r);
  let verdict;
  if (c.control) {
    verdict = e.works ? 'control ok' : 'CONTROL FAILED';
    if (!e.works) controlFailed = true;
  } else {
    verdict = e.works
      ? 'works (bug not reproduced)'
      : e.bug
        ? 'BUG REPRODUCED'
        : 'FAILED (unexpected form)';
  }
  console.log(`\n[${verdict}] ${c.name}\n  ${e.detail}`);
  if (!e.works) {
    for (const line of sampleLines(r.stderr, { exclude: NULL_VAD, limit: 4 })) {
      console.log(`  stderr: ${line}`);
    }
  }
  rows.push({ name: c.name, verdict, detail: e.detail });
}

appendSummary(
  [
    '### sherpa-onnx with a non-ASCII path (probe)',
    '',
    `machine: \`${JSON.stringify(machineInfo())}\``,
    '',
    ...rows.map((r) => `- **${r.verdict}**: ${r.name} (${r.detail})`),
  ].join('\n'),
);

if (controlFailed) {
  console.error(
    '\nA control case failed: the probe itself is not trustworthy.',
  );
  process.exitCode = 1;
}
