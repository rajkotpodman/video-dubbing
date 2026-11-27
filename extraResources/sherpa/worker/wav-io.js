'use strict';
// WAV I/O (pure JS, not bundled by webpack; shared by sherpa / tts / speaker diarization workers).
//
// Why this is needed: sherpa-onnx's readWave / writeWave open files in C++ using narrow-character APIs.
// When the Windows system code page is not UTF-8 (for example, the default GBK on Chinese locales),
// non-ASCII characters in paths are decoded according to the local code page into another non-existent name:
// readWave throws `Failed to read ...`, and writeWave returns false (previously no caller checked it,
// so outputs silently went missing). When the username contains non-ASCII characters, the default
// userData, %TEMP%, and install directories all have such paths.
//
// Approach: On Windows, paths that are non-ASCII or reach MAX_PATH (260, including trailing NUL) use JS I/O.
// Node's fs supports wide characters and long paths; all other paths still use the native implementation.
// writeWave failures throw an error. Setting env var VIDEO_DUBBING_FORCE_JS_WAV=1 forces JS on any platform
// (for testing and troubleshooting).
//
// Codec behavior matches sherpa-onnx's wave-reader.cc / wave-writer.cc:
//   - Read: takes the first channel, 8-bit unsigned / 16-bit / 32-bit integer / 32-bit float, normalized to [-1, 1);
//   - Write: mono 16-bit PCM, quantized as "float * 32767, truncated toward zero, clamped to int16".
// Reading additionally accepts WAVE_FORMAT_EXTENSIBLE (with PCM / float subformats); all other formats throw.
const fs = require('fs');

const NON_ASCII = /[^\x00-\x7F]/;

function hasNonAscii(value) {
  return NON_ASCII.test(value);
}

/** Whether this path should bypass native readWave / writeWave. */
function useJsWavIo(file, options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  if (env.VIDEO_DUBBING_FORCE_JS_WAV === '1') return true;
  const name = String(file);
  return platform === 'win32' && (name.length >= 260 || hasNonAscii(name));
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

function parseFormat(buf, offset, size) {
  if (size < 16) throw new Error('fmt chunk is too short');
  let format = buf.readUInt16LE(offset);
  const channels = buf.readUInt16LE(offset + 2);
  const sampleRate = buf.readUInt32LE(offset + 4);
  const bits = buf.readUInt16LE(offset + 14);
  if (format === FORMAT_EXTENSIBLE) {
    // cbSize(2) validBits(2) channelMask(4) SubFormat GUID(16): the first two bytes of the GUID are the actual format code
    if (size < 40)
      throw new Error('WAVE_FORMAT_EXTENSIBLE fmt chunk is too short');
    format = buf.readUInt16LE(offset + 24);
  }
  if (channels < 1) throw new Error(`invalid channel count ${channels}`);
  if (sampleRate < 1) throw new Error(`invalid sample rate ${sampleRate}`);
  const supported =
    (format === FORMAT_PCM && (bits === 8 || bits === 16 || bits === 32)) ||
    (format === FORMAT_FLOAT && bits === 32);
  if (!supported) {
    throw new Error(
      `unsupported WAVE format ${format} with ${bits} bits per sample`,
    );
  }
  return { format, channels, sampleRate, bits };
}

/**
 * Decode WAV bytes and return { samples: Float32Array (first channel), sampleRate }.
 * Throws an Error with the reason if the data is invalid.
 */
function decodeWav(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF') {
    throw new Error('not a RIFF file');
  }
  if (buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('not a WAVE file');
  }

  let fmt = null;
  let dataStart = -1;
  let dataSize = 0;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (body + size > buf.length) throw new Error('fmt chunk is truncated');
      fmt = parseFormat(buf, body, size);
    } else if (id === 'data') {
      if (!fmt) throw new Error('data chunk found before the fmt chunk');
      dataStart = body;
      dataSize = size;
      break;
    }
    // RIFF chunks are aligned to even byte boundaries; odd lengths have 1 padding byte
    pos = body + size + (size & 1);
  }
  if (!fmt) throw new Error('fmt chunk not found');
  if (dataStart < 0) throw new Error('data chunk not found');
  if (dataStart + dataSize > buf.length) {
    throw new Error(
      `data chunk is truncated (declared ${dataSize} bytes, ${
        buf.length - dataStart
      } available)`,
    );
  }

  const bytesPerSample = fmt.bits / 8;
  const frameSize = bytesPerSample * fmt.channels;
  const frames = Math.floor(dataSize / frameSize);
  const samples = new Float32Array(frames);
  const view = new DataView(buf.buffer, buf.byteOffset + dataStart, dataSize);
  for (let i = 0; i < frames; i += 1) {
    const at = i * frameSize;
    let value;
    if (fmt.format === FORMAT_FLOAT) value = view.getFloat32(at, true);
    else if (fmt.bits === 16) value = view.getInt16(at, true) / 32768;
    else if (fmt.bits === 8) value = view.getUint8(at) / 128 - 1;
    else value = view.getInt32(at, true) / 2147483648;
    samples[i] = value;
  }
  return { samples, sampleRate: fmt.sampleRate };
}

/** float -> int16, matching sherpa-onnx WriteWave: * 32767 (single precision), truncate toward zero, clamp to int16. */
function quantize(sample) {
  const value = Math.trunc(Math.fround(sample * 32767));
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return value || 0; // NaN -> 0
}

/** Encode as mono 16-bit PCM WAV (44-byte header), byte-for-byte identical in layout to sherpa-onnx's WriteWave. */
function encodeWavPcm16(samples, sampleRate) {
  const rate = Number(sampleRate);
  if (!Number.isInteger(rate) || rate < 1) {
    throw new TypeError(`invalid sample rate ${sampleRate}`);
  }
  const dataBytes = samples.length * 2;
  if (dataBytes > 0xffffffff - 36) {
    throw new RangeError('audio is too long for a 32-bit RIFF container');
  }
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 'latin1');
  out.write('fmt ', 12, 'latin1');
  out.writeUInt32LE(16, 16); // fmt chunk size
  out.writeUInt16LE(FORMAT_PCM, 20);
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28); // byte rate
  out.writeUInt16LE(2, 32); // block align
  out.writeUInt16LE(16, 34); // bits per sample
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(dataBytes, 40);
  const view = new DataView(out.buffer, out.byteOffset + 44, dataBytes);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, quantize(samples[i]), true);
  }
  return out;
}

function failure(verb, file, cause) {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Failed to ${verb} '${file}': ${reason}`);
}

/**
 * Read WAV: non-ASCII / overly long Windows paths use JS; others call sherpa.readWave(file, enableExternalBuffer).
 * Both paths return the same shape: { samples: Float32Array, sampleRate }.
 */
function readWave(sherpa, file, enableExternalBuffer, options) {
  if (!useJsWavIo(file, options)) {
    return sherpa.readWave(file, enableExternalBuffer);
  }
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    throw failure('read', file, error);
  }
  try {
    return decodeWav(bytes);
  } catch (error) {
    throw failure('read', file, error);
  }
}

/**
 * Write WAV: non-ASCII / overly long Windows paths use JS; others call sherpa.writeWave(file, wave).
 * Failures always throw -- native writeWave only returns false on failure, which previously went unchecked
 * and caused outputs to silently go missing. Only an explicit false return is treated as failure
 * (older versions / test doubles may return undefined).
 */
function writeWave(sherpa, file, wave, options) {
  if (useJsWavIo(file, options)) {
    try {
      fs.writeFileSync(file, encodeWavPcm16(wave.samples, wave.sampleRate));
    } catch (error) {
      throw failure('write', file, error);
    }
    return;
  }
  if (sherpa.writeWave(file, wave) === false) {
    throw new Error(`Failed to write '${file}'`);
  }
}

module.exports = {
  hasNonAscii,
  useJsWavIo,
  decodeWav,
  encodeWavPcm16,
  readWave,
  writeWave,
};
