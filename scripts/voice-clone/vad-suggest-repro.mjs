/**
 * Reproduces the app flow: run silero VAD (via the ASR worker, matching the app) to get speech segments ->
 * compare old and new scoring strategies (pure ratio vs energy-aware). Targets the weak section of the 2.4h course recording.
 * Usage: node scripts/voice-clone/vad-suggest-repro.mjs <16kmonowav>
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const platformKey = `${process.platform}-${process.arch}`;
const libDir = path.join(root, 'extraResources/sherpa/native', platformKey);
const asrWorkerFile = path.join(
  root,
  'extraResources/sherpa/worker/sherpa-worker.js',
);
const vadModel = path.join(root, 'extraResources/sherpa/vad/silero_vad.onnx');

const wav = process.argv[2];
if (!wav) {
  console.error('usage: vad-suggest-repro <16k-mono-wav>');
  process.exit(1);
}

const worker = new Worker(asrWorkerFile, {
  env: {
    ...process.env,
    SHERPA_ONNX_LIB_DIR: libDir,
    PATH: `${libDir}${path.delimiter}${process.env.PATH ?? ''}`,
    LD_LIBRARY_PATH: `${libDir}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`,
  },
});
const segments = await new Promise((resolve, reject) => {
  worker.on('message', (msg) => {
    if (msg.type === 'done') resolve(msg.segments);
    else if (msg.type === 'error') reject(new Error(msg.message));
  });
  worker.on('error', reject);
  worker.postMessage({
    type: 'detectSpeech',
    id: 'v1',
    audioFile: wav,
    vadModel,
    params: {
      vad_threshold: 0.5,
      vad_min_silence_duration_ms: 300,
      vad_min_speech_duration_ms: 200,
      vad_max_speech_duration_s: 0,
    },
  });
});
await worker.terminate();
const segMs = segments.map((s) => ({
  startMs: Math.round(s.start * 1000),
  endMs: Math.round(s.end * 1000),
}));
console.log(`silero VAD segments = ${segMs.length}`);
console.log(
  'before 10 segment:',
  segMs
    .slice(0, 10)
    .map(
      (s) => `${(s.startMs / 1000).toFixed(1)}–${(s.endMs / 1000).toFixed(1)}`,
    )
    .join(' '),
);

// Frame analysis (read WAV directly, matching the pipeline).
const fs = require('fs');
const { readWavInfo } = require(
  path.join(
    root,
    'node_modules/.cache/voice-clone-tests/main/helpers/dubbing/audioPipeline.js',
  ),
);
const ra = require(
  path.join(
    root,
    'node_modules/.cache/voice-clone-tests/main/helpers/voiceClone/referenceAudio.js',
  ),
);
const { CLONE_TARGET_RANGES } = require(
  path.join(root, 'node_modules/.cache/voice-clone-tests/types/voiceClone.js'),
);
const info = readWavInfo(wav);
const buf = fs.readFileSync(wav);
const count = Math.floor(info.dataBytes / 2);
const samples = new Float32Array(count);
for (let i = 0; i < count; i += 1) {
  samples[i] = buf.readInt16LE(info.dataOffset + i * 2) / 32768;
}
const durationMs = Math.round((count / info.sampleRate) * 1000);
const frames = ra.analyzeSampleFrames(samples, info.sampleRate);

const target = CLONE_TARGET_RANGES.zipvoice;
const plain = ra.suggestCloneSegment(segMs, durationMs, target);
const energyAware = ra.suggestCloneSegment(segMs, durationMs, target, frames);
function describe(label, s) {
  if (!s) {
    console.log(`${label}: null`);
    return;
  }
  const clipped = ra.clipSegmentsToRange(segMs, s.startMs, s.endMs);
  const wf = ra.sliceFrameAnalysis(frames, s.startMs, s.endMs);
  const db = ra.speechRmsDb(wf, clipped, s.startMs);
  console.log(
    `${label}: ${(s.startMs / 1000).toFixed(1)}–${(s.endMs / 1000).toFixed(1)}s score=${s.score} speech level=${db.toFixed(1)}dB`,
  );
}
console.log(
  `Full file voice level 90 Quantile = ${ra.speechLevelReferenceDb(frames, segMs).toFixed(1)}dB`,
);
describe('Pure proportion scoring(old)', plain);
describe('Energy perception score(new)', energyAware);
