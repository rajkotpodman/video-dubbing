/**
 * PCM16 WAV time-window energy analysis (positioned fs read, no Electron dependency, easy to unit-test in test:engines).
 *
 * Difference from subtitleTiming.analyzePcm16WavEnergy: that reads the whole file for global energy/thresholds;
 * this reads only window bytes—reading huge WAVs (12h ≈ 1.4 GB, 18h+ exceeds Buffer/allocator limits) in full is slow and may crash,
 * while built-in engine chunk split points only need energy within ±45s around the target position.
 */
import fs from 'fs';

/** PCM WAV data layout (compatible with the return structure of dubbing/audioPipeline.readWavInfo). */
export interface PcmWavLayout {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** Data chunk start offset (bytes). */
  dataOffset: number;
  /** Data chunk size (bytes). */
  dataBytes: number;
}

const ENERGY_FRAME_MS = 20;

/**
 * Read PCM16 samples in the [startSec, endSec) window and compute 20ms-frame RMS energy (dB).
 * Returns null if not PCM16, window is out of bounds, or read is empty (caller falls back to exact cut point).
 */
export function windowFrameDb(
  audioPath: string,
  layout: PcmWavLayout,
  startSec: number,
  endSec: number,
): { frameDb: number[]; frameDurationSec: number } | null {
  if (
    layout.bitsPerSample !== 16 ||
    layout.channels <= 0 ||
    layout.sampleRate <= 0
  ) {
    return null;
  }
  const bytesPerSampleFrame = 2 * layout.channels;
  const totalFrames = Math.floor(layout.dataBytes / bytesPerSampleFrame);
  const startFrame = Math.min(
    totalFrames,
    Math.max(0, Math.floor(startSec * layout.sampleRate)),
  );
  const endFrame = Math.min(
    totalFrames,
    Math.max(startFrame, Math.ceil(endSec * layout.sampleRate)),
  );
  if (endFrame <= startFrame) return null;

  const byteLength = (endFrame - startFrame) * bytesPerSampleFrame;
  const buffer = Buffer.alloc(byteLength);
  let bytesRead = 0;
  const fd = fs.openSync(audioPath, 'r');
  try {
    bytesRead = fs.readSync(
      fd,
      buffer,
      0,
      byteLength,
      layout.dataOffset + startFrame * bytesPerSampleFrame,
    );
  } finally {
    fs.closeSync(fd);
  }
  const availFrames = Math.floor(bytesRead / bytesPerSampleFrame);
  if (availFrames <= 0) return null;

  const samplesPerEnergyFrame = Math.max(
    1,
    Math.round((layout.sampleRate * ENERGY_FRAME_MS) / 1000),
  );
  const frameDurationSec = samplesPerEnergyFrame / layout.sampleRate;
  const frameDb: number[] = [];
  for (let frame = 0; frame < availFrames; frame += samplesPerEnergyFrame) {
    const last = Math.min(availFrames, frame + samplesPerEnergyFrame);
    let sumSquares = 0;
    let count = 0;
    for (let sampleFrame = frame; sampleFrame < last; sampleFrame += 1) {
      for (let channel = 0; channel < layout.channels; channel += 1) {
        const byteOffset = (sampleFrame * layout.channels + channel) * 2;
        const sample = buffer.readInt16LE(byteOffset) / 32768;
        sumSquares += sample * sample;
        count += 1;
      }
    }
    const rms = Math.sqrt(sumSquares / Math.max(count, 1));
    frameDb.push(20 * Math.log10(Math.max(rms, 1e-8)));
  }
  return frameDb.length ? { frameDb, frameDurationSec } : null;
}
