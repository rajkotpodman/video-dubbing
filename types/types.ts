import type { TaskActivity } from './taskActivity';
import type { EngineStatus, TranscriptionEngine } from './engine';
import type { MissedSpeechSummary, MissedSpeechWarning } from './missedSpeech';
import type {
  DubbingEngineSelection,
  DubbingCloneQuality,
  DubbingOverflowMode,
  DubbingOverlapMode,
} from './dubbing';
import type { EncoderMode, SubtitleStyle, VideoQuality } from './subtitleMerge';
import type {
  SubtitleOutputFiles,
  SubtitleOutputFormat,
} from './subtitleOutput';
import type { TranslateContent } from './translateContent';

export interface ISystemInfo {
  modelsInstalled: string[];
  modelsPath: string;
  downloadingModels: string[];
  totalMemoryGB?: number;
  fasterWhisperModelsInstalled?: string[];
  fasterWhisperModelsPath?: string;
  pythonEngineStatus?: EngineStatus;
  /** Whether the funasr engine package is installed */
  funasrEngineInstalled?: boolean;
  /** Whether the shared funasr VAD is installed */
  funasrVadInstalled?: boolean;
  /** Installed funasr ASR model IDs (e.g., ['sensevoice-small','paraformer-zh']) */
  funasrAsrModelsInstalled?: string[];
  /** funasr models root directory (fixed path, display-only, not configurable) */
  funasrModelsPath?: string;
  /** Whether the qwen engine package (sherpa-onnx, same library as funasr) is installed */
  qwenEngineInstalled?: boolean;
  /** Whether the shared qwen silero VAD is installed */
  qwenVadInstalled?: boolean;
  /** Installed qwen model IDs (e.g., ['qwen3-asr-0.6b']) */
  qwenModelsInstalled?: string[];
  /** qwen models root directory (fixed path, display-only, not configurable) */
  qwenModelsPath?: string;
  /** Whether the fireRed engine package (sherpa-onnx, same library as funasr) is installed */
  fireRedEngineInstalled?: boolean;
  /** Whether the shared fireRed silero VAD is installed */
  fireRedVadInstalled?: boolean;
  /** Installed fireRed model IDs (e.g., ['fire-red-asr-large-zh-en']) */
  fireRedModelsInstalled?: string[];
  /** fireRed models root directory (fixed path, display-only, not configurable) */
  fireRedModelsPath?: string;
  /** Whether the Parakeet engine package (sherpa-onnx, shared with other local sherpa ASR engines) is installed */
  parakeetEngineInstalled?: boolean;
  /** Whether the shared Parakeet silero VAD is installed */
  parakeetVadInstalled?: boolean;
  /** Installed Parakeet model IDs */
  parakeetModelsInstalled?: string[];
  /** Parakeet models root directory */
  parakeetModelsPath?: string;
  /** Whether the optional speaker diarization models (pyannote + 3D-Speaker) are fully installed. */
  speakerDiarizationModelInstalled?: boolean;
  speakerDiarizationRuntimeInstalled?: boolean;
  /** Speaker diarization models root directory. */
  speakerDiarizationModelsPath?: string;
  /** Default userData storage base path (used to warn when the default path contains Chinese/non-ASCII characters) */
  userDataPath?: string;
  /** Raw setting value for the unified storage root directory ('' = unset) */
  storageRoot?: string;
  /** Model directory source per engine: default / unified root / custom override (for engine page badges) */
  modelPathSources?: {
    ggml: StoragePathSource;
    ct2: StoragePathSource;
    funasr: StoragePathSource;
    qwen: StoragePathSource;
    firered: StoragePathSource;
    parakeet: StoragePathSource;
  };
}

/** Aligned with StorageSource in main/helpers/storagePaths.ts (the types layer cannot depend on main). */
export type StoragePathSource = 'override' | 'storageRoot' | 'default';

/** Manuscript matching summary for a single file (detailed replacement text is omitted from task storage to avoid leaking the full manuscript). */
export interface ManuscriptMatchSummary {
  manuscriptName: string;
  totalCues: number;
  replacedCues: number;
  matchedGroups: number;
  /** Average similarity score of replaced cues, 0–1. */
  averageConfidence: number;
}

export interface IFiles extends SubtitleOutputFiles {
  taskRunId?: string;
  taskRunRevision?: number;
  stageRuns?: import('./taskRun').FileRun['stages'];
  /** Runtime event routing; file UUIDs can be reused by restored drafts. */
  taskProjectId?: string;
  taskActivity?: TaskActivity;
  uuid: string;
  filePath: string;
  fileName: string;
  fileExtension: string;
  directory: string;
  extractAudio?: boolean;
  extractSubtitle?: boolean;
  translateSubtitle?: boolean;
  /** Standalone speaker diarization stage status; undefined means this stage has not been entered yet. */
  speakerDiarization?: '' | 'loading' | 'done' | 'error';
  speakerDiarizationProgress?: number;
  speakerDiarizationError?: string;
  refineSubtitleError?: string;
  /** Dubbing add-on stage status (at runtime, uses the same ''|loading|done|error string values as other stage fields) */
  dubbing?: boolean;
  dubbingError?: string;
  /** Video composition add-on stage status (follows the same string state machine convention above) */
  composeVideo?: boolean;
  audioFile?: string;
  srtFile?: string;
  tempSrtFile?: string;
  tempAudioFile?: string;
  translatedSrtFile?: string;
  tempTranslatedSrtFile?: string;
  exportSubtitle?: '' | 'loading' | 'done' | 'error';
  exportSubtitleError?: string;
  /** Canonical inputs retained until export succeeds, so retry never calls ASR/translation. */
  subtitleExportCheckpoint?: {
    sourceSrtPath?: string;
    translatedSrtPath?: string;
    sourceOwned: boolean;
    translationActive: boolean;
    translateOk: boolean;
  };
  /** Failed subtitle translation rows; the translated file keeps the source text as a playable fallback. */
  translationFailures?: Array<{ subtitleId: string; error?: string }>;
  /** Lossless intermediate sidecar for proofreading, storing source/translated text and timelines to avoid reading/writing lossy deliverables directly. */
  proofreadDataFile?: string;
  /** Whether the proofreading sidecar has finished writing based on the current subtitles and diagnostics. */
  proofreadDataReady?: 'loading' | 'done' | 'error';
  /** Word-level timeline sidecar (`<tempAudio>.words.json`) for precise AI semantic segmentation alignment; omitted for engines without word-level timestamps. */
  wordTimelineFile?: string;
  missedSpeechSummary?: MissedSpeechSummary;
  missedSpeechWarnings?: MissedSpeechWarning[];
  speechReviewStage?: 'checking' | 'reviewing' | 'complete';
  /** Original recognition and automatic changes, for inspecting/recovering an edit. */
  speechReviewFile?: string;
  speechReviewOriginalFile?: string;
  speechReviewSummary?: {
    status: 'complete' | 'unavailable';
    checked?: number;
    recovered?: number;
    retimed?: number;
    pending?: number;
    changes?: Array<{
      start: number;
      end: number;
      original: string;
      text: string;
    }>;
  };
  /** Post-ASR reference manuscript matching stage; omitted when disabled. */
  manuscriptMatch?: '' | 'loading' | 'done';
  /** Stable non-fatal fallback code localized by the renderer; does not fail the task. */
  manuscriptMatchError?: string;
  /**
   * Full-transcript summary stage. Field name must match StageKey.
   * Graceful degradation still settles as 'done', with the reason recorded in summarizeEpisodeError.
   */
  summarizeEpisode?: '' | 'loading' | 'done' | 'error';
  /** Stable code for the summary degradation reason; stage still settles as 'done' and does not fail the task. */
  summarizeEpisodeError?: string;
  /** Generated summary body for this file; skipped on resume if non-empty. */
  episodeSummary?: string;
  summaryUsage?: { input_tokens?: number; output_tokens?: number };
  /** Summary source fingerprint (sha1); reused only when subtitles, prompt, provider, and language all match. */
  summarySourceHash?: string;
  /** Diagnostic details for logging/tooltip fallback only; not used as localization keys. */
  manuscriptMatchErrorDetail?: string;
  manuscriptMatchSummary?: ManuscriptMatchSummary;
  /** Per-file bound reference manuscript path (if set, overrides formData.manuscriptPath; set to '__none__' to explicitly disable matching) */
  manuscriptPath?: string;
  /** Display name of the per-file bound reference manuscript */
  manuscriptName?: string;
  /** Actual backend label used for this transcription (e.g., "CUDA 12.4.0" / "Vulkan" / "CPU") */
  whisperBackend?: string;
  /** Whether this file used direct embedded soft-subtitle extraction (skips ASR; audio is still extracted when speaker diarization is enabled): shown as a badge in the task list */
  embeddedSubtitle?: boolean;
  /**
   * Manual gate status ('' = not reached | 'review' = awaiting review | 'passed' = approved).
   * 'review' is not marked as interrupted on startup (since it is not 'loading') and persists across restarts.
   */
  subtitleGate?: '' | 'review' | 'passed';
  dubbingGate?: '' | 'review' | 'passed';
  /**
   * Paired mode (mixed video + subtitle input): existing subtitle path paired with the media file.
   * When present and valid, skips extraction/ASR and uses it directly as the source subtitle for translation/dubbing/composition.
   */
  providedSubtitlePath?: string;
  /** Dubbing stage: persisted session ID (for resuming completed lines on retry and reopening in the workbench) */
  dubbingSessionId?: string;
  /** Dubbing stage artifact: full dubbed audio track WAV (inside session directory, anchored to media timeline) */
  dubbedTrackPath?: string;
  /** Dubbing stage deliverable: exported next to the input file as `<name>-dubbed.wav` when the task has no composition stage */
  dubbedAudioPath?: string;
  /** Dubbing stage artifact: shifted subtitle file when time-shifting occurs (preferred for burn-in during composition) */
  shiftedSubtitlePath?: string;
  /** Composition stage artifact: final output video path */
  finalVideoPath?: string;
}

export const TRANSLATION_INCOMPLETE_PIPELINE_PAUSED =
  'TRANSLATION_INCOMPLETE_PIPELINE_PAUSED';
export const TRANSLATION_INCOMPLETE_FOR_DUBBING =
  'TRANSLATION_INCOMPLETE_FOR_DUBBING';
export const TRANSLATION_INCOMPLETE_FOR_COMPOSE =
  'TRANSLATION_INCOMPLETE_FOR_COMPOSE';

export type TaskProjectType =
  | 'generateAndTranslate'
  | 'generateOnly'
  | 'translateOnly';

/** A task project: task-level record containing its list of files */
export interface TaskProject {
  currentRunId?: string;
  runStatus?: import('./taskRun').RunStatus;
  runRevision?: number;
  id: string;
  /** Defaults to "timestamp + first filename", editable by the user */
  name: string;
  taskType: TaskProjectType;
  files: IFiles[];
  createdAt: number;
  updatedAt: number;
}

/**
 * Task-level dubbing add-on stage configuration (subset isomorphic to workbench DubbingConfig):
 * text source is resolved automatically (translated text preferred), and output is always a dubbed track (video muxing is handled by the composition stage).
 */
export interface PipelineDubConfig {
  engine: DubbingEngineSelection;
  language?: string;
  voice: string;
  /** Global speech rate (1 = original speed) */
  globalSpeed: number;
  cloneQuality?: DubbingCloneQuality;
  /** Local parallel synthesis concurrency (1–3, default 1) */
  localConcurrency?: number;
  /** Automatic overflow fallback (default: truncate) */
  overflow?: DubbingOverflowMode;
  /** Overlapping cue resolution (default: shift) */
  overlapMode?: DubbingOverlapMode;
}

/** Task-level video composition add-on stage configuration (remaining matrix dimensions are automatically derived from upstream artifacts) */
export interface PipelineComposeConfig {
  /** Subtitle inclusion mode (default: 'hard' burn-in; 'none' replaces only the audio track and requires the dubbing stage to be enabled) */
  subtitle: 'hard' | 'soft' | 'none';
  /** Burn-in style preset ID (system preset or user style; used for UI display and recipe prefill) */
  styleId?: string;
  /** Style display name snapshot (shown in task details / recent tasks, unaffected by preset renames) */
  styleName?: string;
  /** Burn-in style (resolved and embedded at task creation; falls back to workbench default style if omitted) */
  style?: SubtitleStyle;
  /** Burn-in export video quality (falls back to global composition preferences if omitted) */
  videoQuality?: VideoQuality;
  /** Burn-in encoder mode (falls back to global composition preferences if omitted; automatically falls back to CPU if hardware encoding is unavailable at runtime) */
  encoderMode?: EncoderMode;
  /** Horizontally mirror/flip the video before burning subtitles (default false) */
  mirrorVideo?: boolean;
}

/** Manual checkpoint mode */
export type PipelineGateMode = 'manual' | 'auto';

/**
 * Manual gate configuration (default: 'auto' for fully automatic):
 * subtitle = subtitle proofreading (after subtitle stage succeeds, before dubbing/composition), dubbing = dubbing review (after dubbing, before composition).
 */
export interface PipelineGatesConfig {
  subtitle?: PipelineGateMode;
  dubbing?: PipelineGateMode;
}

export interface IFormData {
  /** Task type (carried by the task at runtime): distinguishes whether source subtitles are ASR-generated or user-imported. */
  taskType?: TaskProjectType;
  /** Source recipe name (recorded in the task snapshot when applying a user recipe in the wizard, shown in the task page title) */
  recipeName?: string;
  /** Dubbing add-on stage (disabled by default) */
  dub?: PipelineDubConfig;
  /** Composition add-on stage (disabled by default; available only for media-input tasks) */
  compose?: PipelineComposeConfig;
  /** Manual gates (fully automatic by default; meaningful only for tasks with add-on stages) */
  gates?: PipelineGatesConfig;
  /** Transcription engine (selected per task, default: builtin). */
  transcriptionEngine?: TranscriptionEngine;
  /** Transcription model name (engine-specific; for cloud engines, the model ID within the provider instance). */
  model?: string;
  /** Cloud ASR: selected cloud ASR provider instance ID (required when transcriptionEngine==='cloud'). */
  asrProviderId?: string;
  /** Prefer direct extraction of embedded text subtitles from media; when explicitly false, ignores embedded subtitles and forces ASR. Default: true. */
  useEmbeddedSubtitles?: boolean;
  translateContent: TranslateContent;
  targetSrtSaveOption: string;
  sourceSrtSaveOption?: string;
  customTargetSrtFileName: string;
  sourceLanguage: string;
  targetLanguage: string;
  translateRetryTimes: string;
  /** Translation provider ID. '-1' means no translation. */
  translateProvider?: string;
  subtitleOutputFormat?: SubtitleOutputFormat;
  /** Missing on legacy tasks; the singular format remains the compatibility fallback. */
  subtitleOutputFormats?: SubtitleOutputFormat[];
  subtitleLayout?: 'original' | 'two-line';
  subtitleLineWidth?: number;
  /**
   * Maximum display width/length per generated subtitle cue (CJK counts as 2, others count as 1).
   * 0 or empty = smart segmentation (engine default); -1 = unlimited (split only on pauses/punctuation, no hard length cut);
   * positive number = custom limit (splits at punctuation or word boundaries when exceeded).
   */
  maxSubtitleChars?: number;
  /** Task-specific cue limits; missing values retain the engine defaults. */
  subtitleMaxDuration?: number;
  subtitleMaxGap?: number;
  /** Keep detected pauses, without extending cue tails or merging across silence. */
  preserveSpeechPauses?: boolean;
  /**
   * Advanced faster-whisper decoding parameters (all task-level, optional).
   * When omitted, they are not passed so the engine retains its own defaults and temperature fallback schedule.
   */
  fasterWhisperBeamSize?: number;
  fasterWhisperBestOf?: number;
  fasterWhisperTemperature?: number;
  fasterWhisperCompressionRatioThreshold?: number;
  fasterWhisperLogProbThreshold?: number;
  fasterWhisperNoSpeechThreshold?: number;
  /** Remove Chinese punctuation (task-level toggle): replaces Chinese punctuation with spaces when enabled. Applies to source subtitles (Chinese source) and translated subtitles (Chinese target). Disabled by default. */
  removeChinesePunctuation?: boolean;
  /** AI semantic segmentation (refine pass A, openspec: add-ai-subtitle-refine). Disabled by default; legacy snapshots without this key treat it as disabled. */
  aiSegmentation?: boolean;
  /** AI subtitle correction (refine pass B). Disabled by default. */
  aiCorrection?: boolean;
  /** Missing retains the legacy correction policy; applied only to AI correction. */
  subtitleFillerPolicy?: 'remove-hesitations' | 'preserve';
  /** Task-local style for AI subtitle translation, never changes provider defaults. */
  subtitleTranslationStyle?: 'neutral' | 'conversational';
  /** Refine provider: default / 'follow-translation' = follow translation provider (resolves to the same provider when AI-based), or an explicit AI provider ID. */
  refineProvider?: string;
  /** Speaker diarization: analyzes speakers with a local sherpa model and aligns subtitles after transcription/translation. */
  speakerDiarization?: boolean;
  /** Known speaker count (2–8); 0/undefined = automatic clustering. */
  speakerDiarizationCount?: number;
  /** Whether to write `[Speaker N]` speaker labels into subtitle deliverables; default false (stored only in sidecar metadata). */
  speakerDiarizationEmbedInSubtitle?: boolean;
  /**
   * ASR reference manuscript (TXT / Markdown). Enabled when a path is provided; replaces only high-confidence matched text,
   * while timelines always come from ASR. Default/empty string disables it, preserving legacy task and recipe behavior.
   */
  manuscriptPath?: string;
  /** Display name at snapshot creation; manuscriptPath remains the single source of truth at runtime. */
  manuscriptName?: string;
  /** Glossary IDs included for matching in this task; undefined = fall back to "all enabled" (legacy behavior) */
  glossaryIds?: string[];
  /** Full-transcript summary toggle; default false, legacy snapshots/recipes without this key treat it as disabled. */
  generateSummary?: boolean;
  /**
   * Summary provider: default / 'follow-translation' = follow translation provider (must be AI),
   * or an explicit AI provider ID.
   */
  summaryProvider?: string;
}
