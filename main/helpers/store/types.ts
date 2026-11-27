import { Provider, CustomParameterConfig } from '../../../types/provider';
import type { AsrProvider } from '../../../types/asrProvider';
import type { TtsProvider } from '../../../types/ttsProvider';
import type { ClonedVoice } from '../../../types/voiceClone';
import { ProofreadHistory, ProofreadTask } from '../../../types/proofread';
import { IFiles, TaskProject } from '../../../types';
import { WorkItem } from '../../../types/workItem';
import type { TranscriptionEngine } from '../../../types/engine';
import {
  GpuMode,
  MacAccelMode,
  AddonLoadResultInfo,
  AddonLoadHistoryEntry,
} from '../../../types/addon';
import type { DownloadEndpointConfig } from '../../../types/downloadConfig';
import type { CookieProfileMeta } from '../../../types/download';
import type {
  MergeOutputMode,
  VideoQuality,
  EncoderMode,
  UserStylePreset,
} from '../../../types/subtitleMerge';
import type { TaskRecipe } from '../../../types/recipe';
import type { Glossary } from '../../../types/glossary';
import type { CustomLanguage } from '../../../types/language';

export type LogEntry = {
  timestamp: number;
  message: string;
  type?: 'info' | 'error' | 'warning';
  /** Task project log ownership; system logs (e.g., updater) omit this field */
  projectId?: string;
};

export type StoreType = {
  translationProviders: Provider[];
  /** Cloud dictation (online ASR) provider instances (multi-instance, with credentials). Treated as [] when undefined. */
  asrProviders?: AsrProvider[];
  /** Cloud dubbing (TTS) provider instances (aligned with asrProviders semantics). Treated as [] when undefined. */
  ttsProviders?: TtsProvider[];
  /** User cloned voices ("My Voices") list. Treated as [] when undefined. */
  clonedVoices?: ClonedVoice[];
  userConfig: Record<string, any>;
  settings: {
    whisperCommand: string;
    language: string;
    /** User-defined language codes shown alongside the built-in task languages. */
    customLanguages?: CustomLanguage[];
    useLocalWhisper: boolean;
    builtinWhisperCommand: string;
    useCuda: boolean;
    /** GPU acceleration mode (replaces useCuda; useCuda kept only for rollback safety; applies to win/linux only) */
    gpuMode?: GpuMode;
    /**
     * NVIDIA GPU UUID selected for CUDA engines. Empty/undefined keeps the
     * system default. UUID is machine-local and intentionally not exported.
     */
    selectedCudaDevice?: string;
    /** One-time gpuMode migration notice flag: false=pending, true=notified */
    gpuMigrationNotified?: boolean;
    /** macOS (Apple Silicon) transcription acceleration mode: auto=prefer CoreML (default), metal=always Metal */
    macAccelMode?: MacAccelMode;
    /**
     * Unified storage root directory (Issue #388). When set, the 6 model directories and temp directory
     * resolve in order: "engine override > storageRoot/<existing default subdir name> > userData default",
     * see storagePaths.ts. Empty string / undefined = unset.
     */
    storageRoot?: string;
    /**
     * Standalone override for the whisper.cpp (ggml) models directory; defaults to following storageRoot / userData.
     * Note: previously hardcoded as an absolute default path in store defaults (passively persisted);
     * on startup, persisted values matching the factory default are normalized and removed (ipcStoreHandlers).
     */
    modelsPath?: string;
    maxContext?: number;
    useCustomTempDir?: boolean;
    customTempDir?: string;
    useVAD: boolean;
    checkUpdateOnStartup: boolean;
    preventSleepDuringTask: boolean;
    vadThreshold: number;
    vadMinSpeechDuration: number;
    vadMinSilenceDuration: number;
    vadMaxSpeechDuration: number;
    vadSpeechPad: number;
    vadSamplesOverlap: number;
    /** Anti-hallucination / anti-repetition: disconnects previous-text conditioning and suppresses repetition when enabled (builtin: max_context=0; faster-whisper: condition_on_previous_text=false + no_repeat_ngram/repetition_penalty, etc.). Off by default; enable as needed. */
    reduceRepetition?: boolean;
    /*
     * SubtitleOutcome preset is a **task-level** setting stored in userConfig.subtitleOutcome (formData),
     * sharing the same source as maxContext/useVAD/reduceRepetition and remembered as "last used", not in global settings.
     * It consolidates these low-level knobs into an intent-based single choice, deriving engine-specific parameters;
     * see main/helpers/engines/outcomePresets.ts for values and mapping.
     */
    /**
     * "Last used" memory for the default task engine + model (single global entry; kept together to prevent engine/model mismatch).
     * When using a cloud engine (engine==='cloud'), asrProviderId identifies the specific provider instance.
     */
    lastUsedTranscription?: {
      engine: TranscriptionEngine;
      model?: string;
      asrProviderId?: string;
    };
    /**
     * User draft for the read-through summary prompt. Falls back to the factory template in types/summaryPrompt.ts
     * when empty/undefined, avoiding hardcoding on first launch so future factory updates are not blocked.
     */
    summaryPrompt?: string;
    fasterWhisperDevice?: 'auto' | 'cpu' | 'cuda';
    fasterWhisperComputeType?: string;
    fasterWhisperModelsPath?: string;
    /** funasr model root directory override; falls back to userData/models/funasr */
    funasrModelsPath?: string;
    /** qwen model root directory override; falls back to userData/models/qwen */
    qwenModelsPath?: string;
    /** fireRed model root directory override; falls back to userData/models/firered */
    fireRedModelsPath?: string;
    /** NVIDIA Parakeet model root directory override; falls back to userData/models/parakeet */
    parakeetModelsPath?: string;
    /** TTS (dubbing) model root directory override; falls back to userData/models/tts */
    ttsModelsPath?: string;
    /** FunASR (SenseVoice via sherpa-onnx) inference provider; P1 supports cpu only, cuda/coreml reserved */
    funasrProvider?: 'cpu' | 'cuda' | 'coreml';
    /** FunASR inverse text normalization (numbers/punctuation), enabled by default */
    funasrUseItn?: boolean;
    /** FunASR decoding thread count, default 2 */
    funasrNumThreads?: number;
    /** Qwen3-ASR (sherpa-onnx) inference provider; P2 supports cpu only, cuda reserved */
    qwenProvider?: 'cpu' | 'cuda';
    /** Qwen3-ASR decoding thread count, default 2 */
    qwenNumThreads?: number;
    /** Qwen3-ASR max total sequence length, default 512 (aligned with upstream sherpa) */
    qwenMaxTotalLen?: number;
    /** Qwen3-ASR max new tokens per segment, default 128 */
    qwenMaxNewTokens?: number;
    /** Qwen3-ASR sampling temperature, default 1e-6 (near-greedy, deterministic) */
    qwenTemperature?: number;
    /** Qwen3-ASR top-p sampling threshold, default 0.8 */
    qwenTopP?: number;
    /** Qwen3-ASR random seed, default 42 */
    qwenSeed?: number;
    /** FireRedASR-AED (sherpa-onnx) inference provider; currently cpu only, cuda reserved */
    fireRedProvider?: 'cpu' | 'cuda';
    /** FireRedASR-AED decoding thread count, default 2 */
    fireRedNumThreads?: number;
    /** NVIDIA Parakeet TDT (sherpa-onnx) inference provider */
    parakeetProvider?: 'cpu' | 'cuda';
    /** NVIDIA Parakeet TDT decoding thread count, default 2 */
    parakeetNumThreads?: number;
    /** Global network proxy mode (none=direct; custom=manual URL) */
    proxyMode?: 'none' | 'custom';
    /** Proxy URL for custom mode, e.g. http://user:pass@host:port */
    proxyUrl?: string;
    /** Optional NO_PROXY list (comma-separated), default localhost,127.0.0.1 */
    proxyNoProxy?: string;
    /** User overrides for download endpoints (mirror/proxy); omitted fields use DEFAULT_DOWNLOAD_ENDPOINTS. */
    downloadEndpoints?: Partial<DownloadEndpointConfig>;
    /** Task list view: list=list, grid=grid (global, persisted across restarts) */
    taskViewMode?: 'list' | 'grid';
    /** Online video download: save directory (remembers last used value) */
    videoDownloadSavePath?: string;
    /** Online video download: resolution preset */
    videoDownloadQuality?: 'best' | '1080p' | '720p';
    /** Online video download: engine selection (auto=route by domain) */
    videoDownloadEngine?: 'auto' | 'yt-dlp' | 'lux';
    /** Online video download: concurrency (1-5, default 2) */
    videoDownloadConcurrency?: number;
    /** Online video download: site cookie profile metadata (cookie contents stored separately in userData/downloader-cookies/) */
    videoDownloadCookieProfiles?: CookieProfileMeta[];
    /** Window close behavior: smart=minimize to background if tasks running / quit when idle, background=always background, quit=always quit (macOS only; Win/Linux always use fallback) */
    closeAction?: 'smart' | 'background' | 'quit';
    /** Whether the first "moved to background" notice has been shown (set true when "Don't show again" is checked) */
    closeHintShown?: boolean;
    /** Cloud dictation "upload to third party" privacy consent: set true when user checks "Don't remind me again" to skip subsequent pre-run prompts. */
    cloudUploadConsent?: boolean;
    /**
     * Embedded subtitle confirmation before starting a task: set false when user checks "Remember my choice, don't ask again";
     * can also be re-enabled under "More Settings > General" ("Prompt me before starting"). Undefined / true = ask before starting
     * when video contains embedded subtitles (default for new users: key omitted from factory defaults).
     */
    embeddedSubtitlePrompt?: boolean;
  };
  providerVersion?: number;
  lastAddonLoadResult?: AddonLoadResultInfo;
  addonLoadHistory?: AddonLoadHistoryEntry[];
  whisperProbeHistory?: import('../../../types/whisperProbe').WhisperProbeResult[];
  /** Model names that have completed first-time CoreML compilation (at least one successful transcription), used to deduplicate "first-use latency" hints */
  coremlCompiledModels?: string[];
  customParameters?: Record<string, CustomParameterConfig>;
  proofreadHistories?: ProofreadHistory[]; // Legacy, kept for compatibility
  proofreadTasks?: ProofreadTask[]; // New batch tasks
  /** Unified work items (P19 WorkItem) */
  workItems?: WorkItem[];
  workItemsMigrationVersion?: number;
  /** Legacy flat task list (kept only for migration to taskProjects) */
  tasks?: IFiles[];
  /** Task project list (project-scoped, persisted across restarts) */
  taskProjects?: TaskProject[];
  /**
   * In-progress iFlytek (Xfyun) large-model audio transcription orders (resumable across sessions):
   * Key = `sha1(compressedAudio):providerInstanceId:languageProfile`; re-running the same task after restart skips upload and resumes polling.
   * Deleted upon completion/invalidation; lazily expires 72h after write (server keeps results for ~5 days).
   */
  xfyunPendingOrders?: Record<
    string,
    { orderId: string; signatureRandom: string; createdAt: number }
  >;
  /**
   * In-progress Gladia transcription jobs (resumable across sessions, aligned with xfyunPendingOrders semantics):
   * Key = `sha1(compressedAudio):providerInstanceId:model:language`; deleted upon completion/invalidation, lazily expires 72h after write.
   */
  gladiaPendingJobs?: Record<string, { id: string; createdAt: number }>;
  /**
   * Merge page output preferences (persisted across restarts). When encoderMode is persisted as hardware
   * but probed as unavailable in the current session, the UI falls back to CPU display without overwriting the stored value
   * (automatically recovers when returning to a hardware-capable environment).
   */
  mergePreferences?: {
    softContainer?: 'mkv' | 'mp4';
    outputMode?: MergeOutputMode;
    videoQuality?: VideoQuality;
    encoderMode?: EncoderMode;
  };
  /** User-saved subtitle style presets (shared between Merge Workbench "My Styles" and Task Wizard style selection) */
  mergeStylePresets?: UserStylePreset[];
  /** User task recipes (built-in recipes are code constants in renderer, not persisted) */
  taskRecipes?: TaskRecipe[];
  /** Global translation glossaries; sorted by order, all enabled glossaries are automatically read by AI translation/refinement. */
  glossaries?: Glossary[];
  [key: string]: any;
};
