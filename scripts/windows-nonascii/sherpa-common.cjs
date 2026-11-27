'use strict';
/**
 * sherpa-onnx use case script（probe sherpa-case.cjs Verification verify-sherpa-case.cjs）Shared gadgets。
 */
const fs = require('node:fs');
const path = require('node:path');

const SAMPLE_RATE = 16000;
const WINDOW = 512;

const message = (e) => String((e && e.message) || e);

/** Print `RESULT:<json>`；Exit in callback，Ensure that the results in the pipeline have been written out（worker_threads Use case otherwise the process will hang）。 */
function emit(result) {
  process.stdout.write(`RESULT:${JSON.stringify(result)}\n`, () =>
    process.exit(0),
  );
}

/** from stdin read UTF-8 JSON（Avoid encoding issues with command line arguments）。 */
function readPayload() {
  return JSON.parse(fs.readFileSync(0, 'utf8'));
}

function loadSherpa(repoRoot) {
  return require(
    path.join(repoRoot, 'extraResources', 'sherpa', 'vendor', 'sherpa-onnx.js'),
  );
}

function vadConfig(model) {
  return {
    sileroVad: {
      model,
      threshold: 0.5,
      minSpeechDuration: 0.25,
      minSilenceDuration: 0.1,
      windowSize: WINDOW,
      maxSpeechDuration: 100000,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    debug: 0,
  };
}

/** Use given VAD Model path creation Silero VAD，feed wav（Native readWave），Count the number of speech segments。 */
function runVad(sherpa, model, audio) {
  const vad = new sherpa.Vad(vadConfig(model), 60);
  // with worker consistent：First reset()，When the handle is empty, it will be printed here. `vad is nullptr`。
  vad.reset();
  const wave = sherpa.readWave(audio, false);
  let segments = 0;
  const drain = () => {
    while (!vad.isEmpty()) {
      vad.front(false);
      vad.pop();
      segments += 1;
    }
  };
  for (let i = 0; i < wave.samples.length; i += WINDOW) {
    vad.acceptWaveform(wave.samples.subarray(i, i + WINDOW));
    drain();
  }
  vad.flush();
  drain();
  return { ok: true, segments, seconds: wave.samples.length / SAMPLE_RATE };
}

/** with sherpa-worker.js of denoise() The same configuration。 */
function createDenoiser(sherpa, model) {
  return new sherpa.OfflineSpeechDenoiser({
    model: { gtcrn: { model }, numThreads: 1, debug: 0 },
  });
}

/**
 * to worker_threads run real sherpa-worker.js Concurrent request，wait until done / error。
 * （The same copy in the application worker running on Electron utilityProcess，in the log
 * `asr worker stderr: vad is nullptr` i.e. from here。）
 * Return { ok: true, message } or { ok: false, error }。
 */
function runWorker(repoRoot, request, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(
      path.join(
        repoRoot,
        'extraResources',
        'sherpa',
        'worker',
        'sherpa-worker.js',
      ),
    );
    const timer = setTimeout(
      () => resolve({ ok: false, error: 'worker timed out' }),
      timeoutMs,
    );
    worker.on('message', (msg) => {
      if (msg.type !== 'done' && msg.type !== 'error') return;
      clearTimeout(timer);
      resolve(
        msg.type === 'done'
          ? { ok: true, message: msg }
          : { ok: false, error: msg.message },
      );
    });
    worker.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: message(e) });
    });
    worker.postMessage(request);
  });
}

/** detectSpeech Request（with probe、Verify that they share the same group VAD parameters）。 */
function detectSpeechRequest(audioFile, vadModel) {
  return {
    type: 'detectSpeech',
    id: 'probe',
    audioFile,
    vadModel,
    params: {
      vad_threshold: 0.5,
      vad_min_speech_duration_ms: 250,
      vad_min_silence_duration_ms: 100,
      vad_max_speech_duration_s: 0,
    },
  };
}

module.exports = {
  SAMPLE_RATE,
  createDenoiser,
  detectSpeechRequest,
  emit,
  loadSherpa,
  message,
  readPayload,
  runVad,
  runWorker,
};
