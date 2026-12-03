/**
 * Unified compose engine - execution layer.
 *
 * Responsibility: resolves ComposeConfig into an executable plan (hardcoded subtitle filter/encoding parameters, temp files),
 * runs the prep step and main ffmpeg command (progress/cancellation/partial-output cleanup), and automatically falls back
 * to libx264 on hardware encoding failure for one retry (per existing subtitle-burn-encoding requirements, keeping audio track config unchanged).
 *
 * Migrated and generalized from subtitleMerger.mergeSubtitleToVideo (which previously only supported
 * "subtitle x keep" combinations); subtitle filter and style helpers remain in subtitleMerger (shared with preview IPC).
 */

import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { logMessage } from '../storeManager';
import { timemarkToSeconds } from '../fileUtils';
import type {
  ComposeConfig,
  EncoderMode,
  HwEncoderId,
  MergeProgress,
  VideoQuality,
} from '../../../types/subtitleMerge';
import {
  VIDEO_QUALITY_CRF,
  HW_QUALITY_MAPPING,
  VT_BITRATE_QUALITY_FACTOR,
} from '../../../types/subtitleMerge';
import {
  getHwAccelInfo,
  buildHwCqArgs,
  buildVtBitrateArgs,
} from '../hwEncoderDetector';
import {
  MERGE_CANCELLED,
  buildAssForSubtitle,
  cleanupTempSubtitle,
  escapeSubtitlePath,
  getVideoInfo,
} from '../subtitleMerger';
import { buildAssStyleLine } from '../assStyleBuilder';
import { translatedAssFilter } from '../assCanvas';
import {
  buildComposePlan,
  type ComposePlan,
  type ComposePlanSubtitle,
} from './composeCommandBuilder';
import { createComposeOutput } from './composeOutput';
import { withFfmpegFailureReason } from './ffmpegFailure';
import { stderrTail } from '../ffmpegErrorUtils';
import { scanEmbeddedSubtitles } from '../toolbox/embeddedSubtitleExtractor';
import { probeVideoInfo } from '../toolbox/videoTrimmer';
import { assertValidSubtitleStyle } from '../../../types/subtitleStyleValidation';
import { assertComposeOutputWritable } from '../../../types/composeContainer';
import { prepareSubtitleFonts } from '../fontResolver';
import { COMPATIBLE_PIXEL_FORMAT } from '../videoEncoding';

const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
ffmpeg.setFfmpegPath(ffmpegPath);

/** Number of trailing ffmpeg output lines written to logs on failure */
const FAILURE_LOG_LINES = 40;

/** 4K (height >= 1800) adds +2 CRF on top of the quality preset: perceptual quality redundancy at high pixel density helps control file size */
const CRF_4K_HEIGHT_THRESHOLD = 1800;
const CRF_4K_ADJUSTMENT = 2;

/** VT bitrate mode: estimated video share of total bitrate (deducting audio and other non-video streams) */
const VT_AUDIO_DEDUCTION = 0.85;

/** Resolved video encoding plan (for the hard-subtitle branch) */
interface ResolvedVideoEncoding {
  /** Actually selected encoder */
  encoder: 'libx264' | HwEncoderId;
  /** Complete video encoding arguments starting from -c:v */
  args: string[];
  /** Hardware encoders only accept 8-bit 4:2:0: append format=nv12 to the filter chain */
  needsNv12: boolean;
}

/** Delete partially written output file after failure or cancellation so no incomplete artifact remains */
function cleanupPartialOutput(outputPath: string): void {
  try {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
      logMessage(`Removed incomplete output file: ${outputPath}`, 'info');
    }
  } catch (cleanupErr) {
    logMessage(`Failed to remove incomplete output file: ${cleanupErr}`, 'warning');
  }
}

/**
 * Log the tail of ffmpeg stderr on failure. UI and error messages only show the distilled reason,
 * while full context (input streams, filter, and encoder state) is preserved in logs for debugging.
 */
function logFfmpegFailureOutput(stderr?: string | null): void {
  const tail = stderrTail(stderr ?? undefined, FAILURE_LOG_LINES);
  if (!tail) return;
  logMessage(
    `FFmpeg failure output (last ${tail.split('\n').length} lines):\n${tail}`,
    'error',
  );
}

/** CPU encoding plan: libx264 + quality-preset CRF (with 4K offset), preserving existing behavior */
function buildCpuEncoding(
  videoQuality: VideoQuality,
  videoHeight: number,
): ResolvedVideoEncoding {
  const baseCrf = VIDEO_QUALITY_CRF[videoQuality] ?? VIDEO_QUALITY_CRF.original;
  const crfAdjustment =
    videoHeight >= CRF_4K_HEIGHT_THRESHOLD ? CRF_4K_ADJUSTMENT : 0;
  const crf = baseCrf + crfAdjustment;
  logMessage(
    `hardcode video quality: ${videoQuality} (encoder=libx264, base crf=${baseCrf}, ` +
      `resolution adjustment=${crfAdjustment > 0 ? `+${crfAdjustment} (height=${videoHeight})` : '0'}, final crf=${crf})`,
    'info',
  );
  return {
    encoder: 'libx264',
    args: [
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      String(crf),
      '-pix_fmt',
      COMPATIBLE_PIXEL_FORMAT,
    ],
    needsNv12: false,
  };
}

/** Clamp target bitrate for VT bitrate mode by resolution (fixed bounds to prevent blocky low-bitrate output and wasteful high bitrates) */
function clampVtBitrate(bitrate: number, videoHeight: number): number {
  let min = 800_000;
  let max = 16_000_000;
  if (videoHeight >= CRF_4K_HEIGHT_THRESHOLD) {
    min = 4_000_000;
    max = 50_000_000;
  } else if (videoHeight >= 900) {
    min = 1_500_000;
    max = 16_000_000;
  } else if (videoHeight > 0) {
    min = 500_000;
    max = 8_000_000;
  }
  return Math.min(Math.max(Math.round(bitrate), min), max);
}

/** Clamp constant-quality parameter to the encoder's scale (VT 1-100, nvenc/qsv 1-51) */
function clampHwCq(encoderId: HwEncoderId, value: number): number {
  const max = encoderId === 'h264_videotoolbox' ? 100 : 51;
  return Math.min(Math.max(Math.round(value), 1), max);
}

/**
 * Resolve the video encoding plan by encoder mode:
 * - cpu / omitted -> existing libx264 parameters;
 * - hardware -> probe cached encoder + quality mapping parameters; falls back to libx264 if probing or bitrate estimation fails.
 */
async function resolveVideoEncoding(params: {
  encoderMode: EncoderMode;
  videoQuality: VideoQuality;
  videoHeight: number;
  videoPath: string;
  durationSec: number;
}): Promise<ResolvedVideoEncoding> {
  const { encoderMode, videoQuality, videoHeight, videoPath, durationSec } =
    params;
  if (encoderMode !== 'hardware') {
    return buildCpuEncoding(videoQuality, videoHeight);
  }

  const hwInfo = await getHwAccelInfo();
  if (!hwInfo.available || !hwInfo.encoderId || !hwInfo.rateMode) {
    logMessage('Hardware acceleration unavailable (no supported encoder detected), falling back to CPU encoding', 'warning');
    return buildCpuEncoding(videoQuality, videoHeight);
  }
  const encoderId = hwInfo.encoderId;

  if (hwInfo.rateMode === 'bitrate') {
    // VT bitrate mode (Intel Mac, no constant-quality support): estimate target bitrate from source bitrate
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(videoPath).size;
    } catch {
      // Treat stat failure as 0 and fall through to fallback below
    }
    if (sizeBytes <= 0 || durationSec <= 0) {
      logMessage(
        'Hardware acceleration bitrate estimation failed (unable to get file size/duration), falling back to CPU encoding',
        'warning',
      );
      return buildCpuEncoding(videoQuality, videoHeight);
    }
    const totalBitrate = (sizeBytes * 8) / durationSec;
    const factor = VT_BITRATE_QUALITY_FACTOR[videoQuality] ?? 1.0;
    const target = clampVtBitrate(
      totalBitrate * VT_AUDIO_DEDUCTION * factor,
      videoHeight,
    );
    const maxrate = Math.round(target * 1.5);
    const bufsize = target * 2;
    logMessage(
      `hardcode video quality: ${videoQuality} (encoder=${encoderId}, mode=bitrate, ` +
        `source total=${Math.round(totalBitrate / 1000)}kbps, target=${Math.round(target / 1000)}kbps)`,
      'info',
    );
    return {
      encoder: encoderId,
      args: buildVtBitrateArgs(target, maxrate, bufsize),
      needsNv12: true,
    };
  }

  const mapping = HW_QUALITY_MAPPING[encoderId];
  const base = mapping.cq[videoQuality] ?? mapping.cq.original;
  const adjustment =
    videoHeight >= CRF_4K_HEIGHT_THRESHOLD ? mapping.fourKAdjustment : 0;
  const cq = clampHwCq(encoderId, base + adjustment);
  logMessage(
    `hardcode video quality: ${videoQuality} (encoder=${encoderId}, mode=cq, base=${base}, ` +
      `resolution adjustment=${adjustment !== 0 ? `${adjustment > 0 ? '+' : ''}${adjustment} (height=${videoHeight})` : '0'}, final=${cq})`,
    'info',
  );
  return {
    encoder: encoderId,
    args: buildHwCqArgs(encoderId, cq),
    needsNv12: true,
  };
}

/**
 * Probe video resolution and duration using bundled ffmpeg-static (ffprobe fallback).
 * getVideoInfo relies on system ffprobe (not bundled with the app), which many user environments lack;
 * `ffmpeg -i` stderr stream info is always available. Duration is used by VT bitrate mode to estimate source bitrate.
 */
function probeResolutionViaFfmpeg(
  videoPath: string,
): Promise<{ width: number; height: number; durationSec: number } | null> {
  return new Promise((resolve) => {
    const { execFile } =
      require('child_process') as typeof import('child_process');
    execFile(
      ffmpegPath,
      ['-hide_banner', '-i', videoPath],
      { timeout: 10000 },
      (_err, _stdout, stderr) => {
        const match = /Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(stderr || '');
        if (match) {
          const durationMatch =
            /Duration:\s*(\d{2,}:\d{2}:\d{2}(?:\.\d+)?)/.exec(stderr || '');
          resolve({
            width: Number(match[1]),
            height: Number(match[2]),
            durationSec: durationMatch
              ? timemarkToSeconds(durationMatch[1])
              : 0,
          });
        } else {
          resolve(null);
        }
      },
    );
  });
}

/** Write generated ASS text to the temp directory and return the temp file path (caller is responsible for cleanup) */
function writeTempAssFile(assContent: string): string {
  const tmpDir = path.join(os.tmpdir(), 'video-subtitle-master');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  const tmpPath = path.join(tmpDir, `burn_${randomUUID()}.ass`);
  fs.writeFileSync(tmpPath, assContent, { encoding: 'utf-8', flag: 'wx' });
  logMessage(`Generated temporary ASS subtitle file: ${tmpPath}`, 'info');
  return tmpPath;
}

/** Resolved hard-subtitle preparation result: plan input + temp files to clean up + context needed for fallback */
interface PreparedHardSubtitle {
  plan: ComposePlanSubtitle;
  encoder: ResolvedVideoEncoding['encoder'];
  tempFiles: string[];
  videoHeight: number;
  videoQuality: VideoQuality;
}

/** Runtime hooks: runner exposes the "kill current ffmpeg" cancellation handle to the queue */
export interface ComposeRunContext {
  beforePublish?: () => Promise<void>;
  jobId: string;
  onProgress?: (progress: MergeProgress) => void;
  /** Register cancellation handler (updated before each ffmpeg launch; invoked when the queue cancels) */
  setCancel: (cancel: () => void) => void;
}

/**
 * Execute a compose job. Returns the output path on success; throws Error(MERGE_CANCELLED) on user cancellation;
 * other failures rethrow the original error (final error progress is already emitted internally).
 */
export async function runComposeJob(
  config: ComposeConfig,
  ctx: ComposeRunContext,
): Promise<string> {
  const { videoPath, subtitle, audio } = config;
  let output: ReturnType<typeof createComposeOutput> | undefined;
  let outputPath = '';
  const publication = new AbortController();
  const tempFiles: string[] = [];
  let cancelled = false;
  let currentCommand: ReturnType<typeof ffmpeg> | null = null;

  ctx.setCancel(() => {
    cancelled = true;
    publication.abort();
    try {
      currentCommand?.kill('SIGKILL');
      logMessage('Compose job cancelled by user', 'warning');
    } catch (error) {
      logMessage(`Failed to cancel compose job: ${error}`, 'warning');
    }
  });

  const emit = (progress: Omit<MergeProgress, 'jobId'>) => {
    ctx.onProgress?.({ ...progress, jobId: ctx.jobId });
  };

  emit({
    percent: 0,
    timeMark: '00:00:00',
    targetSize: 0,
    status: 'processing',
  });

  // Total video duration (seconds): progress denominator (computed from timemark when progress.percent is unavailable)
  let totalDurationSec = 0;

  /** Run a single ffmpeg invocation (prep or main command). Rejects with MERGE_CANCELLED on cancellation. */
  const runCommand = (
    build: () => ReturnType<typeof ffmpeg>,
    outPath: string,
    opts?: { reportProgress?: boolean },
  ) =>
    new Promise<void>((resolve, reject) => {
      if (cancelled) {
        reject(new Error(MERGE_CANCELLED));
        return;
      }
      const command = build();
      command
        .on('start', (cmd) => {
          logMessage(`FFmpeg command: ${cmd}`, 'info');
        })
        .on('codecData', (data: { duration?: string }) => {
          const parsed = timemarkToSeconds(data?.duration || '');
          if (parsed > 0) {
            totalDurationSec = parsed;
          }
        })
        .on('progress', (progress) => {
          if (!opts?.reportProgress) return;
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
          percent = Math.max(percent || 0, 0);
          emit({
            percent: Math.min(percent, 99),
            timeMark: progress.timemark || '00:00:00',
            targetSize: progress.targetSize || 0,
            status: 'processing',
          });
        })
        .on('end', () => {
          currentCommand = null;
          resolve();
        })
        .on('error', (err, _stdout, stderr) => {
          currentCommand = null;
          if (cancelled) {
            cleanupPartialOutput(outPath);
            reject(new Error(MERGE_CANCELLED));
            return;
          }
          cleanupPartialOutput(outPath);
          // fluent-ffmpeg's assembled err.message drops reason lines prefixed with `[xxx @ 0x...]` (#521);
          // the real reason must be extracted from stderr; hardware fallback logs, job failure logs, and the UI all read this message
          logFfmpegFailureOutput(stderr);
          reject(withFfmpegFailureReason(err, stderr));
        });
      currentCommand = command;
      command.save(outPath);
    });

  /** Assemble and run the main command according to the plan */
  const runPlan = (plan: ComposePlan) =>
    runCommand(
      () => {
        const command = ffmpeg(plan.inputs[0]);
        for (const input of plan.inputs.slice(1)) command.input(input);
        if (plan.videoFilter) {
          logMessage(`video filter: ${plan.videoFilter}`, 'info');
          command.videoFilters(plan.videoFilter);
        }
        if (plan.complexFilter) {
          logMessage(
            `filter_complex: ${plan.complexFilter.join('; ')}`,
            'info',
          );
          command.complexFilter(plan.complexFilter);
        }
        command.outputOptions(plan.outputOptions);
        return command;
      },
      outputPath,
      { reportProgress: true },
    );

  try {
    if (subtitle.mode === 'hard') assertValidSubtitleStyle(subtitle.style);
    // WebM/Ogg cannot hold H.264/AAC: reject before creating the staging directory or launching ffmpeg (#521)
    assertComposeOutputWritable(config.outputPath);
    const inputs = [
      videoPath,
      ...(subtitle.mode === 'none' ? [] : [subtitle.subtitlePath]),
      ...(audio.mode === 'keep' ? [] : [audio.trackPath]),
    ];
    output = createComposeOutput(config.outputPath, inputs);
    outputPath = output.staged;
    const embeddedSubtitles =
      subtitle.mode !== 'hard'
        ? await scanEmbeddedSubtitles(videoPath, publication.signal)
        : undefined;
    const mediaInfo = await probeVideoInfo(videoPath, publication.signal, {
      allowUnknownDuration: true,
    });
    const hasOriginalAudio = mediaInfo.hasAudio;
    // ── Resolve hard-burn subtitles (filter + encoding params) and probe resolution/duration ──
    let prepared: PreparedHardSubtitle | null = null;
    if (subtitle.mode === 'hard') {
      prepared = await prepareHardSubtitle(config, tempFiles, (sec) => {
        totalDurationSec = sec;
      });
    }

    const planSubtitle: ComposePlanSubtitle =
      subtitle.mode === 'hard'
        ? prepared!.plan
        : subtitle.mode === 'soft'
          ? { mode: 'soft', subtitlePath: subtitle.subtitlePath }
          : { mode: 'none' };

    const mirrorEncoding =
      config.mirrorVideo && subtitle.mode !== 'hard'
        ? (() => {
            const enc = buildCpuEncoding('original', mediaInfo.height || 0);
            return { encoderArgs: enc.args, needsNv12: enc.needsNv12 };
          })()
        : undefined;

    // This directory is unique to the job; never use an external ID as a path.
    const planOptions = { tempTag: 'audio' };
    const plan = buildComposePlan(
      {
        videoPath,
        outputPath,
        subtitle: planSubtitle,
        audio,
        embeddedSubtitles,
        audioCodecs: mediaInfo.audioCodecs,
        hasOriginalAudio,
        mirrorVideo: config.mirrorVideo,
        mirrorEncoding,
      },
      planOptions,
    );

    // ── Prep step: pre-encode addTrack dubbing audio to AAC ───────────────
    if (plan.prep) {
      tempFiles.push(plan.prep.dst);
      const { src, dst } = plan.prep;
      logMessage(`Pre-encoding dubbing audio track: ${src} -> ${dst}`, 'info');
      await runCommand(
        () =>
          ffmpeg(src)
            .audioCodec('aac')
            .audioBitrate('192k')
            .outputOptions('-y'),
        dst,
      );
    }

    // ── Main command (auto-fallback to libx264 once on hardware encoding failure) ──
    try {
      await runPlan(plan);
    } catch (err) {
      const error = err as Error;
      if (error.message === MERGE_CANCELLED) throw error;
      if (prepared && prepared.encoder !== 'libx264') {
        cleanupPartialOutput(outputPath);
        logMessage(
          `Hardware encoding (${prepared.encoder}) failed, retrying with CPU encoding: ${error.message}`,
          'warning',
        );
        emit({
          percent: 0,
          timeMark: '00:00:00',
          targetSize: 0,
          status: 'processing',
          hwFallback: true,
        });
        const cpuEncoding = buildCpuEncoding(
          prepared.videoQuality,
          prepared.videoHeight,
        );
        const fallbackPlan = buildComposePlan(
          {
            videoPath,
            outputPath,
            subtitle: {
              ...(prepared.plan as Extract<
                ComposePlanSubtitle,
                { mode: 'hard' }
              >),
              encoderArgs: cpuEncoding.args,
              needsNv12: cpuEncoding.needsNv12,
            },
            audio,
            hasOriginalAudio,
            audioCodecs: mediaInfo.audioCodecs,
            mirrorVideo: config.mirrorVideo,
          },
          planOptions,
        );
        await runPlan(fallbackPlan);
      } else {
        throw error;
      }
    }

    if (cancelled) throw new Error(MERGE_CANCELLED);
    await ctx.beforePublish?.();
    const published = await output.publish(publication.signal);
    logMessage(`Compose job completed: ${published}`, 'info');
    emit({ percent: 100, timeMark: '', targetSize: 0, status: 'completed' });
    return published;
  } catch (err) {
    const error = err as Error;
    if (cancelled || error.message === MERGE_CANCELLED) {
      emit({ percent: 0, timeMark: '', targetSize: 0, status: 'idle' });
      throw new Error(MERGE_CANCELLED);
    }
    logMessage(`Compose job failed: ${error.message}`, 'error');
    emit({
      percent: 0,
      timeMark: '',
      targetSize: 0,
      status: 'error',
      errorMessage: error.message,
    });
    throw error;
  } finally {
    try {
      output?.cleanup();
    } catch (error) {
      logMessage(`Failed to clean up compose temp directory: ${error}`, 'warning');
    }
    for (const file of tempFiles) {
      if (file.endsWith('.m4a')) {
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
      } else {
        cleanupTempSubtitle(file);
      }
    }
  }
}

/**
 * Prepare hard-burned subtitles: probe resolution/duration -> generate shared ASS -> resolve encoding parameters.
 * Migrated from the hardcode preamble of mergeSubtitleToVideo with unchanged behavior.
 */
async function prepareHardSubtitle(
  config: ComposeConfig,
  tempFiles: string[],
  onDuration: (sec: number) => void,
): Promise<PreparedHardSubtitle> {
  const { videoPath, subtitle } = config;
  if (subtitle.mode !== 'hard') {
    throw new Error('prepareHardSubtitle: subtitle.mode must be hard');
  }
  const {
    subtitlePath,
    style,
    videoQuality = 'original',
    encoderMode = 'cpu',
  } = subtitle;

  // Probe resolution/duration (ffprobe -> bundled ffmpeg fallback)
  let videoHeight = 0;
  let totalDurationSec = 0;
  try {
    const videoInfo = await getVideoInfo(videoPath);
    if (videoInfo.width > 0 && videoInfo.height > 0) {
      videoHeight = videoInfo.height;
    }
    totalDurationSec = videoInfo.duration || 0;
  } catch (err) {
    logMessage(
      `Failed to get video resolution, skipping original_size: ${err}`,
      'warning',
    );
  }
  if (videoHeight <= 0) {
    const probed = await probeResolutionViaFfmpeg(videoPath);
    if (probed) {
      videoHeight = probed.height;
      if (totalDurationSec <= 0 && probed.durationSec > 0) {
        totalDurationSec = probed.durationSec;
      }
      logMessage(
        `ffmpeg probed resolution: ${probed.width}x${probed.height}`,
        'info',
      );
    }
  }
  if (totalDurationSec > 0) onDuration(totalDurationSec);

  // Preview and export consume the same ASS, including native ASS/SSA input.
  const subtitleContent = fs.readFileSync(subtitlePath, 'utf-8');
  await prepareSubtitleFonts();
  const { assContent, effectiveStyle, translateY } = buildAssForSubtitle(
    subtitleContent,
    subtitlePath,
    style,
  );
  let tmpAssPath: string;
  try {
    tmpAssPath = writeTempAssFile(assContent);
  } catch (writeErr) {
    throw new Error(`Failed to write temporary ASS file: ${writeErr}`);
  }
  tempFiles.push(tmpAssPath);
  logMessage(`ASS Style: ${buildAssStyleLine(effectiveStyle)}`, 'info');
  const filter = translatedAssFilter(
    `ass='${escapeSubtitlePath(tmpAssPath)}'`,
    translateY,
  );
  logMessage(`subtitle filter: ${filter}`, 'info');

  const encoding = await resolveVideoEncoding({
    encoderMode,
    videoQuality,
    videoHeight,
    videoPath,
    durationSec: totalDurationSec,
  });

  return {
    plan: {
      mode: 'hard',
      filter,
      encoderArgs: encoding.args,
      needsNv12: encoding.needsNv12,
    },
    encoder: encoding.encoder,
    tempFiles,
    videoHeight,
    videoQuality,
  };
}
