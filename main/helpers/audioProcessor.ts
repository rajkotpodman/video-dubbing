import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { logMessage } from './storeManager';
import { getMd5, ensureTempDir, timemarkToSeconds } from './fileUtils';
import { getAudioCacheKey } from './audioCacheKey';
import { FIRST_AUDIO_STREAM } from './audioStreamSelection';
import { getTaskContext, TaskCancelledError } from './taskContext';
import { energySpeechSegments } from './subtitleTiming';
import { computeChunkBoundaries } from './cloudAudioChunking';
import { stderrTail, toFriendlyFfmpegError } from './ffmpegErrorUtils';
import { readWavInfo, type WavInfo } from './dubbing/audioPipeline';
import { windowFrameDb } from './wavWindowEnergy';
import {
  planEvenChunkTargets,
  pickSilenceCut,
  boundariesFromCuts,
  CUT_SEARCH_WINDOW_SECONDS,
  type ChunkPlanOptions,
} from './builtinAudioChunking';

// Set ffmpeg path
const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
ffmpeg.setFfmpegPath(ffmpegPath);

/** Running extraction processes: fileUuid -> fluent-ffmpeg command (killed on cancellation) */
const runningCommands = new Map<string, ReturnType<typeof ffmpeg>>();

/** Terminate ffmpeg extraction processes for the specified files on cancellation */
export function killFfmpegForFiles(fileUuids: string[]) {
  for (const uuid of fileUuids) {
    const command = runningCommands.get(uuid);
    if (!command) continue;
    try {
      command.kill('SIGKILL');
      logMessage(
        `ffmpeg extraction killed for cancelled file ${uuid}`,
        'warning',
      );
    } catch (error) {
      logMessage(`ffmpeg kill failed: ${error}`, 'warning');
    }
    runningCommands.delete(uuid);
  }
}

/**
 * Extract audio using ffmpeg
 */
export const extractAudio = (
  videoPath,
  audioPath,
  event = null,
  file = null,
) => {
  const onProgress = (percent = 0) => {
    const safePercent = Math.min(Math.max(Math.round(percent), 0), 100);
    logMessage(`extract audio progress ${safePercent}%`, 'info');
    if (event && file) {
      event.sender.send(
        'taskProgressChange',
        file,
        'extractAudio',
        safePercent,
      );
    }
  };
  // Capture context synchronously: avoid relying on ALS propagation across emitters in callbacks
  const taskContext = getTaskContext();
  const fileUuid = file?.uuid || taskContext?.fileUuid;
  const signal = taskContext?.signal;

  const unregister = () => {
    if (fileUuid) runningCommands.delete(fileUuid);
  };

  return new Promise((resolve, reject) => {
    // fluent-ffmpeg's progress.percent is always undefined on some platforms / newer ffmpeg versions,
    // so read total media duration from codecData and compute percentage from progress.timemark (issue #291).
    let totalDurationSec = 0;
    try {
      const command = ffmpeg(`${videoPath}`)
        .audioFrequency(16000)
        .audioChannels(1)
        .audioCodec('pcm_s16le')
        .outputOptions(['-map', FIRST_AUDIO_STREAM, '-y'])
        .on('start', function (str) {
          onProgress(0);
          logMessage(`extract audio start ${str}`, 'info');
        })
        .on('codecData', function (data) {
          totalDurationSec = timemarkToSeconds(data?.duration);
          // Also record media duration so subsequent taskFileChange persists it for inline metadata display
          if (file && totalDurationSec > 0) {
            file.duration = totalDurationSec;
          }
        })
        .on('progress', function (progress) {
          let percent = progress.percent;
          if (
            (percent === undefined ||
              percent === null ||
              Number.isNaN(percent) ||
              percent <= 0) &&
            totalDurationSec > 0 &&
            progress.timemark
          ) {
            percent =
              (timemarkToSeconds(progress.timemark) / totalDurationSec) * 100;
          }
          onProgress(percent || 0);
        })
        .on('end', function (str) {
          unregister();
          logMessage(`extract audio done!`, 'info');
          onProgress(100);
          resolve(true);
        })
        .on('error', function (err, _stdout, stderr) {
          unregister();
          if (signal?.aborted) {
            // Killed due to user cancellation: clean up partial output and return along cancellation path
            try {
              if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
            } catch (cleanupErr) {
              logMessage(
                `cleanup partial audio failed: ${cleanupErr}`,
                'warning',
              );
            }
            logMessage(`extract audio cancelled`, 'warning');
            reject(new TaskCancelledError());
            return;
          }
          const tail = stderrTail(stderr);
          logMessage(
            `extract audio error: ${err}${tail ? `\nffmpeg stderr:\n${tail}` : ''}`,
            'error',
          );
          reject(toFriendlyFfmpegError(err, stderr));
        });
      if (fileUuid) runningCommands.set(fileUuid, command);
      command.save(`${audioPath}`);
    } catch (err) {
      unregister();
      logMessage(`ffmpeg extract audio error: ${err}`, 'error');
      reject(`${err}: ffmpeg extract audio error!`);
    }
  });
};

/**
 * Extract audio from video
 */
export async function extractAudioFromVideo(event, file) {
  const { filePath } = file;
  event.sender.send('taskFileChange', { ...file, extractAudio: 'loading' });
  const tempDir = ensureTempDir();

  logMessage(`tempDir: ${tempDir}`, 'info');
  // Cache key includes file size and mtime: replacing a video at the same path won't hit stale cached audio (issue #510).
  // If file stats cannot be read (null), we cannot prove the cache still matches the current file: skip reuse and re-extract.
  const cacheKey = file.taskRunId ? null : getAudioCacheKey(filePath);
  const md5FileName = cacheKey ?? getMd5(filePath);
  const tempAudioFile = file.taskRunId
    ? path.join(file.directory, 'extracted-audio.wav')
    : path.join(tempDir, `${md5FileName}.wav`);
  file.tempAudioFile = tempAudioFile;

  if (cacheKey && fs.existsSync(tempAudioFile)) {
    logMessage(`Using existing audio file: ${tempAudioFile}`, 'info');
    event.sender.send('taskFileChange', { ...file, extractAudio: 'done' });
    return tempAudioFile;
  }
  if (!cacheKey) {
    logMessage(
      file.taskRunId
        ? `audio cache managed by task run: ${file.taskRunId}`
        : `audio cache bypassed, cannot stat source: ${filePath}`,
      file.taskRunId ? 'info' : 'warning',
    );
  }

  await extractAudio(filePath, tempAudioFile, event, file);
  event.sender.send('taskFileChange', { ...file, extractAudio: 'done' });
  return tempAudioFile;
}

// The probe function was moved to a standalone module depending only on ffmpeg-static (for easier unit testing and pre-start batch probing);
// re-exported here unchanged so the pipeline and existing test mocks keep the same import path.
export { probeEmbeddedSubtitles } from './embeddedSubtitleProbe';

/**
 * Extract the specified embedded subtitle track as SRT (-map 0:s:N -c:s srt). Reuses runningCommands to support cancellation;
 * progress is reported under the extractAudio step. Cleans up partial output on failure/cancellation.
 */
export const extractEmbeddedSubtitle = (
  videoPath: string,
  subIndex: number,
  outPath: string,
  event = null,
  file = null,
): Promise<void> => {
  const onProgress = (percent = 0) => {
    const safePercent = Math.min(Math.max(Math.round(percent), 0), 100);
    if (event && file) {
      event.sender.send(
        'taskProgressChange',
        file,
        'extractAudio',
        safePercent,
      );
    }
  };
  const taskContext = getTaskContext();
  const fileUuid = file?.uuid || taskContext?.fileUuid;
  const signal = taskContext?.signal;
  const unregister = () => {
    if (fileUuid) runningCommands.delete(fileUuid);
  };
  const cleanupPartial = () => {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch (err) {
      logMessage(`cleanup partial subtitle failed: ${err}`, 'warning');
    }
  };

  return new Promise((resolve, reject) => {
    try {
      const command = ffmpeg(`${videoPath}`)
        .outputOptions(['-map', `0:s:${subIndex}`, '-c:s', 'srt', '-y'])
        .on('start', function (str) {
          onProgress(0);
          logMessage(`extract embedded subtitle start ${str}`, 'info');
        })
        .on('progress', function (progress) {
          onProgress(progress?.percent || 0);
        })
        .on('end', function () {
          unregister();
          onProgress(100);
          logMessage(`extract embedded subtitle done!`, 'info');
          resolve();
        })
        .on('error', function (err, _stdout, stderr) {
          unregister();
          cleanupPartial();
          if (signal?.aborted) {
            logMessage(`extract embedded subtitle cancelled`, 'warning');
            reject(new TaskCancelledError());
            return;
          }
          const tail = stderrTail(stderr);
          logMessage(
            `extract embedded subtitle error: ${err}${tail ? `\nffmpeg stderr:\n${tail}` : ''}`,
            'error',
          );
          reject(err);
        });
      if (fileUuid) runningCommands.set(fileUuid, command);
      command.save(`${outPath}`);
    } catch (err) {
      unregister();
      cleanupPartial();
      logMessage(`ffmpeg extract embedded subtitle error: ${err}`, 'error');
      reject(err);
    }
  });
};

// ===========================================================================
// Cloud ASR audio preparation: compress to fit size limits + split on silence to fit duration/size limits.
// Local transcription path is unaffected — always keeps the original 16kHz mono WAV (required by energy analysis / tail trimming).
// ===========================================================================

/** Safe cloud upload size limit (most OpenAI-compatible endpoints cap at 25MB; 24MB leaves headroom). */
export const CLOUD_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
/** Max duration per chunk (seconds): 600s of 16kHz mono PCM WAV ≈ 18MB, safely within the limit. */
export const CLOUD_MAX_CHUNK_SECONDS = 600;

export interface PreparedCloudAudio {
  /** Upload-ready audio path (original WAV or compressed mp3). */
  path: string;
  /** Whether this is a compressed output (when true, cleanup deletes the temporary file). */
  compressed: boolean;
  /** File size (bytes). */
  sizeBytes: number;
  /** Clean up temporary output (no-op when original WAV is passed through). */
  cleanup: () => void;
}

export interface CloudAudioChunk {
  path: string;
  /** Start offset of this chunk in the original audio (seconds), used to stitch timelines back together. */
  startOffsetSec: number;
  /** End time of this chunk in the original audio (seconds), used to synthesize cue spans when falling back without timestamps. */
  endOffsetSec: number;
}

function fileSizeBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Run a fluent-ffmpeg command and write to disk; supports cancellation via AbortSignal (kills process + cleans up partial output). */
function runFfmpegSave(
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
        const tail = stderrTail(stderr);
        if (tail) {
          logMessage(`ffmpeg save error stderr:\n${tail}`, 'error');
        }
        reject(err);
      })
      .save(outPath);
  });
}

/**
 * Compress audio to mp3 (mono 16kHz, low bitrate) to significantly reduce upload size. Transcription timestamps come from the model rather than the container format,
 * so mp3 does not degrade word/segment-level timestamp quality. Returns the path to the compressed temporary file.
 */
async function compressToMp3(
  srcWav: string,
  signal?: AbortSignal,
): Promise<string> {
  const outPath = path.join(ensureTempDir(), `cloud-asr-${uuidv4()}.mp3`);
  logMessage(`cloud ASR: compressing audio -> ${outPath}`, 'info');
  const command = ffmpeg(srcWav)
    .audioFrequency(16000)
    .audioChannels(1)
    .audioCodec('libmp3lame')
    .audioBitrate('32k')
    .outputOptions('-y');
  await runFfmpegSave(command, outPath, signal);
  return outPath;
}

/**
 * Prepare audio for cloud upload:
 * - Original WAV <= limit -> return as-is (lossless, preserves word-level timestamps, cleanup is a no-op);
 * - Exceeds limit -> compress to mp3 and return (may still exceed limit; ultra-long audio falls back to chunking by caller).
 */
export async function prepareCloudAudio(
  audioPath: string,
  opts?: { maxBytes?: number; signal?: AbortSignal },
): Promise<PreparedCloudAudio> {
  const maxBytes = opts?.maxBytes ?? CLOUD_MAX_UPLOAD_BYTES;
  const originalSize = fileSizeBytes(audioPath);
  if (originalSize > 0 && originalSize <= maxBytes) {
    return {
      path: audioPath,
      compressed: false,
      sizeBytes: originalSize,
      cleanup: () => {},
    };
  }

  const compressedPath = await compressToMp3(audioPath, opts?.signal);
  const compressedSize = fileSizeBytes(compressedPath);
  return {
    path: compressedPath,
    compressed: true,
    sizeBytes: compressedSize,
    cleanup: () => {
      try {
        if (fs.existsSync(compressedPath)) fs.unlinkSync(compressedPath);
      } catch (err) {
        logMessage(
          `cloud ASR: cleanup compressed audio failed: ${err}`,
          'warning',
        );
      }
    },
  };
}

/**
 * Split audio at silence into multiple WAV chunks <= maxChunkSeconds (reuses energy-based silence boundary detection).
 * Each chunk remains 16kHz mono PCM WAV and is returned with its start offset for timeline stitching.
 * Cannot analyze (empty energy) -> return a single full-length chunk (graceful fallback, non-blocking).
 */
export async function splitBySilence(
  audioPath: string,
  opts?: { maxChunkSeconds?: number; signal?: AbortSignal },
): Promise<CloudAudioChunk[]> {
  const maxChunkSeconds = opts?.maxChunkSeconds ?? CLOUD_MAX_CHUNK_SECONDS;
  const segments = energySpeechSegments(audioPath);
  const totalDurationSec = segments.length
    ? segments[segments.length - 1].end
    : 0;
  const boundaries = computeChunkBoundaries(
    segments,
    totalDurationSec,
    maxChunkSeconds,
  );

  if (boundaries.length <= 1) {
    return [
      { path: audioPath, startOffsetSec: 0, endOffsetSec: totalDurationSec },
    ];
  }

  return cutWavByBoundaries(audioPath, boundaries, 'cloud-asr-chunk', {
    signal: opts?.signal,
  });
}

/**
 * Cut 16kHz mono PCM WAV chunks along a boundary list using ffmpeg (shared executor for splitBySilence and built-in engine
 * long-audio chunking). Cleans up already-written chunks on failure/cancellation to avoid leftovers.
 */
async function cutWavByBoundaries(
  audioPath: string,
  boundaries: Array<{ start: number; end: number }>,
  filePrefix: string,
  opts?: { signal?: AbortSignal },
): Promise<CloudAudioChunk[]> {
  const tempDir = ensureTempDir();
  const chunks: CloudAudioChunk[] = [];
  try {
    for (const b of boundaries) {
      if (opts?.signal?.aborted) throw new TaskCancelledError();
      const outPath = path.join(tempDir, `${filePrefix}-${uuidv4()}.wav`);
      const command = ffmpeg(audioPath)
        .setStartTime(b.start)
        .setDuration(Math.max(0.1, b.end - b.start))
        .audioFrequency(16000)
        .audioChannels(1)
        .audioCodec('pcm_s16le')
        .outputOptions('-y');
      await runFfmpegSave(command, outPath, opts?.signal);
      chunks.push({
        path: outPath,
        startOffsetSec: b.start,
        endOffsetSec: b.end,
      });
    }
  } catch (error) {
    for (const c of chunks) {
      try {
        if (fs.existsSync(c.path)) fs.unlinkSync(c.path);
      } catch {
        /* ignore */
      }
    }
    throw error;
  }
  return chunks;
}

/**
 * Built-in engine long-audio chunking: split along caller-precomputed "silence-aligned" boundaries (16kHz mono PCM WAV),
 * returning chunk list with start offsets for transcription result stitching. Caller owns cleanup (cleanupCloudChunks).
 */
export async function splitWavAtBoundaries(
  audioPath: string,
  boundaries: Array<{ start: number; end: number }>,
  opts?: { signal?: AbortSignal },
): Promise<CloudAudioChunk[]> {
  return cutWavByBoundaries(audioPath, boundaries, 'builtin-chunk', opts);
}

/**
 * Built-in engine long-audio chunk preparation (crash fix: single allocations >=2GiB are rejected by Electron PartitionAlloc;
 * ~9.3h of 16kHz audio resized in one shot inside the addon inevitably crashes):
 *  - duration <= activation threshold (4h) -> null, take original single-pass transcription path (zero change for typical content);
 *  - exceeds threshold -> choose balanced ~1h target cut points, snap each cut within ±45s to the "midpoint of the longest silence run"
 *    (avoids splitting a complete utterance in two), cut with ffmpeg and return chunk list with offsets.
 * Unparseable WAV header -> null (preserve legacy behavior, let addon handle it directly).
 * `plan` can override default activation threshold / chunk duration: when audio is fed to the addon as a PCM buffer (non-ASCII paths on Windows),
 * the buffer is copied several times, requiring earlier chunking to cap memory usage.
 */
export async function prepareBuiltinChunks(
  audioPath: string,
  opts?: { signal?: AbortSignal; plan?: ChunkPlanOptions },
): Promise<CloudAudioChunk[] | null> {
  let info: WavInfo;
  try {
    info = readWavInfo(audioPath);
  } catch (error) {
    logMessage(
      `builtin chunking: unreadable wav header, fallback to single pass (${error})`,
      'warning',
    );
    return null;
  }
  const durationSec = info.durationMs / 1000;
  const targets = planEvenChunkTargets(durationSec, opts?.plan);
  if (targets.length === 0) return null;

  const cuts = targets.map((target) => {
    const winStart = Math.max(0, target - CUT_SEARCH_WINDOW_SECONDS);
    const winEnd = Math.min(durationSec, target + CUT_SEARCH_WINDOW_SECONDS);
    try {
      const window = windowFrameDb(audioPath, info, winStart, winEnd);
      if (!window) return target;
      return pickSilenceCut(
        window.frameDb,
        window.frameDurationSec,
        winStart,
        target,
      );
    } catch (error) {
      logMessage(
        `builtin chunking: window energy analysis failed at ${target.toFixed(1)}s, cutting at target (${error})`,
        'warning',
      );
      return target;
    }
  });
  const boundaries = boundariesFromCuts(durationSec, cuts);
  if (boundaries.length < 2) return null;

  logMessage(
    `builtin long-audio chunking: ${durationSec.toFixed(0)}s -> ${boundaries.length} chunks [${boundaries
      .map((b) => `${b.start.toFixed(1)}-${b.end.toFixed(1)}`)
      .join(', ')}]`,
    'info',
  );
  return splitWavAtBoundaries(audioPath, boundaries, opts);
}

/** Clean up temporary chunk files (skipping the original audio path itself). */
export function cleanupCloudChunks(
  chunks: CloudAudioChunk[],
  keepPath?: string,
): void {
  for (const c of chunks) {
    if (keepPath && c.path === keepPath) continue;
    try {
      if (fs.existsSync(c.path)) fs.unlinkSync(c.path);
    } catch (err) {
      logMessage(`cloud ASR: cleanup chunk failed: ${err}`, 'warning');
    }
  }
}
