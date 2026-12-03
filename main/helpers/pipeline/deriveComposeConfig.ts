/**
 * Matrix derivation for the pipeline compose stage (pure function, fs/platform injected, unit-testable).
 *
 * Rules (spec pipeline-compose-stage):
 * - Dubbed audio track present -> audio=replace; no dubbing -> audio=keep
 * - Burn-in subtitle priority: shifted subtitle (produced when dubbing shifts timing) -> translated deliverable -> source subtitle
 * - subtitle='none' requires a dubbed audio track (otherwise nothing to do; config error)
 * - Output `<name>-final.<ext>` (incremented to prevent overwrite); soft forces mkv;
 *   WebM/Ogg sources cannot mux burned-in H.264 and dubbed AAC, so final output falls back to mp4 (#521)
 */

import * as path from 'path';
import { writableComposeExtension } from '../../../types/composeContainer';
import type {
  ComposeConfig,
  EncoderMode,
  SubtitleStyle,
  VideoQuality,
} from '../../../types/subtitleMerge';
import type { IFiles, PipelineComposeConfig } from '../../../types';

/** Main-process default burn-in style (same values as renderer DEFAULT_STYLE; font injected per platform) */
export const DEFAULT_PIPELINE_STYLE: Omit<SubtitleStyle, 'fontName'> = {
  fontSize: 24,
  primaryColor: '#FFFFFF',
  outlineColor: '#000000',
  backColor: '#000000',
  backOpacity: 50,
  bold: false,
  italic: false,
  underline: false,
  borderStyle: 1,
  outline: 2,
  shadow: 1,
  alignment: 2,
  marginL: 20,
  marginR: 20,
  marginV: 20,
};

export function platformDefaultFont(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'PingFang SC';
  if (platform === 'win32') return 'Microsoft YaHei';
  return 'Noto Sans CJK SC';
}

/**
 * Resolve effective options for the compose stage: task snapshot (style/videoQuality/encoderMode
 * chosen in the wizard) takes precedence, falling back to global merge preferences and then defaults.
 * Snapshot style is shallow-merged with default style for compatibility with legacy snapshots/presets
 * missing fields (future style fields also get default fallbacks).
 */
export function resolveComposeRunOptions(
  compose: Pick<
    PipelineComposeConfig,
    'style' | 'videoQuality' | 'encoderMode'
  >,
  prefs: { videoQuality?: VideoQuality; encoderMode?: EncoderMode } | undefined,
  platform: NodeJS.Platform,
): {
  style: SubtitleStyle;
  videoQuality: VideoQuality;
  encoderMode: EncoderMode;
} {
  return {
    style: {
      ...DEFAULT_PIPELINE_STYLE,
      fontName: platformDefaultFont(platform),
      ...(compose.style ?? {}),
    },
    videoQuality: compose.videoQuality ?? prefs?.videoQuality ?? 'original',
    encoderMode: compose.encoderMode ?? prefs?.encoderMode ?? 'cpu',
  };
}

function isPlainText(p?: string): boolean {
  return /\.txt$/i.test(p || '');
}

/** Priority for burn-in/soft-muxed subtitles: shifted -> translated deliverable -> source subtitle (txt not usable) */
export function pickComposeSubtitle(
  file: Pick<
    IFiles,
    | 'shiftedSubtitlePath'
    | 'translatedSrtFile'
    | 'tempFinalSubtitleFile'
    | 'srtFile'
    | 'tempSrtFile'
    | 'filePath'
  >,
  exists: (p: string) => boolean,
  isSubtitleInput: boolean,
): string | null {
  const candidates = [
    file.shiftedSubtitlePath,
    file.tempFinalSubtitleFile,
    file.translatedSrtFile,
    file.tempSrtFile,
    file.srtFile,
    isSubtitleInput ? file.filePath : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate && !isPlainText(candidate) && exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** `<name>-final.<ext>`, incrementing `-final-2`, `-final-3` if already exists */
export function finalOutputPath(
  videoPath: string,
  ext: string,
  exists: (p: string) => boolean,
): string {
  const dir = path.dirname(videoPath);
  const stem = path.basename(videoPath, path.extname(videoPath));
  let candidate = path.join(dir, `${stem}-final${ext}`);
  let n = 2;
  while (exists(candidate)) {
    candidate = path.join(dir, `${stem}-final-${n}${ext}`);
    n += 1;
  }
  return candidate;
}

export interface DeriveComposeInput {
  file: Pick<
    IFiles,
    | 'filePath'
    | 'fileExtension'
    | 'dubbedTrackPath'
    | 'shiftedSubtitlePath'
    | 'translatedSrtFile'
    | 'tempFinalSubtitleFile'
    | 'srtFile'
    | 'tempSrtFile'
  >;
  compose: PipelineComposeConfig;
  style: SubtitleStyle;
  videoQuality?: VideoQuality;
  encoderMode?: EncoderMode;
  exists: (p: string) => boolean;
}

export type DeriveComposeResult =
  | { ok: true; config: ComposeConfig }
  | {
      ok: false;
      reason: 'no-subtitle' | 'none-without-dub' | 'video-input-required';
    };

/** The compose stage muxes a video stream; audio-only media must use audio delivery. */
const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.avi',
  '.mov',
  '.mkv',
  '.flv',
  '.wmv',
  '.webm',
  '.3gp',
  '.asf',
  '.rm',
  '.rmvb',
  '.vob',
  '.ts',
  '.mts',
  '.m2ts',
  '.m4v',
]);

export function deriveComposeConfig(
  input: DeriveComposeInput,
): DeriveComposeResult {
  const { file, compose, style, videoQuality, encoderMode, exists } = input;
  if (!VIDEO_EXTENSIONS.has(path.extname(file.filePath).toLowerCase())) {
    return { ok: false, reason: 'video-input-required' };
  }
  const dubbedTrack =
    file.dubbedTrackPath && exists(file.dubbedTrackPath)
      ? file.dubbedTrackPath
      : null;

  const audio: ComposeConfig['audio'] = dubbedTrack
    ? { mode: 'replace', trackPath: dubbedTrack }
    : { mode: 'keep' };

  let subtitle: ComposeConfig['subtitle'];
  if (compose.subtitle === 'none') {
    if (!dubbedTrack && !compose.mirrorVideo)
      return { ok: false, reason: 'none-without-dub' };
    subtitle = { mode: 'none' };
  } else {
    const subtitlePath = pickComposeSubtitle(file, exists, false);
    if (!subtitlePath) return { ok: false, reason: 'no-subtitle' };
    subtitle =
      compose.subtitle === 'soft'
        ? { mode: 'soft', subtitlePath }
        : {
            mode: 'hard',
            subtitlePath,
            style,
            videoQuality,
            encoderMode,
          };
  }

  // Container: keep source extension (WebM/Ogg falls back to mp4); soft forces mkv (addTrack P2 not involved)
  const sourceExt = path.extname(file.filePath) || '.mp4';
  const ext =
    subtitle.mode === 'soft' ? '.mkv' : writableComposeExtension(sourceExt);
  const outputPath = finalOutputPath(file.filePath, ext, exists);

  return {
    ok: true,
    config: {
      videoPath: file.filePath,
      outputPath,
      subtitle,
      audio,
      ...(compose.mirrorVideo ? { mirrorVideo: true } : {}),
    },
  };
}
