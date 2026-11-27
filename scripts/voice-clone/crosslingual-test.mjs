/**
 * Cross-lingual cloning quality reproduction (user feedback: English video voice clone -> Chinese synthesis is unclear/incomplete):
 * Synthesize the same Chinese paragraph / English text using "English reference (demo.mp4)" and "Chinese reference (Lei Jun)",
 * and compare duration and audio clarity. Usage: node scripts/voice-clone/crosslingual-test.mjs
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

// English reference:demo.mp4 5.24s–13.54s(subtitles 1–2 OK,accurate transcription)
const REF_EN = {
  wav: path.join(outDir, 'demo-ref-en.wav'),
  text: "I'm going to talk to you about some stuff that's in this book of mine that I hope will resonate with other things",
};
// Chinese reference:zipvoice Comes with Lei Jun sample
const REF_ZH = {
  wav: path.join(modelDir, 'test_wavs', 'leijun-1.wav'),
  text: 'That was thirty-six years ago, 1987. I was admitted to the Computer Science Department of Wuhan University.',
};

const ZH_TEXT =
  'I want to talk to you about something in my book, I hope this can resonate with the other things you have heard, i will try.';
const EN_TEXT =
  "I'm going to talk to you about some stuff in this book, and I hope it will resonate with other things you've already heard.";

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
  worker.postMessage({
    type: 'synthesize',
    id,
    model,
    sid: 0,
    speed: 1,
    ...payload,
  });
  return promise;
}

const cases = [
  ['en-ref__zh-text', REF_EN, ZH_TEXT],
  ['zh-ref__zh-text', REF_ZH, ZH_TEXT],
  ['en-ref__en-text', REF_EN, EN_TEXT],
];
for (const [label, ref, text] of cases) {
  const outWavPath = path.join(outDir, `x-${label}.wav`);
  const r = await synth({
    text,
    outWavPath,
    generationConfig: { refWavPath: ref.wav, refText: ref.text },
  });
  console.log(
    `${label}: ${(r.durationMs / 1000).toFixed(2)}s (${text.length} chars → Expect approx. ${(text.length / (label.includes('zh-text') ? 4.1 : 14)).toFixed(1)}s) → ${path.basename(outWavPath)}`,
  );
}
console.log(`\nwav Directory: ${path.relative(root, outDir)}(Please listen to compare the clarity)`);
await worker.terminate();
