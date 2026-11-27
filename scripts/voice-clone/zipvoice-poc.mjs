/**
 * Voice cloning Phase 0 PoC: verify zipvoice zero-shot cloning via the tts-worker.js message protocol
 * on the built-in sherpa-onnx native library (v1.13.2):
 *   1. Whether the zipvoice model configuration (encoder/decoder/vocoder) can call createOfflineTts;
 *   2. Whether generationConfig (referenceAudio/referenceText) synthesizes via the WithConfig API;
 *   3. Measured RTF (numSteps=4 vs 8 comparison) -- key data for batch dubbing performance;
 *   4. Actual duration curve of the speed parameter under cloned synthesis (alignment engine tier-1 reliability).
 *
 * model: node_modules/.cache/tts-smoke/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia
 * vocoder: node_modules/.cache/tts-smoke/vocos_24khz.onnx
 * (If missing, download and extract from tts-models / vocoder-models in sherpa-onnx releases)
 *
 * Usage: node scripts/voice-clone/zipvoice-poc.mjs
 */
import path from 'node:path';
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const platformKey = `${process.platform}-${process.arch}`;
const libDir = path.join(
  root,
  'extraResources',
  'sherpa',
  'native',
  platformKey,
);
const workerFile = path.join(
  root,
  'extraResources',
  'sherpa',
  'worker',
  'tts-worker.js',
);

const smokeDir = path.join(root, 'node_modules', '.cache', 'tts-smoke');
const modelDir = path.join(
  smokeDir,
  'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia',
);
const vocoder = path.join(smokeDir, 'vocos_24khz.onnx');

for (const f of [
  path.join(modelDir, 'encoder.int8.onnx'),
  path.join(modelDir, 'decoder.int8.onnx'),
  path.join(modelDir, 'tokens.txt'),
  vocoder,
]) {
  if (!fs.existsSync(f)) {
    console.error(`missing model file: ${f}`);
    process.exit(1);
  }
}

const model = {
  modelType: 'zipvoice',
  encoder: path.join(modelDir, 'encoder.int8.onnx'),
  decoder: path.join(modelDir, 'decoder.int8.onnx'),
  vocoder,
  tokens: path.join(modelDir, 'tokens.txt'),
  dataDir: path.join(modelDir, 'espeak-ng-data'),
  lexicon: path.join(modelDir, 'lexicon.txt'),
  numThreads: 4,
};

// Official bundled reference audio (Lei Jun ~9s) + accurate transcription.
const refWavPath = path.join(modelDir, 'test_wavs', 'leijun-1.wav');
const refText = 'That was thirty-six years ago, 1987. I was admitted to the Computer Science Department of Wuhan University.';

const outDir = path.join(root, 'node_modules', '.cache', 'voice-clone-poc');
fs.mkdirSync(outDir, { recursive: true });

const worker = new Worker(workerFile, {
  env: {
    ...process.env,
    SHERPA_ONNX_LIB_DIR: libDir,
    PATH: `${libDir}${path.delimiter}${process.env.PATH ?? ''}`,
    LD_LIBRARY_PATH: `${libDir}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`,
  },
});

const pending = new Map();
let seq = 0;
worker.on('message', (msg) => {
  if (msg.type === 'ready') {
    pending.get('load')?.resolve(msg);
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.type === 'done') p.resolve(msg);
  else p.reject(new Error(msg.message));
});
worker.on('error', (e) => {
  console.error('worker error:', e);
  process.exit(1);
});

function call(type, payload) {
  const id = type === 'load' ? 'load' : `s${++seq}`;
  const promise = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
  });
  worker.postMessage({ type, id, ...payload });
  return promise;
}

const ZH_TEXT = 'Hello everyone, welcome to this episode. Today we talk about the effects of voice cloning.';
const EN_TEXT = 'Hello everyone, welcome to the show about voice cloning.';

const t0 = Date.now();
await call('load', { model });
console.log(`zipvoice model loaded in ${Date.now() - t0}ms`);

async function synth(label, text, { speed = 1, numSteps = 4 } = {}) {
  const outWavPath = path.join(outDir, `${label}.wav`);
  const t = Date.now();
  const r = await call('synthesize', {
    model,
    text,
    sid: 0,
    speed,
    outWavPath,
    generationConfig: { refWavPath, refText, numSteps },
  });
  const elapsed = Date.now() - t;
  const rtf = elapsed / r.durationMs;
  console.log(
    `${label}: Audio ${(r.durationMs / 1000).toFixed(2)}s synthesis ${(elapsed / 1000).toFixed(2)}s RTF=${rtf.toFixed(2)} sr=${r.sampleRate} → ${path.basename(outWavPath)}`,
  );
  return r;
}

console.log('\n── numSteps quality/Speed trade-off ──');
await synth('zh-steps4', ZH_TEXT, { numSteps: 4 });
await synth('zh-steps4-warm', ZH_TEXT, { numSteps: 4 }); // second run(Cache hot)
await synth('zh-steps8', ZH_TEXT, { numSteps: 8 });
await synth('en-steps4', EN_TEXT, { numSteps: 4 });

console.log('\n── speed Curve(cloning synthesis)──');
let base = 0;
for (const speed of [1.0, 1.15, 1.3, 1.5]) {
  const r = await synth(`zh-speed${speed}`, ZH_TEXT, { speed });
  if (speed === 1.0) base = r.durationMs;
  else if (base) {
    console.log(
      `  speed=${speed} actual ratio=${(r.durationMs / base).toFixed(3)} Theoretical ratio=${(1 / speed).toFixed(3)}`,
    );
  }
}

console.log('\n── short text(Swallowing Risk Check)──');
await synth('zh-short', 'OK.', { numSteps: 4 });

console.log(`\nwav Output directory: ${path.relative(root, outDir)}`);
await worker.terminate();
