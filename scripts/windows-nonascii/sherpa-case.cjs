'use strict';
/**
 * single sherpa-onnx Probe use case（One process per use case，see lib.mjs of runCase）。
 * stdin incoming UTF-8 JSON：{ repoRoot, kind, ... }；The result ends with `RESULT:<json>` print to stdout。
 *
 * kind:
 *  - vad                   Created with the given model path Silero VAD，Feed voice，Count the number of speech segments
 *  - readWave / writeWave  native reading and writing wav
 *  - denoiser              Created with the given model path gtcrn Noise reducer
 *  - worker-detect-speech  to worker_threads run real sherpa-worker.js，send detectSpeech Request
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
  // Native writeWave On failure only returns false、No mistake。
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
