'use strict';
/**
 * Single sherpa-onnx probe case (one process per case; see runCase in lib.mjs).
 * stdin receives UTF-8 JSON: { repoRoot, kind, ... }. The result is printed to
 * stdout with `RESULT:<json>` at the end.
 *
 * kind:
 *  - vad                   Create a Silero VAD from the supplied model path,
 *                          process speech, and count the speech segments.
 *  - readWave / writeWave  Native WAV reading and writing.
 *  - denoiser              Create a gtcrn denoiser from the supplied model path.
 *  - worker-detect-speech  Run the real sherpa-worker.js in worker_threads and
 *                          send a detectSpeech request.
 */
const fs = require('node:fs');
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

function runReadWave(sherpa) {
  const wave = sherpa.readWave(payload.file, false);
  return {
    ok: true,
    samples: wave.samples.length,
    sampleRate: wave.sampleRate,
  };
}

function runWriteWave(sherpa) {
  const samples = new Float32Array(SAMPLE_RATE);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.sin(i / 20) * 0.3;
  }
  // Native writeWave On failure only returns false,No mistake.
  const returned = sherpa.writeWave(payload.file, {
    samples,
    sampleRate: SAMPLE_RATE,
  });
  const exists = fs.existsSync(payload.file);
  return {
    ok: returned === true && exists,
    returned,
    exists,
    size: exists ? fs.statSync(payload.file).size : 0,
  };
}

async function main() {
  if (payload.kind === 'worker-detect-speech') {
    const r = await runWorker(
      payload.repoRoot,
      detectSpeechRequest(payload.audio, payload.model),
    );
    emit(
      r.ok
        ? { ok: true, segments: (r.message.segments || []).length }
        : { ok: false, error: r.error },
    );
    return;
  }
  const sherpa = loadSherpa(payload.repoRoot);
  const runners = {
    vad: () => runVad(sherpa, payload.model, payload.audio),
    readWave: () => runReadWave(sherpa),
    writeWave: () => runWriteWave(sherpa),
    denoiser: () => {
      createDenoiser(sherpa, payload.model);
      return { ok: true };
    },
  };
  const run = runners[payload.kind];
  if (!run) throw new Error(`unknown kind: ${payload.kind}`);
  emit(run());
}

main().catch((e) => emit({ ok: false, error: message(e) }));
