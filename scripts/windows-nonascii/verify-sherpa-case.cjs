'use strict';
/**
 * Single sherpa-onnx fix verification case (one process per case; see `runCase` in lib.mjs).
 * stdin receives UTF-8 JSON: `{ repoRoot, kind, ... }`; the result is printed to stdout as `RESULT:<json>`.
 *
 * Unlike the probe (`sherpa-case.cjs`), this runs the actual app implementation instead of reproducing the native library defects:
 *  - `nativeSafePath.ts`: stages bundled VAD / denoiser models to a pure ASCII directory (done in `SherpaFunasrRuntime`
 *    before passing paths to the worker);
 *  - `wav-io.js`: redirects `readWave` / `writeWave` inside the worker to JS read/write for non-ASCII paths.
 *
 * kind:
 *  - staged-vad           Stage VAD model, create VAD with the staged path, and count speech segments (using an ASCII audio path)
 *  - staged-denoiser      Stage denoiser model and create a denoiser with the staged path
 *  - wav-roundtrip        Read/write WAV via `wav-io` on a non-ASCII path and compare against native implementation on an ASCII path
 *  - worker-detect-speech Stage VAD model + run real `sherpa-worker.js` `detectSpeech` on non-ASCII audio
 *  - worker-denoise       Stage denoiser model + run real `sherpa-worker.js` reading/writing WAV on non-ASCII paths
 */
const fs = require('node:fs');
const path = require('node:path');
const { requireRepoTs } = require('./ts-require.cjs');
const {
  SAMPLE_RATE,
  createDenoiser,
  detectSpeechRequest,
  emit,
  loadSherpa,
  message,
  readPayload,
  runVad,
  runWorker,
} = require('./sherpa-common.cjs');

const payload = readPayload();
const { ensureNativeSafeModelPath, hasNonAscii } = requireRepoTs(
  'main/helpers/sherpaOnnx/nativeSafePath.ts',
);
const wavIo = require(
  path.join(
    payload.repoRoot,
    'extraResources',
    'sherpa',
    'worker',
    'wav-io.js',
  ),
);

function sameBytes(a, b) {
  return Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
}

function maxAbsDiff(a, b) {
  if (a.length !== b.length) return Infinity;
  let max = 0;
  for (let i = 0; i < a.length; i += 1) {
    max = Math.max(max, Math.abs(a[i] - b[i]));
  }
  return max;
}

/** Staging of bundled models before `SherpaFunasrRuntime` passes them to the worker, plus basic assertions on staging results. */
function stage(model) {
  const logs = [];
  const options = {
    userDataDir: payload.userDataDir,
    log: (text, level) => logs.push(`${level}: ${text}`),
  };
  const staged = ensureNativeSafeModelPath(model, options);
  return {
    staged,
    unchanged: staged === model,
    stagedAscii: !hasNonAscii(staged),
    identical: staged === model ? null : sameBytes(staged, model),
    logs,
  };
}

function sine(seconds) {
  const samples = new Float32Array(Math.round(SAMPLE_RATE * seconds));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.sin(i / 20) * 0.3;
  }
  return samples;
}

function runWavRoundtrip(sherpa) {
  const wave = { samples: sine(1), sampleRate: SAMPLE_RATE };
  // Write the same data to a non-ASCII path (uses JS encoding on Windows) and an ASCII path (uses native encoding)
  wavIo.writeWave(sherpa, payload.nonAsciiOut, wave);
  wavIo.writeWave(sherpa, payload.asciiOut, wave);
  const backNonAscii = wavIo.readWave(sherpa, payload.nonAsciiOut, false);
  const backAscii = sherpa.readWave(payload.asciiOut, false);
  const speechNonAscii = wavIo.readWave(sherpa, payload.speechNonAscii, false);
  const speechAscii = sherpa.readWave(payload.speechAscii, false);

  // Writing to a nonexistent directory must throw an exception instead of silently returning false like the original writeWave
  let loudError = null;
  try {
    wavIo.writeWave(
      sherpa,
      path.join(path.dirname(payload.nonAsciiOut), 'no-such-dir', 'x.wav'),
      wave,
    );
  } catch (e) {
    loudError = message(e);
  }

  return {
    ok: true,
    bytesIdentical: sameBytes(payload.nonAsciiOut, payload.asciiOut),
    fileSize: fs.statSync(payload.nonAsciiOut).size,
    roundTripSamples: [backNonAscii.samples.length, backAscii.samples.length],
    roundTripMaxDiff: maxAbsDiff(backNonAscii.samples, backAscii.samples),
    roundTripSampleRate: backNonAscii.sampleRate,
    speechSamples: [speechNonAscii.samples.length, speechAscii.samples.length],
    speechMaxDiff: maxAbsDiff(speechNonAscii.samples, speechAscii.samples),
    loudError,
  };
}

async function runWorkerDetectSpeech() {
  const st = stage(payload.model);
  const r = await runWorker(
    payload.repoRoot,
    detectSpeechRequest(payload.audio, st.staged),
  );
  return r.ok
    ? { ok: true, ...st, segments: (r.message.segments || []).length }
    : { ok: false, ...st, error: r.error };
}

async function runWorkerDenoise() {
  const st = stage(payload.model);
  const r = await runWorker(payload.repoRoot, {
    type: 'denoise',
    id: 'verify',
    audioFile: payload.audio,
    denoiseModel: st.staged,
    outFile: payload.outFile,
  });
  if (!r.ok) return { ok: false, ...st, error: r.error };
  const exists = fs.existsSync(payload.outFile);
  const sherpa = loadSherpa(payload.repoRoot);
  let samples = 0;
  if (exists) {
    samples = wavIo.readWave(sherpa, payload.outFile, false).samples.length;
  }
  return {
    ok: exists && samples > 0,
    ...st,
    exists,
    samples,
    sampleRate: r.message.sampleRate,
  };
}

async function main() {
  switch (payload.kind) {
    case 'staged-vad': {
      const st = stage(payload.model);
      const sherpa = loadSherpa(payload.repoRoot);
      emit({ ...st, ...runVad(sherpa, st.staged, payload.audio) });
      return;
    }
    case 'staged-denoiser': {
      const st = stage(payload.model);
      createDenoiser(loadSherpa(payload.repoRoot), st.staged);
      emit({ ok: true, ...st });
      return;
    }
    case 'wav-roundtrip':
      emit(runWavRoundtrip(loadSherpa(payload.repoRoot)));
      return;
    case 'worker-detect-speech':
      emit(await runWorkerDetectSpeech());
      return;
    case 'worker-denoise':
      emit(await runWorkerDenoise());
      return;
    default:
      throw new Error(`unknown kind: ${payload.kind}`);
  }
}

main().catch((e) => emit({ ok: false, error: message(e) }));
