/**
 * Number reading verification: Chinese sentences containing numbers (normalized automatically inside worker) synthesized with a Chinese reference,
 * listen to confirm "2020" is read in Chinese rather than English.
 * Usage: node scripts/voice-clone/number-reading-test.mjs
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
const REF = {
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
function synth(text, outName) {
  const id = `s${++seq}`;
  const promise = new Promise((res, rej) =>
    pending.set(id, { resolve: res, reject: rej }),
  );
  worker.postMessage({
    type: 'synthesize',
    id,
    model,
    sid: 0,
    speed: 1,
    text,
    outWavPath: path.join(outDir, outName),
    generationConfig: { refWavPath: REF.wav, refText: REF.text },
  });
  return promise;
}

const cases = [
  ['Today is June 25, 2020, temperature 23.5 degrees.', 'num-date.wav'],
  ['Chapter 3 covers 80% of the core content, with 215 examples in total.', 'num-percent.wav'],
];
for (const [text, out] of cases) {
  const r = await synth(text, out);
  console.log(`"${text}" → ${(r.durationMs / 1000).toFixed(2)}s → ${out}`);
}
console.log(
  `\nPlease listen ${path.relative(root, outDir)}/num-*.wav Confirm that the numbers are read in Chinese`,
);
await worker.terminate();
