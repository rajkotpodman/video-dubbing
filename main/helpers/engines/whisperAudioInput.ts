/**
 * Audio input adapter for built-in whisper.cpp (Windows non-ASCII / long paths).
 *
 * The addon uses miniaudio's narrow-char API (CreateFileA) to decode `fname_inp`. When the system code page
 * is not UTF-8 (e.g., default GBK on Chinese Windows), paths containing non-ASCII characters fail to open:
 * the addon only prints `error: failed to read audio file '...'` to stderr and "succeeds" with 0 segments,
 * silently producing empty subtitles. When the Windows username contains Chinese characters, the default
 * temp directory (where extracted 16 kHz WAVs are stored) hits this path issue.
 * (Verified on GitHub Actions windows-latest: model and VAD model paths with Chinese characters load fine; only audio decoding fails.)
 * Pure ASCII audio paths reaching MAX_PATH (260, including trailing NUL) also use this buffered-input fallback.
 *
 * Approach: for such paths, decode the WAV in JS (Node's fs uses wide-char APIs), pass `pcmf32` (Float32Array)
 * to the addon, and set `fname_inp` to an empty string (the addon requires this field to be a string).
 * With buffered input, the addon writes no output files, while all other behavior (VAD, token timeline, progress, cancellation)
 * matches file input. User audio is never copied to any shared directory.
 *
 * Memory: the addon copies the buffer several times (~230 MB per copy for 1 hour of 16 kHz mono audio),
 * so this fallback path lowers the chunking threshold from 4 hours to 1 hour (see PCM_INPUT_CHUNK_PLAN).
 *
 * This module does not import electron so it can be unit-tested easily.
 */
import fs from 'fs';
import type { ChunkPlanOptions } from '../builtinAudioChunking';
import { needsNativeSafe } from '../sherpaOnnx/nativeSafePath';

/** Input sample rate expected by whisper. */
export const WHISPER_SAMPLE_RATE = 16000;

/**
 * Chunking plan for the buffered-input fallback path: split only over 1 hour, at most 30 minutes per chunk
 * (the default plan splits over 4 hours, ~1 hour per chunk).
 */
export const PCM_INPUT_CHUNK_PLAN: ChunkPlanOptions = {
  targetSeconds: 1800,
  activateSeconds: 3600,
};

export type WhisperInputLogLevel = 'info' | 'warning' | 'error';

export interface WhisperAudioInputDeps {
  /** Defaults to process.platform; used in tests to simulate Windows */
  platform?: NodeJS.Platform;
  log?: (message: string, level: WhisperInputLogLevel) => void;
}

/** On Windows, non-ASCII paths or paths reaching MAX_PATH require buffered PCM input. */
export function needsPcmInput(
  audioPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    typeof audioPath === 'string' &&
    audioPath.length > 0 &&
    platform === 'win32' &&
    (audioPath.length >= 260 || needsNativeSafe(audioPath, platform))
  );
}

/**
 * Decode channel 0 of a 16-bit PCM WAV into a Float32Array in [-1, 1) (matching sherpa wav-io semantics).
 * Only accepts the format produced by this app (ffmpeg -> pcm_s16le); returns null for other formats,
 * corrupt files, or unreadable paths so the caller can decide how to fall back.
 */
export function readPcm16Wav(
  audioPath: string,
): { samples: Float32Array; sampleRate: number } | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(audioPath);
  } catch {
    return null;
  }
  if (
    buf.length < 12 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) return null;
      format = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
      // WAVE_FORMAT_EXTENSIBLE: the first two bytes of the SubFormat GUID hold the actual format code
      if (format === 0xfffe && size >= 40 && body + 26 <= buf.length) {
        format = buf.readUInt16LE(body + 24);
      }
    } else if (id === 'data') {
      if (format !== 1 || bits !== 16 || channels < 1 || sampleRate < 1) {
        return null;
      }
      // Match readWavInfo: if declared size is 0 or exceeds file length (streamed / truncated), use actual remaining bytes
      const available = buf.length - body;
      const dataBytes = size === 0 || size > available ? available : size;
      const frameSize = 2 * channels;
      const frames = Math.floor(dataBytes / frameSize);
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) {
        samples[i] = buf.readInt16LE(body + i * frameSize) / 32768;
      }
      return { samples, sampleRate };
    }
    // RIFF subchunks are aligned to even byte boundaries
    pos = body + size + (size % 2);
  }
  return null;
}

/**
 * Replace `whisperAsync` input parameters from a file path to a PCM buffer when needed.
 * Only changes `fname_inp` / `pcmf32`, preserving all other parameters without mutating the input object.
 * When inapplicable (short ASCII path, non-Windows, caller already provided `pcmf32`) or undecodable,
 * returns the original object unchanged so behavior is never worse than without adaptation.
 */
export function adaptWhisperAudioInput(
  params: Record<string, unknown>,
  deps: WhisperAudioInputDeps = {},
): Record<string, unknown> {
  const input = params.fname_inp;
  if (
    typeof input !== 'string' ||
    params.pcmf32 !== undefined ||
    !needsPcmInput(input, deps.platform)
  ) {
    return params;
  }
  const log = deps.log ?? (() => undefined);

  const decoded = readPcm16Wav(input);
  if (!decoded || decoded.samples.length === 0) {
    log(
      `whisper input: ${input} is not a readable 16-bit PCM WAV with audio; passing the path through, the native decoder may fail to open it`,
      'warning',
    );
    return params;
  }
  if (decoded.sampleRate !== WHISPER_SAMPLE_RATE) {
    log(
      `whisper input: ${input} is ${decoded.sampleRate} Hz but whisper expects ${WHISPER_SAMPLE_RATE} Hz; passing the path through, the native decoder may fail to open it`,
      'warning',
    );
    return params;
  }
  log(
    `whisper input: the audio path contains non-ASCII characters or exceeds the Windows native path limit; feeding ${decoded.samples.length} PCM samples instead (${input})`,
    'info',
  );
  return { ...params, fname_inp: '', pcmf32: decoded.samples };
}

/** Wrap `whisperAsync` with input adaptation (see `adaptWhisperAudioInput`); errors during adaptation reject the returned promise. */
export function withNativeSafeAudioInput<
  F extends (params: Record<string, unknown>) => Promise<any>,
>(whisperAsync: F, deps: WhisperAudioInputDeps = {}): F {
  const wrapped = (params: Record<string, unknown>): Promise<any> => {
    let adapted: Record<string, unknown>;
    try {
      adapted = adaptWhisperAudioInput(params, deps);
    } catch (error) {
      return Promise.reject(error);
    }
    return whisperAsync(adapted);
  };
  return wrapped as F;
}
