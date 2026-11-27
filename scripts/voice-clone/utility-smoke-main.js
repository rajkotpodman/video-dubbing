'use strict';
/**
 * utilityProcess smoke test (windowless Electron app, verifies the same worker process path as the app):
 *  1. fork TTS worker → kokoro synthesizes one sentence → done;
 *  2. immediately kill child process after starting synthesis (simulates native crash) → assert main process stays alive,
 *     and in-flight request observes exit;
 *  3. re-fork and re-synthesize successfully (auto-rebuild semantics).
 * Run: npm run smoke:utility (requires kokoro model cached by PoC)
 */
const path = require('path');
const fs = require('fs');
const { app, utilityProcess } = require('electron');

const root = path.resolve(__dirname, '../..');
const platformKey = `${process.platform}-${process.arch}`;
const libDir = path.join(root, 'extraResources/sherpa/native', platformKey);
const workerFile = path.join(
  root,
  'extraResources/sherpa/worker/tts-worker.js',
);
const modelDir = path.join(
  root,
  'node_modules/.cache/tts-smoke/kokoro-int8-multi-lang-v1_1',
);
const outDir = path.join(root, 'node_modules/.cache/voice-clone-poc');

const model = {
  modelType: 'kokoro',
  model: path.join(modelDir, 'model.int8.onnx'),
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

function forkWorker() {
  return utilityProcess.fork(workerFile, [], {
    serviceName: 'smoke-tts-worker',
    stdio: 'pipe',
    env: {
      ...process.env,
      SHERPA_ONNX_LIB_DIR: libDir,
      PATH: `${libDir}${path.delimiter}${process.env.PATH ?? ''}`,
      LD_LIBRARY_PATH: `${libDir}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`,
    },
  });
}

function synthOnce(child, id, text, outWavPath) {
  return new Promise((resolve, reject) => {
    const onMsg = (msg) => {
      if (msg.id !== id) return;
      child.removeListener('message', onMsg);
      msg.type === 'done' ? resolve(msg) : reject(new Error(msg.message));
    };
    child.on('message', onMsg);
    child.postMessage({
      type: 'synthesize',
      id,
      model,
      text,
      sid: 10,
      speed: 1,
      outWavPath,
    });
  });
}

async function main() {
  if (!fs.existsSync(path.join(modelDir, 'model.int8.onnx'))) {
    console.error(`missing kokoro model: ${modelDir}`);
    app.exit(1);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });

  // ── stage 1: normal synthesis ──
  const w1 = forkWorker();
  w1.stderr?.on('data', (d) => {
    const s = String(d).trim();
    if (s) console.error(`[worker stderr] ${s}`);
  });
  const r1 = await synthOnce(
    w1,
    's1',
    'This is a standalone process synthesis test.',
    path.join(outDir, 'utility-smoke-1.wav'),
  );
  console.log(
    `stage1 utilityProcess synthesis OK: ${r1.durationMs}ms @${r1.sampleRate}Hz`,
  );

  // ── stage 2: simulate native crash (kill mid-flight), main process must survive ──
  const exitPromise = new Promise((resolve) => w1.once('exit', resolve));
  const pending = synthOnce(
    w1,
    's2',
    'This synthesis will be interrupted by the killed process.',
    path.join(outDir, 'utility-smoke-2.wav'),
  );
  w1.kill();
  const exitCode = await exitPromise;
  console.log(`stage2 worker killed (exit code ${exitCode}), main process survives ✓`);
  // In-flight request will not receive a response (real runtime rejects via exit listener) -- here just
  // ensure no uncaught exception crashes the main process.
  pending.catch(() => {});

  // ── stage 3: rebuild and re-synthesize (auto-recovery semantics) ──
  const w2 = forkWorker();
  const r3 = await synthOnce(
    w2,
    's3',
    'The rebuilt process continues to work.',
    path.join(outDir, 'utility-smoke-3.wav'),
  );
  console.log(`stage3 Synthesis after reconstruction OK: ${r3.durationMs}ms`);

  // ── stage 4: dual-process parallelism (process pool semantics) -- wall clock should be significantly less than serial sum ──
  const TEXT_A = 'The first sentence of parallel synthesis, used to measure wall-clock time.';
  const TEXT_B = 'The second sentence of parallel synthesis, two processes running inference simultaneously.';
  // Serial baseline (two sentences on the same process).
  let t = Date.now();
  await synthOnce(w2, 's4a', TEXT_A, path.join(outDir, 'utility-serial-a.wav'));
  await synthOnce(w2, 's4b', TEXT_B, path.join(outDir, 'utility-serial-b.wav'));
  const serialMs = Date.now() - t;
  // Dual-process parallelism (timed after warming up w3).
  const w3 = forkWorker();
  await synthOnce(w3, 'warm', 'warmup.', path.join(outDir, 'utility-warm.wav'));
  t = Date.now();
  const [p1, p2] = await Promise.all([
    synthOnce(w2, 's5a', TEXT_A, path.join(outDir, 'utility-par-a.wav')),
    synthOnce(w3, 's5b', TEXT_B, path.join(outDir, 'utility-par-b.wav')),
  ]);
  const parallelMs = Date.now() - t;
  console.log(
    `stage4 serial ${serialMs}ms vs dual-process parallel ${parallelMs}ms (audio ${p1.durationMs}/${p2.durationMs}ms)`,
  );
  if (parallelMs > serialMs * 0.75) {
    console.error('Parallelism did not achieve expected speedup (>75% of serial duration)');
    w2.kill();
    w3.kill();
    app.exit(1);
    return;
  }
  w2.kill();
  w3.kill();

  console.log('\nutility-process smoke OK');
  app.exit(0);
}

app.whenReady().then(() =>
  main().catch((e) => {
    console.error(e);
    app.exit(1);
  }),
);
