'use strict';
// Standalone speaker diarization worker: loads pyannote segmentation + 3D-Speaker embedding,
// reads 16k WAV, and runs offline diarization. Native inference is fully isolated in utilityProcess,
// so native exceptions will not crash the Electron main process; cancelled by terminating this process directly from the main process.
const path = require('path');
const {
  buildSpeakerDiarizationConfig,
} = require('./speaker-diarization-config.js');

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
// WAV I/O: native readWave cannot open non-ASCII paths on Windows, so read/write via JS instead (see wav-io.js).
const wavIo = require(path.join(__dirname, 'wav-io.js'));

function diarize(req) {
  const diarizer = new sherpa.OfflineSpeakerDiarization(
    buildSpeakerDiarizationConfig(req),
  );
  const wave = wavIo.readWave(sherpa, req.audioFile, false);
  if (wave.sampleRate !== diarizer.sampleRate) {
    throw new Error(
      `speaker diarization expects ${diarizer.sampleRate} Hz audio, got ${wave.sampleRate} Hz`,
    );
  }
  const raw = diarizer.process(wave.samples) || [];
  const segments = raw.map((segment) => ({
    start: Number(segment.start),
    end: Number(segment.end),
    speaker: Number(segment.speaker),
  }));
  channel.post({ type: 'done', id: req.id, segments });
}

channel.onMessage((req) => {
  if (req.type !== 'diarize') return;
  try {
    diarize(req);
  } catch (error) {
    channel.post({
      type: 'error',
      id: req.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
