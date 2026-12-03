/**
 * Unified compose engine - pure-function command builder.
 *
 * Assembles the "subtitle (none/soft/hard) x audio (keep/replace/mix/addTrack)" matrix
 * into a structured single-pass ffmpeg execution plan (ComposePlan). This module has zero
 * I/O and zero Electron dependencies, so it can be unit-tested in pure Node (asserting args
 * without running ffmpeg).
 *
 * Subtitle muxing explicitly maps video, audio, and subtitle streams to avoid copying
 * incompatible data streams. Under subtitle=none, the three audio modes match
 * replaceAudioTrack / duckMixIntoVideo / addAudioTrack in dubbing/audioPipeline
 * (addTrack keeps the two-step "pre-encode AAC then stream-copy mux" pattern to avoid
 * -c:a:N output index misalignment when the source video has multiple audio tracks).
 */

import * as path from 'path';
import {
  assertComposeOutputWritable,
  sourceAudioNeedsAac,
} from '../../../types/composeContainer';
import type { EmbeddedSubtitleStream } from '../embeddedSubtitleParser';
import {
  buildAudioCodecOptions,
  buildSubtitleCodecOptions,
} from '../mediaStreamCompatibility';
import { EVEN_DIMENSIONS_CROP_FILTER } from '../videoEncoding';

/** Resolved input for hard-burned subtitles: filter and encoder args are resolved by the caller (runner). */
export interface ComposeHardSubtitle {
  mode: 'hard';
  /**
   * Complete subtitle filter (`ass='...'` or `subtitles='...':force_style='...'`),
   * excluding even-dimensions crop and format=nv12 (appended sequentially by buildComposePlan).
   */
  filter: string;
  /** Full video encoder args starting from -c:v (libx264 or hardware encoder + quality options) */
  encoderArgs: string[];
  /** Hardware encoders only accept 8-bit 4:2:0: append format=nv12 at the end of the filter chain */
  needsNv12: boolean;
}

export type ComposePlanSubtitle =
  | { mode: 'none' }
  | { mode: 'soft'; subtitlePath: string }
  | ComposeHardSubtitle;

export type ComposePlanAudio =
  | { mode: 'keep' }
  | {
      mode: 'replace' | 'mix' | 'addTrack';
      trackPath: string;
      /** Original audio ducking strength in mix mode (sidechaincompress ratio), defaults to 8 */
      duckRatio?: number;
    };

export interface ComposePlanInput {
  videoPath: string;
  outputPath: string;
  subtitle: ComposePlanSubtitle;
  audio: ComposePlanAudio;
  embeddedSubtitles?: EmbeddedSubtitleStream[];
  /** Original audio codecs in source stream order, supplied by the bundled media probe. */
  audioCodecs?: string[];
  hasOriginalAudio?: boolean;
  /** Horizontally mirror/flip the video (hflip) before burning subtitles. */
  mirrorVideo?: boolean;
  /** Video encoder args when mirrorVideo=true on soft/none subtitle branches. */
  mirrorEncoding?: { encoderArgs: string[]; needsNv12: boolean };
}

/** Pre-step for addTrack mode: pre-encode dubbed track to a temporary AAC file (main command uses -c copy on all streams) */
export interface ComposePrepStep {
  kind: 'encodeAac';
  src: string;
  dst: string;
}

/** Structured execution plan used by runner to assemble the fluent-ffmpeg command */
export interface ComposePlan {
  /** Ordered -i inputs (input 0 is always the video) */
  inputs: string[];
  /** Simple video filter (-vf; mutually exclusive with complexFilter) */
  videoFilter?: string;
  /** -filter_complex lines (audio mixing / hard-burn + mix video label path) */
  complexFilter?: string[];
  /** All output options (-map/-c/..., including trailing -y) */
  outputOptions: string[];
  /** Preparation step before the main command (currently only AAC pre-encoding for addTrack) */
  prep?: ComposePrepStep;
}

/** MP4-family containers (support -movflags +faststart) */
const FASTSTART_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);

/** Unified dubbed-track encoding args (consistent with existing dubbing export) */
const AAC_ARGS = ['-c:a', 'aac', '-b:a', '192k'];

/**
 * Video stream map used when re-encoding for hard-burned subtitles. Uppercase `V` matches
 * only real video streams and excludes attached cover art (attached pic); lowercase `v`
 * would also map cover art into the subtitle filter and libx264, failing when writing the
 * MP4 header (`Could not find tag for codec h264 in stream #1`, showing only "Conversion failed!"
 * in older UI). MP4s downloaded by yt-dlp --embed-thumbnail or YoutubeDownloader often include cover art.
 *
 * Used only on re-encode branches: soft-mux/no-subtitle uses -c copy so cover art is preserved
 * as-is with 0:v; hard+mix uses `[0:v]` in filter_complex, taking only the first video stream
 * without trailing cover art.
 */
const REENCODED_VIDEO_MAP = '0:V';

/**
 * Floor width and height to even numbers before hard-burn re-encoding. libx264 (yuv420p)
 * rejects odd dimensions (`[libx264] width not divisible by 2 (853x480)`, showing only
 * "Conversion failed!" in older UI), while VP9/AV1/MPEG-4 sources may have odd resolutions.
 * `crop` drops 1 extra pixel on the right/bottom without scaling or letterboxing, and is a
 * no-op when dimensions are already even (explicitly sets x/y=0 instead of default center rounding).
 *
 * Placed after the subtitle filter so subtitles render at the original dimensions without
 * shifting position, and before `format=nv12` so hardware encoders also receive even dimensions.
 * Soft-mux/no-subtitle uses -c copy with no filter chain and is unaffected.
 */
const EVEN_DIMENSIONS_FILTER = EVEN_DIMENSIONS_CROP_FILTER;

const DEFAULT_DUCK_RATIO = 8;

/** The dual-audio workflow retains its MKV container contract. */
export function composePlanRequiresMkv(input: {
  subtitle: { mode: ComposePlanSubtitle['mode'] };
  audio: { mode: ComposePlanAudio['mode'] };
}): boolean {
  return input.audio.mode === 'addTrack';
}

/**
 * Ducking mix filter (same semantics as existing duckMixIntoVideo):
 * splits the dubbed audio into two (sidechain trigger + mix source) and overlays it onto
 * the ducked original audio.
 */
function buildDuckMixFilters(duckRatio: number): string[] {
  return [
    '[1:a]asplit=2[sc][dub]',
    `[0:a][sc]sidechaincompress=threshold=0.03:ratio=${duckRatio}:attack=20:release=300[bg]`,
    '[bg][dub]amix=inputs=2:duration=first:normalize=0[mix]',
  ];
}

/**
 * Assemble a compose plan. Pure function: no disk I/O and no probing; hard-burn filter
 * and encoder args must be resolved beforehand by the caller.
 *
 * @param tempTag Tag for the addTrack pre-encoded temp filename (defaults to timestamp; tests inject a fixed value)
 */
export function buildComposePlan(
  input: ComposePlanInput,
  opts?: { tempTag?: string },
): ComposePlan {
  const { videoPath, outputPath, subtitle } = input;
  const audio: ComposePlanAudio =
    input.audio.mode === 'mix' && input.hasOriginalAudio === false
      ? { ...input.audio, mode: 'replace' }
      : input.audio;
  const extension = path.extname(outputPath).toLowerCase();
  if (subtitle.mode === 'soft' && !['.mkv', '.mp4'].includes(extension)) {
    throw new Error('Soft subtitles require an MKV or MP4 output container');
  }
  // Defense in depth: WebM/Ogg cannot mux the H.264/AAC produced here; reject at build time instead of failing during ffmpeg header write (#521)
  assertComposeOutputWritable(outputPath);
  const originalSubtitleCodecs =
    subtitle.mode === 'hard'
      ? []
      : buildSubtitleCodecOptions(
          extension,
          input.embeddedSubtitles || [],
          subtitle.mode === 'soft' ? 1 : 0,
        );
  const softSubtitleTail = [
    extension === '.mp4' ? '-c:s' : '-c:s:0',
    extension === '.mp4' ? 'mov_text' : 'srt',
    '-disposition:s:0',
    'default',
  ];
  if (
    subtitle.mode === 'soft' &&
    extension === '.mp4' &&
    input.embeddedSubtitles?.some((stream) => !stream.isText)
  ) {
    throw new Error('MP4 cannot retain bitmap subtitle tracks; choose MKV');
  }
  for (const stream of input.embeddedSubtitles || []) {
    if (stream.isDefault)
      softSubtitleTail.push(
        `-disposition:s:${stream.subIndex + 1}`,
        '-default',
      );
  }

  if (subtitle.mode === 'none' && audio.mode === 'keep' && !input.mirrorVideo) {
    throw new Error('compose: nothing to do (subtitle=none, audio=keep)');
  }

  const hasTrack = audio.mode !== 'keep';
  const faststart =
    subtitle.mode === 'hard' &&
    FASTSTART_EXTENSIONS.has(path.extname(outputPath).toLowerCase());

  // addTrack: pre-encoded AAC temp file used in place of the raw dubbed track in the main command
  let prep: ComposePrepStep | undefined;
  let trackInput = hasTrack ? audio.trackPath : null;
  if (audio.mode === 'addTrack') {
    const dst = path.join(
      path.dirname(outputPath),
      `.dub-track-${opts?.tempTag ?? Date.now()}.m4a`,
    );
    prep = { kind: 'encodeAac', src: audio.trackPath, dst };
    trackInput = dst;
  }

  // Fixed input order: video 0 -> dubbed track 1 (if any) -> soft subtitle file (if any)
  const inputs = [videoPath];
  if (trackInput) inputs.push(trackInput);
  if (subtitle.mode === 'soft') inputs.push(subtitle.subtitlePath);
  const softSubIndex = inputs.length - 1;

  const duckRatio =
    audio.mode === 'mix' ? (audio.duckRatio ?? DEFAULT_DUCK_RATIO) : 0;

  let videoFilter: string | undefined;
  let complexFilter: string[] | undefined;
  const opt: string[] = [];

  if (subtitle.mode === 'hard') {
    const chain = [
      ...(input.mirrorVideo ? ['hflip'] : []),
      subtitle.filter,
      EVEN_DIMENSIONS_FILTER,
      ...(subtitle.needsNv12 ? ['format=nv12'] : []),
    ].join(',');
    if (audio.mode === 'mix') {
      // -vf and -filter_complex cannot be combined: merge the video filter into the complex graph
      complexFilter = [
        `[0:v]${chain}[vout]`,
        ...buildDuckMixFilters(duckRatio),
      ];
      opt.push('-map', '[vout]', '-map', '[mix]');
      opt.push(...subtitle.encoderArgs, ...AAC_ARGS);
    } else if (audio.mode === 'replace') {
      videoFilter = chain;
      opt.push('-map', REENCODED_VIDEO_MAP, '-map', '1:a');
      opt.push(...subtitle.encoderArgs, ...AAC_ARGS);
    } else if (audio.mode === 'addTrack') {
      videoFilter = chain;
      // Retain all original audio tracks + pre-encoded AAC dubbed track; stream-copy all audio uniformly (no -c:a:N index misalignment)
      opt.push('-map', REENCODED_VIDEO_MAP, '-map', '0:a?', '-map', '1:a');
      opt.push(...subtitle.encoderArgs, '-c:a', 'copy');
    } else {
      // Explicit maps retain every original audio track without also auto-selecting
      // an embedded subtitle that a player could render over the burned text.
      videoFilter = chain;
      opt.push('-map', REENCODED_VIDEO_MAP, '-map', '0:a?');
      // Transcode Opus/Vorbis from WebM/Ogg sources to AAC when writing into MP4-family containers
      // (compatibility / cannot stream-copy in some containers); keep stream-copy for all other
      // combinations, including user-selected .mkv (#521).
      opt.push(
        ...subtitle.encoderArgs,
        ...(input.audioCodecs === undefined &&
        sourceAudioNeedsAac(path.extname(videoPath), extension)
          ? AAC_ARGS
          : ['-c:a', 'copy']),
      );
    }
    if (faststart) opt.push('-movflags', '+faststart');
  } else if (subtitle.mode === 'soft') {
    // The new subtitle is s:0; original subtitles follow it, unchanged in MKV.
    // MP4 text tracks use mov_text. Data and attachments are not MP4 media tracks.
    if (input.mirrorVideo && input.mirrorEncoding) {
      const mirrorChain = [
        'hflip',
        EVEN_DIMENSIONS_FILTER,
        ...(input.mirrorEncoding.needsNv12 ? ['format=nv12'] : []),
      ].join(',');
      if (audio.mode === 'keep') {
        videoFilter = mirrorChain;
        opt.push('-map', REENCODED_VIDEO_MAP, '-map', '0:a?');
      } else if (audio.mode === 'replace') {
        videoFilter = mirrorChain;
        opt.push('-map', REENCODED_VIDEO_MAP, '-map', '1:a');
      } else if (audio.mode === 'mix') {
        complexFilter = [
          `[0:v]${mirrorChain}[vout]`,
          ...buildDuckMixFilters(duckRatio),
        ];
        opt.push('-map', '[vout]', '-map', '[mix]');
      } else {
        videoFilter = mirrorChain;
        opt.push('-map', REENCODED_VIDEO_MAP, '-map', '0:a?', '-map', '1:a');
      }
      opt.push('-map', `${softSubIndex}:s:0`, '-map', '0:s?');
      if (extension === '.mkv') opt.push('-map', '0:t?');
      opt.push(
        ...input.mirrorEncoding.encoderArgs,
        ...(audio.mode === 'replace' || audio.mode === 'mix'
          ? AAC_ARGS
          : ['-c:a', 'copy']),
        '-c:s',
        'copy',
      );
      if (extension === '.mkv') opt.push('-c:t', 'copy');
    } else {
      if (audio.mode === 'keep') {
        opt.push('-map', '0:v', '-map', '0:a?');
      } else if (audio.mode === 'replace') {
        opt.push('-map', '0:v', '-map', '1:a');
      } else if (audio.mode === 'mix') {
        complexFilter = buildDuckMixFilters(duckRatio);
        opt.push('-map', '0:v', '-map', '[mix]');
      } else {
        opt.push('-map', '0:v', '-map', '0:a?', '-map', '1:a');
      }
      opt.push('-map', `${softSubIndex}:s:0`, '-map', '0:s?');
      if (extension === '.mkv') opt.push('-map', '0:t?');
      opt.push('-c', 'copy');
      if (audio.mode === 'replace' || audio.mode === 'mix') opt.push(...AAC_ARGS);
    }
    opt.push(...softSubtitleTail);
    if (extension === '.mp4') opt.push('-movflags', '+faststart');
  } else {
    // subtitle=none: argument-for-argument identical to the three pre-consolidation audioPipeline modes (plus optional hflip)
    if (input.mirrorVideo && input.mirrorEncoding) {
      const mirrorChain = [
        'hflip',
        EVEN_DIMENSIONS_FILTER,
        ...(input.mirrorEncoding.needsNv12 ? ['format=nv12'] : []),
      ].join(',');
      if (audio.mode === 'keep') {
        videoFilter = mirrorChain;
        opt.push(
          '-map',
          REENCODED_VIDEO_MAP,
          '-map',
          '0:a?',
          '-map',
          '0:s?',
          ...input.mirrorEncoding.encoderArgs,
          '-c:a',
          'copy',
          '-c:s',
          'copy',
        );
      } else if (audio.mode === 'replace') {
        videoFilter = mirrorChain;
        opt.push(
          '-map',
          REENCODED_VIDEO_MAP,
          '-map',
          '1:a',
          '-map',
          '0:s?',
          ...input.mirrorEncoding.encoderArgs,
          '-c:s',
          'copy',
          ...AAC_ARGS,
        );
      } else if (audio.mode === 'mix') {
        complexFilter = [
          `[0:v]${mirrorChain}[vout]`,
          ...buildDuckMixFilters(duckRatio),
        ];
        opt.push(
          '-map',
          '[vout]',
          '-map',
          '[mix]',
          '-map',
          '0:s?',
          ...input.mirrorEncoding.encoderArgs,
          '-c:s',
          'copy',
          ...AAC_ARGS,
        );
      } else if (audio.mode === 'addTrack') {
        videoFilter = mirrorChain;
        opt.push(
          '-map',
          REENCODED_VIDEO_MAP,
          '-map',
          '0:a?',
          '-map',
          '1:a',
          '-map',
          '0:s?',
          ...input.mirrorEncoding.encoderArgs,
          '-c:a',
          'copy',
          '-c:s',
          'copy',
        );
      }
    } else {
      if (audio.mode === 'replace') {
        opt.push('-map', '0:v', '-map', '1:a', '-map', '0:s?');
        opt.push('-c:v', 'copy', '-c:s', 'copy', ...AAC_ARGS);
      } else if (audio.mode === 'mix') {
        complexFilter = buildDuckMixFilters(duckRatio);
        opt.push('-map', '0:v', '-map', '[mix]', '-map', '0:s?');
        opt.push('-c:v', 'copy', '-c:s', 'copy', ...AAC_ARGS);
      } else if (audio.mode === 'addTrack') {
        opt.push('-map', '0', '-map', '1:a', '-c', 'copy');
      }
    }
    if (
      extension === '.mkv' &&
      (audio.mode === 'replace' || audio.mode === 'mix')
    ) {
      opt.push('-map', '0:t?', '-c:t', 'copy');
    }
  }

  // Stream-indexed overrides follow the broad copy options; the added subtitle is s:0.
  opt.push(...originalSubtitleCodecs);
  if (audio.mode === 'keep' || audio.mode === 'addTrack') {
    opt.push(...buildAudioCodecOptions(extension, input.audioCodecs || []));
  }
  opt.push('-y');

  return {
    inputs,
    videoFilter,
    complexFilter,
    outputOptions: opt,
    prep,
  };
}

/** Human-readable summary of the plan (for logging): inputs + filters + output options */
export function composePlanSummary(plan: ComposePlan): string {
  const parts = [
    `inputs=[${plan.inputs.join(' | ')}]`,
    plan.videoFilter ? `vf=${plan.videoFilter}` : null,
    plan.complexFilter
      ? `filter_complex=${plan.complexFilter.join('; ')}`
      : null,
    `output=[${plan.outputOptions.join(' ')}]`,
    plan.prep ? `prep=encodeAac(${plan.prep.src} -> ${plan.prep.dst})` : null,
  ];
  return parts.filter(Boolean).join(' ');
}
