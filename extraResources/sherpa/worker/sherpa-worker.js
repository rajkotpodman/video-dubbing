'use strict';
// sherpa-onnx transcription worker (pure JS, not bundled by webpack).
// Read WAV -> silero VAD segmentation -> decodeAsync per segment -> report progress/done/error.
// Native library is dlopened via vendor/addon.js from SHERPA_ONNX_LIB_DIR (injected into env by main process).
const path = require('path');

// Dual-runtime channel adapter: runs in Electron utilityProcess in-app (isolated process so native crashes
// do not crash the main process; message events are MessageEvent with .data), or pure Node worker_threads
// in PoC/unit test scripts (message event is the payload itself). Protocol is identical on both sides.
const channel = (() => {
  if (process.parentPort) {
    return {
      post: (msg) => process.parentPort.postMessage(msg),
      onMessage: (cb) => process.parentPort.on('message', (e) => cb(e.data)),
    };
  }
  const { parentPort } = require('worker_threads');
  return {
    post: (msg) => parentPort.postMessage(msg),
    onMessage: (cb) => parentPort.on('message', cb),
  };
})();

const sherpa = require(path.join(__dirname, '..', 'vendor', 'sherpa-onnx.js'));
// WAV I/O: native readWave/writeWave cannot open non-ASCII paths on Windows, so read/write via JS instead (see wav-io.js).
const wavIo = require(path.join(__dirname, 'wav-io.js'));

const SAMPLE_RATE = 16000;
const VAD_WINDOW_SIZE = 512;

let recognizer = null;
let vad = null;
let cacheKey = '';
let vadKey = '';
// VAD-only (without loading ASR recognizer) -- used by built-in whisper.cpp 0-fork timeline snapping for speech boundaries.
// Cached separately from transcribe's vad so requesting boundaries alone does not force loading an ASR model.
let vadOnly = null;
let vadOnlyKey = '';
const cancelled = new Set();
let transcribing = false;

function buildKey(req) {
  if (req.modelType === 'nemo_ctc') {
    return [
      'nemo_ctc',
      req.asrModel,
      req.tokens,
      req.params.num_threads,
      req.params.provider,
    ].join('|');
  }
  if (req.modelType === 'qwen3_asr') {
    const q = req.qwen || {};
    return [
      'qwen3_asr',
      q.encoder,
      q.decoder,
      req.params.num_threads,
      req.params.provider,
      req.params.max_total_len,
      req.params.max_new_tokens,
      req.params.temperature,
      req.params.top_p,
      req.params.seed,
    ].join('|');
  }
  if (req.modelType === 'fire_red_asr') {
    const f = req.fireRed || {};
    return [
      'fire_red_asr',
      f.encoder,
      f.decoder,
      req.tokens,
      req.params.num_threads,
      req.params.provider,
    ].join('|');
  }
  if (req.modelType === 'nemo_transducer') {
    const t = req.transducer || {};
    return [
      'nemo_transducer',
      t.encoder,
      t.decoder,
      t.joiner,
      req.tokens,
      req.params.num_threads,
      req.params.provider,
    ].join('|');
  }
  return [
    req.modelType,
    req.asrModel,
    req.tokens,
    req.params.num_threads,
    req.params.language,
    req.params.use_itn,
  ].join('|');
}

// Equivalent to main/helpers/sherpaOnnx/sherpaConfig.ts (worker is not bundled by webpack, so inlined).
// Both must stay in sync: sherpaConfig.ts pure logic is covered by test:engines.
// VAD cache key: VAD model + sensitivity parameters only. Separate from the ASR recognizer key (buildKey),
// so switching VAD sensitivity via "subtitle effect presets" only rebuilds the cheap VAD without reloading the expensive ASR model.
function buildVadKey(req) {
  const p = req.params;
  return [
    req.vadModel,
    p.vad_threshold,
    p.vad_min_speech_duration_ms,
    p.vad_min_silence_duration_ms,
    p.vad_max_speech_duration_s,
  ].join('|');
}

function buildVadConfig(vadModel, p) {
  const UNLIMITED = 100000;
  return {
    sileroVad: {
      model: vadModel,
      threshold: p.vad_threshold,
      minSpeechDuration: p.vad_min_speech_duration_ms / 1000,
      minSilenceDuration: p.vad_min_silence_duration_ms / 1000,
      windowSize: VAD_WINDOW_SIZE,
      maxSpeechDuration:
        p.vad_max_speech_duration_s > 0
          ? p.vad_max_speech_duration_s
          : UNLIMITED,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    debug: 0,
  };
}

function buildRecognizerConfig(modelType, asrModel, tokens, p) {
  const modelConfig = {
    tokens,
    numThreads: p.num_threads,
    provider: p.provider,
    debug: 0,
  };
  if (modelType === 'paraformer') {
    modelConfig.paraformer = { model: asrModel };
  } else {
    modelConfig.senseVoice = {
      model: asrModel,
      language: p.language === 'auto' ? '' : p.language,
      useInverseTextNormalization: p.use_itn ? 1 : 0,
    };
  }
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig,
  };
}

// Qwen3-ASR: 4-component bundle mapped to qwen3Asr block. Native binding calls memset(0) before overwriting present keys,
// so every numeric field must be explicitly provided; otherwise maxTotalLen/maxNewTokens etc. become 0 and decoding fails.
function buildQwenRecognizerConfig(q, p) {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      qwen3Asr: {
        convFrontend: q.convFrontend,
        encoder: q.encoder,
        decoder: q.decoder,
        tokenizer: q.tokenizer,
        maxTotalLen: p.max_total_len,
        maxNewTokens: p.max_new_tokens,
        temperature: p.temperature,
        topP: p.top_p,
        seed: p.seed,
      },
      tokens: '',
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

// FireRedASR-AED: encoder + decoder pair mapped to fireRedAsr block; tokens.txt goes to top-level tokens
// (same placement as sense_voice/paraformer, unlike qwen's tokenizer directory + empty tokens).
function buildFireRedRecognizerConfig(f, tokens, p) {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      fireRedAsr: {
        encoder: f.encoder,
        decoder: f.decoder,
      },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

// NVIDIA Parakeet TDT: generic transducer 3-component bundle + top-level tokens, with nemo_transducer explicitly set
// so sherpa does not parse it as a generic transducer decoder structure.
function buildParakeetRecognizerConfig(t, tokens, p) {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: t.encoder,
        decoder: t.decoder,
        joiner: t.joiner,
      },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
      modelType: 'nemo_transducer',
    },
  };
}

function buildParakeetCtcRecognizerConfig(model, tokens, p) {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      nemoCtc: { model },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

function ensureLoaded(req) {
  const key = buildKey(req);
  if (!recognizer || key !== cacheKey) {
    let config;
    if (req.modelType === 'qwen3_asr') {
      config = buildQwenRecognizerConfig(req.qwen, req.params);
    } else if (req.modelType === 'fire_red_asr') {
      config = buildFireRedRecognizerConfig(
        req.fireRed,
        req.tokens,
        req.params,
      );
    } else if (req.modelType === 'nemo_transducer') {
      config = buildParakeetRecognizerConfig(
        req.transducer,
        req.tokens,
        req.params,
      );
    } else if (req.modelType === 'nemo_ctc') {
      config = buildParakeetCtcRecognizerConfig(
        req.asrModel,
        req.tokens,
        req.params,
      );
    } else {
      config = buildRecognizerConfig(
        req.modelType,
        req.asrModel,
        req.tokens,
        req.params,
      );
    }
    if (req.id)
      channel.post({
        type: 'activity',
        id: req.id,
        detail: { phase: 'loadingModel' },
      });
    recognizer = new sherpa.OfflineRecognizer(config);
    cacheKey = key;
  }
  // VAD cached separately from recognizer: only rebuild VAD when VAD sensitivity parameters change
  // (e.g., switching subtitle effect presets), avoiding silently reusing stale VAD params for "same model, different VAD".
  const vKey = buildVadKey(req);
  if (!vad || vKey !== vadKey) {
    if (req.id)
      channel.post({
        type: 'activity',
        id: req.id,
        detail: { phase: 'loadingModel' },
      });
    vad = new sherpa.Vad(buildVadConfig(req.vadModel, req.params), 60);
    vadKey = vKey;
  }
}

function postCancelled(id) {
  cancelled.delete(id);
  channel.post({
    type: 'error',
    id,
    code: 'cancelled',
    message: 'cancelled',
  });
}

async function transcribe(req) {
  const activity = (detail) =>
    channel.post({ type: 'activity', id: req.id, detail });
  ensureLoaded(req);
  activity({ phase: 'readingAudio' });
  vad.reset();
  // enableExternalBuffer=false is required in Electron worker (otherwise readWave/vad.front throws).
  const wave = wavIo.readWave(sherpa, req.audioFile, false);
  const samples = wave.samples;
  const total = samples.length;
  let decoded = 0;
  let processedSeconds = 0;
  activity({
    phase: 'recognizing',
    processedSeconds,
    durationSeconds: total / SAMPLE_RATE,
    units: [],
  });
  const segments = [];
  let lastPercent = -1;
  const vadSegments = [];

  const drain = async () => {
    while (!vad.isEmpty()) {
      if (cancelled.has(req.id)) return;
      const seg = vad.front(false); // enableExternalBuffer=false
      vad.pop();
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: seg.samples, sampleRate: SAMPLE_RATE });
      activity({
        phase: 'recognizing',
        processedSeconds,
        durationSeconds: total / SAMPLE_RATE,
        units: [
          { id: decoded + 1, phase: 'recognizing', startedAt: Date.now() },
        ],
      });
      const r = await recognizer.decodeAsync(stream);
      decoded += 1;
      const start = seg.start / SAMPLE_RATE;
      const end = (seg.start + seg.samples.length) / SAMPLE_RATE;
      processedSeconds = end;
      activity({
        phase: 'recognizing',
        processedSeconds,
        durationSeconds: total / SAMPLE_RATE,
        units: [],
      });
      vadSegments.push({ start, end });
      const text = r && r.text ? r.text.trim() : '';
      if (text) segments.push({ start, end, text });
    }
  };

  for (let i = 0; i < total; i += VAD_WINDOW_SIZE) {
    if (cancelled.has(req.id)) return postCancelled(req.id);
    vad.acceptWaveform(samples.subarray(i, i + VAD_WINDOW_SIZE));
    await drain();
    const pct = total > 0 ? Math.min(99, Math.round((i / total) * 100)) : 99;
    if (pct !== lastPercent) {
      lastPercent = pct;
      channel.post({ type: 'progress', id: req.id, percent: pct });
    }
  }

  vad.flush();
  await drain();
  if (cancelled.has(req.id)) return postCancelled(req.id);
  cancelled.delete(req.id);
  channel.post({ type: 'done', id: req.id, segments, vadSegments });
}

// VAD-only: cache a standalone silero VAD instance (avoiding reloading onnx per file), reused by vadModel + params.
function ensureVadOnly(req) {
  const key = buildVadKey(req);
  if (vadOnly && key === vadOnlyKey) return vadOnly;
  vadOnly = new sherpa.Vad(buildVadConfig(req.vadModel, req.params), 60);
  vadOnlyKey = key;
  return vadOnly;
}

// Speech denoising (gtcrn, optional local denoiser for clone reference audio): read WAV -> denoise -> write WAV.
// ~500KB model stays cached; output sample rate follows denoiser.sampleRate (gtcrn 16k).
let denoiser = null;
let denoiserKey = '';

function denoise(req) {
  if (!denoiser || denoiserKey !== req.denoiseModel) {
    denoiser = new sherpa.OfflineSpeechDenoiser({
      model: { gtcrn: { model: req.denoiseModel }, numThreads: 1, debug: 0 },
    });
    denoiserKey = req.denoiseModel;
  }
  const wave = wavIo.readWave(sherpa, req.audioFile, false);
  const out = denoiser.run({
    samples: wave.samples,
    sampleRate: wave.sampleRate,
    enableExternalBuffer: false,
  });
  if (!out || !out.samples || out.samples.length === 0) {
    channel.post({
      type: 'error',
      id: req.id,
      message: 'denoise produced empty audio',
    });
    return;
  }
  wavIo.writeWave(sherpa, req.outFile, {
    samples: out.samples,
    sampleRate: out.sampleRate,
  });
  channel.post({
    type: 'done',
    id: req.id,
    segments: [],
    sampleRate: out.sampleRate,
  });
}

// Run VAD only to extract speech segments [{start,end}] (seconds), without ASR. Used for builtin timeline snapping.
async function detectSpeech(req) {
  const v = ensureVadOnly(req);
  v.reset();
  // enableExternalBuffer=false is required in Electron worker (same as transcribe; otherwise readWave/vad.front throws).
  const wave = wavIo.readWave(sherpa, req.audioFile, false);
  const samples = wave.samples;
  const total = samples.length;
  const segments = [];

  const drain = () => {
    while (!v.isEmpty()) {
      if (cancelled.has(req.id)) return;
      const seg = v.front(false);
      v.pop();
      const start = seg.start / SAMPLE_RATE;
      const end = (seg.start + seg.samples.length) / SAMPLE_RATE;
      segments.push({ start, end });
    }
  };

  for (let i = 0; i < total; i += VAD_WINDOW_SIZE) {
    if (cancelled.has(req.id)) return postCancelled(req.id);
    v.acceptWaveform(samples.subarray(i, i + VAD_WINDOW_SIZE));
    drain();
  }
  v.flush();
  drain();
  if (cancelled.has(req.id)) return postCancelled(req.id);
  cancelled.delete(req.id);
  channel.post({ type: 'done', id: req.id, segments });
}

channel.onMessage((req) => {
  if (req.type === 'load') {
    // Prewarm is optional and must not replace a recognizer while decodeAsync yields.
    if (transcribing) return;
    try {
      ensureLoaded(req);
      channel.post({ type: 'ready' });
    } catch (e) {
      channel.post({ type: 'error', id: 'load', message: String(e) });
    }
    return;
  }
  if (req.type === 'cancel') {
    cancelled.add(req.id);
    return;
  }
  if (req.type === 'transcribe') {
    if (transcribing) {
      channel.post({
        type: 'error',
        id: req.id,
        message: 'ASR worker is busy',
      });
      return;
    }
    transcribing = true;
    transcribe(req)
      .catch((e) =>
        channel.post({ type: 'error', id: req.id, message: String(e) }),
      )
      .finally(() => {
        transcribing = false;
      });
    return;
  }
  if (req.type === 'detectSpeech') {
    detectSpeech(req).catch((e) =>
      channel.post({ type: 'error', id: req.id, message: String(e) }),
    );
    return;
  }
  if (req.type === 'denoise') {
    try {
      denoise(req);
    } catch (e) {
      channel.post({ type: 'error', id: req.id, message: String(e) });
    }
    return;
  }
});
