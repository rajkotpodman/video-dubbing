/**
 * SIGTRAP reproduction/verification: use the real recommended selection from demo.mp4 as reference, synthesize demo.zh.srt
 * line by line (@ speed 0.6 cross-lingual compensation), and compare peak RSS for "full-line direct vs. chunked".
 * Usage: node scripts/voice-clone/crash-repro.mjs [--chunk]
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
// Simulate user sounds:demo.mp4 Real recommended selection(0–12.5s,by demo-suggest.ts output)
const REF = {
  wav: path.join(outDir, 'demo-suggested-ref.wav'),
  text: "I'm going to talk to you about some stuff that's in this book of mine that I hope will resonate with other things that you've already heard, and I'll try to make some connections myself in case you miss them.",
};
const CUES = [
  'I want to talk to you about something in my book',
  'I hope this can resonate with the other things you have heard i will try',
  'To make some connections for myself in case you missed it but i want to start',
  'If you believe in any dogma, I call it official dogma?',
  'The official dogma of all Western industrial societies',
  'The official dogma is this',
  'If we are interested in maximizing the use of oil wells',
];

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
  console.error('worker error:', e);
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
    speed: 0.6,
    ...payload,
  });
  return promise;
}

let peakRss = 0;
const rssTimer = setInterval(() => {
  // Worker runs in the same process as the main thread; process.memoryUsage.rss covers the entire process.
  const rss = process.memoryUsage.rss();
  if (rss > peakRss) peakRss = rss;
}, 50);

for (const [i, text] of CUES.entries()) {
  const t = Date.now();
  const r = await synth({
    text,
    outWavPath: path.join(outDir, `repro-cue${i}.wav`),
    generationConfig: { refWavPath: REF.wav, refText: REF.text },
  });
  console.log(
    `cue${i} (${text.length} chars) → ${(r.durationMs / 1000).toFixed(2)}s synthesis${Date.now() - t}ms peakRSS=${Math.round(peakRss / 1048576)}MB`,
  );
}
clearInterval(rssTimer);
console.log(`\nfinal peak RSS = ${Math.round(peakRss / 1048576)}MB`);
await worker.terminate();
