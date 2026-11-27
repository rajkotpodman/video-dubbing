import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { TaskCancelledError } from '../taskContext';
import { stderrTail } from '../ffmpegErrorUtils';
import { assertDubbingSpeakerSettings } from '../../../types/dubbing';

// ffmpeg path configuration matching audioProcessor (this module can be imported standalone).
const FFMPEG_BIN = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
ffmpeg.setFfmpegPath(FFMPEG_BIN);

/**
 * Probe total media duration (ms): spawn `ffmpeg -i` and parse `Duration: HH:MM:SS.cc`
 * from stderr. Does not rely on ffprobe (not bundled with the app). Returns 0 on parse
 * failure (caller falls back to estimating from the last subtitle cue).
 */
export function probeMediaDurationMs(
  mediaPath: string,
  timeoutMs = 15000,
): Promise<number> {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout;
    const done = (ms: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ms);
    };
    let child;
    try {
      child = spawn(FFMPEG_BIN, ['-hide_banner', '-i', mediaPath]);
    } catch {
      resolve(0);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      done(0);
    }, timeoutMs);
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', () => done(0));
    child.on('close', () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/);
      if (!m) return done(0);
      const [, h, min, s, cs] = m;
      done(
        ((Number(h) * 60 + Number(min)) * 60 + Number(s)) * 1000 +
          Number(cs.padEnd(3, '0').slice(0, 3)),
      );
    });
  });
}

// ===========================================================================
// Dubbing audio pipeline: WAV header duration measurement / chained atempo /
// slot assembly / ducking mix / audio track replacement & addition.
// ffprobe is not bundled — all measurements use WAV header parsing.
// Cancellation pattern: all file-writing operations use runSave (AbortSignal kill +
// partial cleanup, mirroring audioProcessor.runFfmpegSave). This module stays free
// of electron dependencies (no storeManager) so PoC scripts and test:dubbing can
// import it directly in plain Node.
// ===========================================================================

/** Same as audioProcessor.runFfmpegSave, but appends stderr tail to the rejection error (no logMessage dependency). */
function runSave(
  command: ReturnType<typeof ffmpeg>,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanupPartial = () => {
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        /* ignore */
      }
    };
    const onAbort = () => {
      try {
        command.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    if (signal?.aborted) {
      cleanupPartial();
      reject(new TaskCancelledError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    command
      .on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      })
      .on('error', (err, _stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          cleanupPartial();
          reject(new TaskCancelledError());
          return;
        }
        cleanupPartial();
        const tail = stderrTail(stderr);
        reject(
          new Error(
            `${err?.message ?? err}${tail ? `\nffmpeg stderr:\n${tail}` : ''}`,
          ),
        );
      })
      .save(outPath);
  });
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** Data chunk start offset (bytes). */
  dataOffset: number;
  /** Data chunk size (bytes). */
  dataBytes: number;
  durationMs: number;
}

/**
 * Parse WAV (RIFF) header: walk chunks to locate fmt/data, supporting preceding
 * chunks like LIST. Only supports PCM (format=1) and IEEE float (format=3) —
 * the pipeline contract standardizes on 16-bit PCM; float is supported for
 * tolerant reading (duration measurement remains accurate).
 */
export function readWavInfo(file: string): WavInfo {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) !== 12) {
      throw new Error(`not a wav file (too short): ${file}`);
    }
    if (
      head.toString('ascii', 0, 4) !== 'RIFF' ||
      head.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      throw new Error(`not a RIFF/WAVE file: ${file}`);
    }
    const fileSize = fs.fstatSync(fd).size;
    let offset = 12;
    let fmt: {
      sampleRate: number;
      channels: number;
      bitsPerSample: number;
    } | null = null;
    let dataOffset = -1;
    let dataBytes = -1;
    const chunkHead = Buffer.alloc(8);
    while (offset + 8 <= fileSize) {
      fs.readSync(fd, chunkHead, 0, 8, offset);
      const id = chunkHead.toString('ascii', 0, 4);
      const size = chunkHead.readUInt32LE(4);
      if (id === 'fmt ') {
        const body = Buffer.alloc(Math.min(size, 16));
        fs.readSync(fd, body, 0, body.length, offset + 8);
        const format = body.readUInt16LE(0);
        if (format !== 1 && format !== 3) {
          throw new Error(`unsupported wav format ${format}: ${file}`);
        }
        fmt = {
          channels: body.readUInt16LE(2),
          sampleRate: body.readUInt32LE(4),
          bitsPerSample: body.readUInt16LE(14),
        };
      } else if (id === 'data') {
        dataOffset = offset + 8;
        // Streaming WAV writers may declare 0xFFFFFFFF or 0: clamp to actual file size.
        dataBytes =
          size === 0 || offset + 8 + size > fileSize
            ? fileSize - offset - 8
            : size;
      }
      // Chunks are 2-byte aligned.
      offset += 8 + size + (size % 2);
      if (fmt && dataOffset >= 0) break;
    }
    if (!fmt || dataOffset < 0) {
      throw new Error(`wav missing fmt/data chunk: ${file}`);
    }
    const bytesPerSecond =
      fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
    return {
      ...fmt,
      dataOffset,
      dataBytes,
      durationMs:
        bytesPerSecond > 0
          ? Math.round((dataBytes / bytesPerSecond) * 1000)
          : 0,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Measured WAV duration (ms) — input to the alignment engine recheck decision. */
export function wavDurationMs(file: string): number {
  return readWavInfo(file).durationMs;
}

/**
 * Raw 16-bit PCM (mono, little-endian) → WAV file on disk (prepend 44-byte header,
 * zero ffmpeg transcoding). Used by cloud engines like ElevenLabs that output raw PCM.
 * Returns duration (ms) computed from byte count.
 */
export function writePcmAsWav(
  pcm: Buffer,
  sampleRate: number,
  outPath: string,
): number {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`writePcmAsWav: invalid sampleRate ${sampleRate}`);
  }
  const dataBytes = pcm.length - (pcm.length % 2);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    Buffer.concat([
      buildWavHeader(dataBytes, sampleRate, 1, 16),
      pcm.subarray(0, dataBytes),
    ]),
  );
  return Math.round((dataBytes / 2 / sampleRate) * 1000);
}

/**
 * atempo chain decomposition: each stage is bounded to [0.5, 2.0] and chained
 * automatically when outside (3.0 → [2.0, 1.5]; 0.4 → [0.5, 0.8]). Pure function for unit tests.
 */
export function buildAtempoChain(factor: number): number[] {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new Error(`invalid atempo factor: ${factor}`);
  }
  const chain: number[] = [];
  let f = factor;
  while (f > 2.0) {
    chain.push(2.0);
    f /= 2.0;
  }
  while (f < 0.5) {
    chain.push(0.5);
    f /= 0.5;
  }
  // Omit residual factor when close to 1 (avoids unnecessary resampling stage).
  if (Math.abs(f - 1) > 1e-3 || chain.length === 0) chain.push(f);
  return chain.map((v) => Math.round(v * 1000) / 1000);
}

/**
 * Arbitrary audio (mp3/opus/wav...) → 16-bit PCM mono WAV (normalized to 24kHz).
 * Cloud TTS formats vary (and even WAV outputs have differing sample rates);
 * normalizing here guarantees assembleTrack's uniform format precondition and preview consistency.
 */
export async function transcodeToPcm16Wav(
  src: string,
  dst: string,
  opts?: { sampleRate?: number; signal?: AbortSignal },
): Promise<void> {
  const command = ffmpeg(src)
    .audioFrequency(opts?.sampleRate ?? 24000)
    .audioChannels(1)
    .audioCodec('pcm_s16le')
    .outputOptions('-y');
  await runSave(command, dst, opts?.signal);
}

/** Pitch-preserving tempo change, retaining the source sample rate. */
export async function atempoWav(
  src: string,
  dst: string,
  factor: number,
  signal?: AbortSignal,
): Promise<void> {
  const filters = buildAtempoChain(factor).map((f) => `atempo=${f}`);
  const command = ffmpeg(src)
    .audioFilters(filters)
    .audioCodec('pcm_s16le')
    .outputOptions('-y');
  await runSave(command, dst, signal);
}

/** Flush the final analysis window before bounding a small automatic fit. */
export async function fitSpeechWav(
  src: string,
  dst: string,
  targetMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const measured = wavDurationMs(src);
  const factor = measured / targetMs;
  if (!Number.isFinite(factor) || factor <= 1 || factor > 1.15 + 1e-9)
    throw new Error('Automatic speech fitting is limited to 15%');
  await runSave(
    ffmpeg(src)
      .audioFilters([
        'apad=pad_dur=0.1',
        `atempo=${factor.toFixed(12)}`,
        'apad',
        `atrim=duration=${targetMs / 1000}`,
      ])
      .audioCodec('pcm_s16le')
      .outputOptions('-y'),
    dst,
    signal,
  );
}

/** Portable FFmpeg pitch shift plus tempo correction, retaining the source sample rate. */
export async function applySpeakerSettingsWav(
  src: string,
  dst: string,
  settings: import('../../../types/dubbing').DubbingSpeakerSettings,
  signal?: AbortSignal,
): Promise<void> {
  assertDubbingSpeakerSettings(settings);
  const { sampleRate } = readWavInfo(src);
  const shiftedRate = Math.round(sampleRate * 2 ** (settings.pitch / 12));
  const pitchRatio = shiftedRate / sampleRate;
  const filters = settings.pitch
    ? [`asetrate=${shiftedRate}`, `aresample=${sampleRate}`]
    : [];
  filters.push(
    ...buildAtempoChain(settings.speed / pitchRatio).map(
      (factor) => `atempo=${factor}`,
    ),
  );
  await runSave(
    ffmpeg(src)
      .audioFilters(filters)
      .audioFrequency(sampleRate)
      .audioCodec('pcm_s16le')
      .outputOptions('-y'),
    dst,
    signal,
  );
}

export async function trimPreviewWav(
  src: string,
  dst: string,
  durationMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await runSave(
    ffmpeg(src)
      .duration(durationMs / 1000)
      .audioCodec('pcm_s16le')
      .outputOptions('-y'),
    dst,
    signal,
  );
}

// ── Slot assembly (PCM-level, zero ffmpeg) ────────────────────────────────────

export interface TrackSegment {
  wavPath: string;
  /** Start time on the assembled timeline (ms). */
  targetStartMs: number;
  /** Truncation cap (ms): slot end when overflow=truncate; omitted means no truncation. */
  maxDurationMs?: number;
}

/**
 * Assemble per-cue dubbing WAVs into a complete audio track according to the slot plan:
 * pad gaps with silence, optionally truncate, and optionally pad the tail to totalDurationMs.
 * **Sample-accurate PCM assembly** (writes bytes directly without ffmpeg concat):
 * ms rounding across ffmpeg concat segments accumulates drift, whereas sample-level
 * positioning anchors every segment to the absolute timeline.
 * Precondition: all segment WAVs share sample rate / mono / 16-bit (from the same engine + normalized on cloud save).
 */
export async function assembleTrack(
  segments: TrackSegment[],
  outPath: string,
  opts?: { totalDurationMs?: number; signal?: AbortSignal },
): Promise<{ durationMs: number; sampleRate: number }> {
  if (segments.length === 0) throw new Error('assembleTrack: empty segments');
  const ordered = [...segments].sort(
    (a, b) => a.targetStartMs - b.targetStartMs,
  );
  const infos = ordered.map((s) => readWavInfo(s.wavPath));
  const { sampleRate, channels, bitsPerSample } = infos[0];
  if (channels !== 1 || bitsPerSample !== 16) {
    throw new Error(
      `assembleTrack expects 16-bit mono wav, got ${bitsPerSample}-bit ${channels}ch: ${ordered[0].wavPath}`,
    );
  }
  for (let i = 1; i < infos.length; i++) {
    if (
      infos[i].sampleRate !== sampleRate ||
      infos[i].channels !== channels ||
      infos[i].bitsPerSample !== bitsPerSample
    ) {
      throw new Error(
        `assembleTrack: segment format mismatch (${infos[i].sampleRate}Hz/${infos[i].channels}ch vs ${sampleRate}Hz/${channels}ch): ${ordered[i].wavPath}`,
      );
    }
  }

  const bytesPerSample = 2;
  const msToBytes = (ms: number) =>
    // Round sample count before converting to bytes to preserve 16-bit alignment.
    Math.round((ms / 1000) * sampleRate) * bytesPerSample;

  // Precompute total length: explicit totalDurationMs or natural end of the last segment.
  let totalBytes = 0;
  const placed = ordered.map((seg, i) => {
    const startByte = msToBytes(seg.targetStartMs);
    let dataBytes = infos[i].dataBytes;
    if (seg.maxDurationMs !== undefined) {
      dataBytes = Math.min(dataBytes, msToBytes(seg.maxDurationMs));
    }
    dataBytes -= dataBytes % bytesPerSample;
    totalBytes = Math.max(totalBytes, startByte + dataBytes);
    return { startByte, dataBytes, info: infos[i], wavPath: seg.wavPath };
  });
  if (opts?.totalDurationMs !== undefined) {
    totalBytes = Math.max(totalBytes, msToBytes(opts.totalDurationMs));
  }

  const cleanupPartial = () => {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      /* ignore */
    }
  };

  const out = fs.createWriteStream(outPath);
  const write = (buf: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(new TaskCancelledError());
        return;
      }
      out.write(buf, (err) => (err ? reject(err) : resolve()));
    });

  try {
    await write(
      buildWavHeader(totalBytes, sampleRate, channels, bitsPerSample),
    );
    const SILENCE_CHUNK = Buffer.alloc(64 * 1024);
    let cursor = 0;
    const writeSilence = async (bytes: number) => {
      let left = bytes;
      while (left > 0) {
        const n = Math.min(left, SILENCE_CHUNK.length);
        await write(
          n === SILENCE_CHUNK.length
            ? SILENCE_CHUNK
            : SILENCE_CHUNK.subarray(0, n),
        );
        left -= n;
      }
    };

    for (const p of placed) {
      // Planning guarantees no overlap; clamp negative gaps from rounding noise to 0 (flush against previous end).
      const gap = Math.max(0, p.startByte - cursor);
      await writeSilence(gap);
      cursor += gap;

      const fd = fs.openSync(p.wavPath, 'r');
      try {
        const buf = Buffer.alloc(256 * 1024);
        let readOffset = p.info.dataOffset;
        let left = p.dataBytes;
        while (left > 0) {
          const n = fs.readSync(
            fd,
            buf,
            0,
            Math.min(left, buf.length),
            readOffset,
          );
          if (n <= 0) break;
          await write(buf.subarray(0, n));
          readOffset += n;
          left -= n;
          cursor += n;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    await writeSilence(Math.max(0, totalBytes - cursor));
    await new Promise<void>((resolve, reject) => {
      out.end((err: unknown) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    cleanupPartial();
    throw err;
  }

  return {
    durationMs: Math.round((totalBytes / bytesPerSample / sampleRate) * 1000),
    sampleRate,
  };
}

function buildWavHeader(
  dataBytes: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

// ── Output formats (ffmpeg muxing) ────────────────────────────────────────────

/**
 * Multi-track WAV → single-track WAV (mixdown step for overlapping cues):
 * `amix normalize=0` preserves track levels + `alimiter` prevents clipping when voices overlap,
 * outputting 16-bit PCM WAV for downstream background-mix / output format reuse.
 * Throws on a single input (caller should skip mixing).
 */
export async function amixWavs(
  inputs: string[],
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (inputs.length < 2) {
    throw new Error(`amixWavs expects >=2 inputs, got ${inputs.length}`);
  }
  const command = ffmpeg(inputs[0]);
  for (const input of inputs.slice(1)) command.input(input);
  const labels = inputs.map((_, i) => `[${i}:a]`).join('');
  command
    .complexFilter([
      `${labels}amix=inputs=${inputs.length}:duration=longest:normalize=0[mixed]`,
      '[mixed]alimiter=limit=0.95:level=disabled[out]',
    ])
    .outputOptions(['-map', '[out]', '-c:a', 'pcm_s16le', '-y']);
  await runSave(command, outPath, signal);
}

/** WAV → MP3 (audio-only MP3 preset; 128k is plenty for mono speech). */
export async function encodeMp3(
  srcWav: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const command = ffmpeg(srcWav)
    .audioCodec('libmp3lame')
    .audioBitrate('128k')
    .outputOptions('-y');
  await runSave(command, outPath, signal);
}

/**
 * Replace audio track: copy video and subtitle streams, replace audio with dubbed track (AAC).
 * Omit `-shortest` — the dubbed track is padded to media duration by assembleTrack.
 */
export async function replaceAudioTrack(
  videoPath: string,
  dubWavPath: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const command = ffmpeg(videoPath)
    .input(dubWavPath)
    .outputOptions([
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '0:s?',
      '-c:v',
      'copy',
      '-c:s',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-y',
    ]);
  await runSave(command, outPath, signal);
}

/**
 * Ducking mix: original audio is attenuated by sidechaincompress while dubbed speech is active,
 * remaining untouched otherwise; attenuated original + dubbed track are summed via amix
 * (normalize=0 preserves levels). Video stream is copied.
 */
export async function duckMixIntoVideo(
  videoPath: string,
  dubWavPath: string,
  outPath: string,
  opts?: { signal?: AbortSignal; duckRatio?: number },
): Promise<void> {
  const ratio = opts?.duckRatio ?? 8;
  const command = ffmpeg(videoPath)
    .input(dubWavPath)
    .complexFilter([
      // Split dubbed audio: one branch drives sidechain compression, the other goes to final mix.
      '[1:a]asplit=2[sc][dub]',
      `[0:a][sc]sidechaincompress=threshold=0.03:ratio=${ratio}:attack=20:release=300[bg]`,
      '[bg][dub]amix=inputs=2:duration=first:normalize=0[mix]',
    ])
    .outputOptions([
      '-map',
      '0:v',
      '-map',
      '[mix]',
      '-map',
      '0:s?',
      '-c:v',
      'copy',
      '-c:s',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-y',
    ]);
  await runSave(command, outPath, opts?.signal);
}

/** WAV → AAC (M4A): pre-encoding step for addAudioTrack (pure stream copy during muxing, unambiguous stream index). */
async function encodeAac(
  srcWav: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const command = ffmpeg(srcWav)
    .audioCodec('aac')
    .audioBitrate('192k')
    .outputOptions('-y');
  await runSave(command, outPath, signal);
}

/**
 * Add audio track (multi-track MKV): copy all streams from the source video + append dubbed audio track.
 * Two-step process: encode dubbed WAV to a temp AAC file first, then mux all streams with `-c copy` —
 * avoids output stream index misalignment with `-c:a:N` when the source video has multiple audio tracks.
 */
export async function addAudioTrack(
  videoPath: string,
  dubWavPath: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const aacTemp = path.join(
    path.dirname(outPath),
    `.dub-track-${Date.now()}.m4a`,
  );
  try {
    await encodeAac(dubWavPath, aacTemp, signal);
    const command = ffmpeg(videoPath)
      .input(aacTemp)
      .outputOptions(['-map', '0', '-map', '1:a', '-c', 'copy', '-y']);
    await runSave(command, outPath, signal);
  } finally {
    try {
      if (fs.existsSync(aacTemp)) fs.unlinkSync(aacTemp);
    } catch {
      /* ignore */
    }
  }
}
