/**
 * Type definitions for subtitle merging
 */

/**
 * Subtitle alignment (numpad-style 3x3 grid)
 * 7=Top Left, 8=Top Center, 9=Top Right
 * 4=Middle Left, 5=Center, 6=Middle Right
 * 1=Bottom Left, 2=Bottom Center, 3=Bottom Right
 */
export type SubtitleAlignment = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/**
 * Border style
 * 1 = Outline + drop shadow
 * 3 = Opaque box
 */
export type BorderStyle = 1 | 3;

/** Glyph fallbacks used for a subtitle, plus characters no installed font covers. */
export interface FontFallbackSummary {
  fallbacks: { from: string; to: string; sample: string }[];
  missingGlyphs: string[];
}

/**
 * Subtitle style configuration
 * All colors use CSS format (#RRGGBB or rgba)
 */
export interface SubtitleStyle {
  /** Font family name */
  fontName: string;
  /** Font size (10-72) */
  fontSize: number;
  /** Primary color (CSS format) */
  primaryColor: string;
  /** Outline color (CSS format) */
  outlineColor: string;
  /** Background/shadow color (CSS format) */
  backColor: string;
  /**
   * Background opacity (0-100, percentage). Defaults to 50 (~legacy hardcoded alpha=128).
   * ASS alpha has inverted semantics: assAlpha = round((1 - backOpacity/100) * 255), where 00=opaque and FF=fully transparent.
   */
  backOpacity?: number;
  /** Bold */
  bold: boolean;
  /** Italic */
  italic: boolean;
  /** Underline */
  underline: boolean;
  /** Border style */
  borderStyle: BorderStyle;
  /** Outline width (0-10) */
  outline: number;
  /** Shadow distance (0-10) */
  shadow: number;
  /** Alignment position */
  alignment: SubtitleAlignment;
  /** Left margin (px) */
  marginL: number;
  /** Right margin (px) */
  marginR: number;
  /** Vertical margin (px) */
  marginV: number;
  /** Absolute vertical anchor as a percentage of frame height; absent uses alignment/marginV. */
  positionY?: number;
  /** Native ASS anchor captured by the canvas; all layers move by the same delta. */
  positionReferenceY?: number;
  /** Optional color for the second and following explicit lines. */
  secondLineColor?: string;
  highlightColor?: string;
  /** Literal terms highlighted without modifying the source subtitle file. */
  highlightTerms?: string[];
  glowColor?: string;
  /** Outer glow blur radius in ASS script units. Zero disables it. */
  glow?: number;
}

/**
 * Preset style configuration
 */
export interface StylePreset {
  /** Preset ID */
  id: string;
  /** Preset name */
  name: string;
  /** i18n key */
  nameKey: string;
  /** Style configuration */
  style: SubtitleStyle;
}

/**
 * User-saved style preset ("My Styles" in the compose workbench, store `mergeStylePresets`).
 * Shared between the compose workbench and the task wizard style selector; deleting or renaming does not affect existing tasks (task snapshots embed the style).
 */
export interface UserStylePreset {
  id: string;
  name: string;
  style: SubtitleStyle;
  createdAt: number;
  updatedAt: number;
}

/**
 * Output mode
 * hardcode = Burn in hard subtitles (re-encodes video, visible in all players)
 * softmux = Mux soft subtitles (MKV/MP4 container, video stream copy, toggleable in players)
 */
export type MergeOutputMode = 'hardcode' | 'softmux';

/**
 * Export quality for hard-subtitle burn-in (applies to hardcode only; softmux uses lossless stream copy and is unaffected).
 * Burn-in always re-encodes, with quality controlled by libx264 CRF: lower values are closer to original quality with larger file sizes.
 * - original = Original quality (CRF 18, visually lossless, size close to source)
 * - high     = High quality (CRF 20)
 * - standard = Standard (CRF 23, matches legacy default behavior, smaller size)
 */
export type VideoQuality = 'original' | 'high' | 'standard';

/** libx264 CRF value for each quality tier. */
export const VIDEO_QUALITY_CRF: Record<VideoQuality, number> = {
  original: 18,
  high: 20,
  standard: 23,
};

/**
 * Encoding mode (applies to hardcode only):
 * - cpu      = libx264 software encoding (default, smaller file size)
 * - hardware = Hardware-accelerated encoding (faster, typically 30%-100% larger file size at comparable visual quality)
 */
export type EncoderMode = 'cpu' | 'hardware';

/** Supported hardware encoder IDs (Phase 1: macOS VideoToolbox; Windows NVENC/QSV; AMF and Linux in future iterations) */
export type HwEncoderId = 'h264_videotoolbox' | 'h264_nvenc' | 'h264_qsv';

/**
 * Hardware encoder rate-control mode:
 * - cq      = Constant quality parameter (see HW_QUALITY_MAPPING for per-encoder semantics)
 * - bitrate = Target bitrate mode (Intel Mac VideoToolbox only: -q:v is unsupported, estimated from source bitrate)
 */
export type HwRateMode = 'cq' | 'bitrate';

/** Hardware encoder probe result (returned by IPC subtitleMerge:getHwAccelInfo) */
export interface HwAccelInfo {
  /** Whether a usable hardware encoder exists on this machine */
  available: boolean;
  /** Usable encoder ID (present when available=true) */
  encoderId?: HwEncoderId;
  /** Display name of the encoder, e.g. "NVIDIA NVENC" */
  encoderLabel?: string;
  /** Rate-control mode (present when available=true) */
  rateMode?: HwRateMode;
  /** Whether hardware acceleration is supported at the platform level (false on Linux; UI hides the control accordingly) */
  platformSupported: boolean;
}

/**
 * Hardware encoder quality-tier mapping (initial values, calibrated on real footage during implementation; +/-2 fine-tuning allowed).
 * CQ values are offset by +1 relative to libx264 CRF overall: trades a tiny amount of quality to keep file size closer and curb hardware encoder bloat.
 * fourKAdjustment is semantically equivalent to libx264's 4K CRF+2 (negative for VideoToolbox because q:v has inverted scale).
 */
export const HW_QUALITY_MAPPING: Record<
  HwEncoderId,
  {
    /** Constant quality parameter value for each quality tier */
    cq: Record<VideoQuality, number>;
    /** Offset applied on top of tier value for 4K (height >= 1800) */
    fourKAdjustment: number;
  }
> = {
  // -rc vbr -cq N -b:v 0 -preset p5
  h264_nvenc: {
    cq: { original: 19, high: 21, standard: 24 },
    fourKAdjustment: 2,
  },
  // -global_quality N (ICQ mode)
  h264_qsv: {
    cq: { original: 19, high: 21, standard: 24 },
    fourKAdjustment: 2,
  },
  // -q:v N (1-100, higher is better, Apple Silicon only; Intel uses bitrate mode)
  h264_videotoolbox: {
    cq: { original: 65, high: 58, standard: 50 },
    fourKAdjustment: -5,
  },
};

/**
 * Source bitrate multipliers for VideoToolbox bitrate mode (Intel Mac) per quality tier.
 * Target video bitrate = estimated source video bitrate * factor (source bitrate estimate includes 0.85 audio deduction; see subtitleMerger).
 */
export const VT_BITRATE_QUALITY_FACTOR: Record<VideoQuality, number> = {
  original: 1.0,
  high: 0.85,
  standard: 0.65,
};

// ── Unified Compose Engine (compose): Subtitle x Audio Track Matrix ──────────

/**
 * Compose subtitle dimension:
 * - none = Do not process subtitles
 * - soft = Soft subtitle muxing (stream copy into MKV/MP4, toggleable in players)
 * - hard = Hard subtitle burn-in (re-encodes video)
 */
export type ComposeSubtitleMode = 'none' | 'soft' | 'hard';

/**
 * Compose audio track dimension:
 * - keep     = Keep original audio (stream copy)
 * - replace  = Replace original audio with dubbed track
 * - mix      = Mix dubbed track + ducked original audio
 * - addTrack = Add audio track in MKV (dual tracks: original + dubbed)
 */
export type ComposeAudioMode = 'keep' | 'replace' | 'mix' | 'addTrack';

export type ComposeSubtitleSpec =
  | { mode: 'none' }
  | { mode: 'soft'; subtitlePath: string }
  | {
      mode: 'hard';
      subtitlePath: string;
      style: SubtitleStyle;
      videoQuality?: VideoQuality;
      encoderMode?: EncoderMode;
    };

export type ComposeAudioSpec =
  | { mode: 'keep' }
  | {
      mode: 'replace' | 'mix' | 'addTrack';
      /** Dubbed audio track file (wav/mp3/m4a, etc.) */
      trackPath: string;
      /** Original audio ducking ratio in mix mode (sidechaincompress ratio, default 8) */
      duckRatio?: number;
    };

/**
 * Unified compose job config: completes a "subtitle x audio track" combination in a single ffmpeg run.
 * Constraints: subtitle=none with audio=keep is a no-op invalid job;
 * soft supports MKV/MP4; addTrack outputs to an MKV container;
 * output container cannot be WebM/Ogg (cannot hold H.264/AAC; see types/composeContainer).
 */
export interface ComposeConfig {
  videoPath: string;
  outputPath: string;
  subtitle: ComposeSubtitleSpec;
  audio: ComposeAudioSpec;
  /** Horizontally mirror/flip the video before burning subtitles (default false). */
  mirrorVideo?: boolean;
}

/** Dual-audio-track workflows enforce the MKV container constraint; MP4 soft subtitles use mov_text. */
export function composeRequiresMkv(config: {
  subtitle: { mode: ComposeSubtitleMode };
  audio: { mode: ComposeAudioMode };
}): boolean {
  return config.audio.mode === 'addTrack';
}

/** Compose job source (for queue UI display and cancellation targeting) */
export type ComposeJobSource = 'subtitleMerge' | 'dubbingExport' | 'pipeline';

export type ComposeJobStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'cancelled';

/** Job view in the queue snapshot (used by renderer to show queued state + reconnect context when reopening the page) */
export interface ComposeJobView {
  id: string;
  requestId?: string;
  status: ComposeJobStatus;
  source: ComposeJobSource;
  outputPath: string;
  createdAt: number;
  error?: string;
  /** Reconnect context: used to restore file selection and in-progress state when the compose page remounts */
  videoPath: string;
  subtitlePath?: string;
  subtitleMode: ComposeSubtitleMode;
  style?: SubtitleStyle;
  videoQuality?: VideoQuality;
  encoderMode?: EncoderMode;
  audioTrack?: {
    mode: 'replace' | 'mix' | 'addTrack';
    trackPath: string;
  };
}

/**
 * Merge configuration
 */
export interface MergeConfig {
  /** Renderer request identity, echoed with the assigned queue job. */
  requestId?: string;
  /** Video file path */
  videoPath: string;
  /** Subtitle file path */
  subtitlePath: string;
  /** Output file path */
  outputPath: string;
  /** Subtitle style */
  style: SubtitleStyle;
  /** Output mode (defaults to hardcode for backward compatibility) */
  outputMode?: MergeOutputMode;
  /** Hard-subtitle burn-in quality (defaults to original; applies to hardcode only) */
  videoQuality?: VideoQuality;
  /**
   * Encoding mode (defaults to cpu for backward compatibility; applies to hardcode only).
   * When set to hardware, the main process resolves the concrete encoder from probe cache and falls back to libx264 if unavailable.
   */
  encoderMode?: EncoderMode;
  /**
   * Optional dubbed audio track (audio dimension of the compose matrix): defaults to keeping original audio, preserving prior behavior.
   * Output container must be mkv in addTrack mode.
   */
  audioTrack?: {
    mode: 'replace' | 'mix' | 'addTrack';
    trackPath: string;
    /** Original audio ducking ratio in mix mode (default 8) */
    duckRatio?: number;
  };
}

/**
 * Merge status
 */
export type MergeStatus = 'idle' | 'processing' | 'completed' | 'error';

/**
 * Merge progress information
 */
export interface MergeProgress {
  /** Progress percentage (0-100) */
  percent: number;
  /** Current processing timestamp */
  timeMark: string;
  /** Target file size (KB) */
  targetSize: number;
  /** Current status */
  status: MergeStatus;
  /** Error message */
  errorMessage?: string;
  /** Hardware encoding failed and automatically retried on CPU (renderer shows notice accordingly) */
  hwFallback?: boolean;
  /** Associated compose job (incrementally included after queueing; existing consumers may ignore) */
  jobId?: string;
  /** Job source (renderer filters progress per panel by source) */
  source?: ComposeJobSource;
  /** Job queued: N jobs ahead (>0 indicates waiting in queue) */
  queuedAhead?: number;
}

/**
 * Video information
 */
export interface VideoInfo {
  /** Undefined only for older cached metadata. */
  hasAudio?: boolean;
  /** Video path */
  path: string;
  /** File name */
  fileName: string;
  /** Duration (seconds) */
  duration: number;
  /** Width */
  width: number;
  /** Height */
  height: number;
  /** File size (bytes) */
  size: number;
}

/**
 * Subtitle file information
 */
export interface SubtitleInfo {
  /** Subtitle path */
  path: string;
  /** File name */
  fileName: string;
  /** Subtitle cue count */
  count: number;
  /** Format (srt, ass, vtt) */
  format: string;
}

/**
 * IPC response format
 */
export interface SubtitleMergeResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  /** Operation cancelled by user (not treated as failure) */
  cancelled?: boolean;
}
