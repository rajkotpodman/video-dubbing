/**
 * Phase 0 PoC(Task 1.4):via tts-worker.js message protocol(load/synthesize/cancel)
 * Verify kokoro Single sentence synthesized 16-bit PCM wav,and measured speed Parameter duration shortening curve
 * (Does speed=1.2 really shorten by ~17%? → Determines the credibility of layer-1 pre-control in the alignment engine).
 *
 * model:node_modules/.cache/tts-smoke/kokoro-int8-multi-lang-v1_1
 * (Old exploration cache;If missing,from sherpa-onnx releases of kokoro-int8-multi-lang-v1_1.tar.bz2 Unpack and place)
 *
 * Usage: node scripts/dubbing/speed-curve.mjs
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

const modelDir = path.join(
  root,
  'node_modules',
  '.cache',
  'tts-smoke',
  'kokoro-int8-multi-lang-v1_1',
);
const modelFile = ['model.int8.onnx', 'model.onnx']
  .map((f) => path.join(modelDir, f))
  .find((f) => fs.existsSync(f));
if (!modelFile) {
  console.error(`kokoro model not found under ${modelDir}`);
  process.exit(1);
}

const model = {
  modelType: 'kokoro',
  model: modelFile,
  voices: path.join(modelDir, 'voices.bin'),
  tokens: path.join(modelDir, 'tokens.txt'),
  dataDir: path.join(modelDir, 'espeak-ng-data'),
  lexicon: ['lexicon-us-en.txt', 'lexicon-zh.txt']
    .map((f) => path.join(modelDir, f))
    .join(','),
  ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
    .map((f) => path.join(modelDir, f))
    .join(','),
  numThreads: 2,
};

const outDir = path.join(root, 'node_modules', '.cache', 'dubbing-poc');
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

// Chinese test sentence (zh female voice sid=10) + English test sentence (sid=0), sweep each speed.
const ZH_TEXT = 'Hello everyone, Welcome to this episode, Today we talk about duration control of local speech synthesis.';
const EN_TEXT =
  'Welcome to the show. Today we talk about duration control in local speech synthesis.';
const SPEEDS = [1.0, 1.15, 1.2, 1.3, 1.5, 2.0];

const t0 = Date.now();
await call('load', { model });
console.log(`model loaded in ${Date.now() - t0}ms`);

async function sweep(label, text, sid) {
  console.log(`\n── ${label}(sid=${sid},${text.length} chars)──`);
  let base = 0;
  for (const speed of SPEEDS) {
    const outWavPath = path.join(outDir, `${label}-speed${speed}.wav`);
    const t = Date.now();
    const r = await call('synthesize', { model, text, sid, speed, outWavPath });
    const sec = r.durationMs / 1000;
    if (speed === 1.0) base = r.durationMs;
    const actualRatio = base ? (r.durationMs / base).toFixed(3) : '1.000';
    const expectRatio = (1 / speed).toFixed(3);
    console.log(
      `speed=${speed}  → ${sec.toFixed(2)}s  actual ratio=${actualRatio}  Theoretical ratio(1/speed)=${expectRatio}  synthesis${Date.now() - t}ms  ${path.basename(outWavPath)}`,
    );
  }
  if (base) {
    console.log(
      `  benchmark(1.0x)duration ${(base / 1000).toFixed(2)}s → speaking speed benchmark ≈ ${(text.length / (base / 1000)).toFixed(1)} chars/s`,
    );
  }
}

await sweep('zh', ZH_TEXT, 10);
await sweep('en', EN_TEXT, 0);

console.log(`\nwav Output directory: ${path.relative(root, outDir)}`);
await worker.terminate();
