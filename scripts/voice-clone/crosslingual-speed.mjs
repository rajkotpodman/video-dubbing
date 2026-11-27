/**
 * Cross-lingual cloning speed compensation coefficient calibration: English reference + Chinese text, scan speed < 1
 * to find a compensation value whose duration is close to the "Chinese reference baseline (8.8s)".
 * Usage: node scripts/voice-clone/crosslingual-speed.mjs
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const platformKey = `${process.platform}-${process.arch}`;
const libDir = path.join(root, 'extraResources/sherpa/native', platformKey);
const workerFile = path.join(
  root,
  'extraResources/sherpa/worker/tts-worker.js',
);
const smokeDir = path.join(root, 'node_modules/.cache/tts-smoke');
const modelDir = path.join(
  smokeDir,
  'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia',
);
const outDir = path.join(root, 'node_modules/.cache/voice-clone-poc');

const model = {
  modelType: 'zipvoice',
  encoder: path.join(modelDir, 'encoder.int8.onnx'),
  decoder: path.join(modelDir, 'decoder.int8.onnx'),
  vocoder: path.join(smokeDir, 'vocos_24khz.onnx'),
  tokens: path.join(modelDir, 'tokens.txt'),
  dataDir: path.join(modelDir, 'espeak-ng-data'),
  lexicon: path.join(modelDir, 'lexicon.txt'),
  numThreads: 4,
};
const REF_EN = {
  wav: path.join(outDir, 'demo-ref-en.wav'),
  text: "I'm going to talk to you about some stuff that's in this book of mine that I hope will resonate with other things",
};
const ZH_TEXT =
  'I want to talk to you about something in my book, I hope this can resonate with the other things you have heard, i will try.';
const EN_SHORT = 'But I want to start with what I call the official dogma.';
const REF_ZH = {
  wav: path.join(modelDir, 'test_wavs', 'leijun-1.wav'),
  text: 'That was thirty-six years ago, 1987. I was admitted to the Computer Science Department of Wuhan University.',
};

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
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  msg.type === 'done' ? p.resolve(msg) : p.reject(new Error(msg.message));
});
worker.on('error', (e) => {
  console.error(e);
  process.exit(1);
});
function synth(payload) {
  const id = `s${++seq}`;
  const promise = new Promise((res, rej) =>
    pending.set(id, { resolve: res, reject: rej }),
  );
  worker.postMessage({ type: 'synthesize', id, model, sid: 0, ...payload });
  return promise;
}

console.log('── en-ref + zh-text of speed Scan(benchmark: zh-ref Same text 8.82s)──');
for (const speed of [1.0, 0.8, 0.7, 0.6, 0.5, 0.4]) {
  const r = await synth({
    text: ZH_TEXT,
    speed,
    outWavPath: path.join(outDir, `xs-zh-speed${speed}.wav`),
    generationConfig: { refWavPath: REF_EN.wav, refText: REF_EN.text },
  });
  console.log(`speed=${speed} → ${(r.durationMs / 1000).toFixed(2)}s`);
}
console.log('\n── control:zh-ref + en-text(reverse mismatch)──');
for (const speed of [1.0, 0.7]) {
  const r = await synth({
    text: EN_SHORT,
    speed,
    outWavPath: path.join(outDir, `xs-en-speed${speed}.wav`),
    generationConfig: { refWavPath: REF_ZH.wav, refText: REF_ZH.text },
  });
  console.log(
    `speed=${speed} → ${(r.durationMs / 1000).toFixed(2)}s (${EN_SHORT.length} chars, Expectation ~${(EN_SHORT.length / 14).toFixed(1)}s)`,
  );
}
await worker.terminate();
