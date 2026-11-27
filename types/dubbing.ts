/**
 * TTS dubbing feature type definitions (shared by the dubbing workbench, alignment engine, and dubbing pipeline).
 *
 * Pure types/constants (no electron/fs dependencies), importable directly by main, renderer, and test:dubbing.
 * Cue timeline fields are compatible with SubtitleCue in main/helpers/subtitleFormats.ts
 * (startMs/endMs/text); the types layer does not depend back on main.
 */

/** Dubbing cue status (for row-level list). */
export type DubbingCueStatus =
  | 'pending' // Pending synthesis
  | 'synthesizing' // Synthesizing
  | 'done' // Done (fits within slot)
  | 'overlong' // Overlong warning (required speed factor exceeds threshold; needs manual handling)
  | 'accepted' // User explicitly borrowed following silence
  | 'failed'; // Synthesis failed; retryable

/** Indicates a role explicitly chose "use global default voice", distinct from unconfigured undefined. */
export const DUBBING_GLOBAL_VOICE_ID = '__global__' as const;

export interface DubbingSpeaker {
  id: number;
  name: string;
  color: string;
  cueCount: number;
  totalDurationMs: number;
}

export type DubbingSpeakerVoiceMap = Record<string, string>;

export interface DubbingSpeakerSettings {
  /** Role-local tempo multiplier, independent of voice overrides. */
  speed: number;
  /** Semitones; duration is preserved when changing pitch alone. */
  pitch: number;
}
export type DubbingSpeakerSettingsMap = Record<string, DubbingSpeakerSettings>;

export function assertDubbingSpeakerSettings(
  value: unknown,
): asserts value is DubbingSpeakerSettings {
  const settings = value as DubbingSpeakerSettings | null;
  if (
    !settings ||
    !Number.isFinite(settings.speed) ||
    settings.speed < 0.5 ||
    settings.speed > 2 ||
    !Number.isFinite(settings.pitch) ||
    settings.pitch < -12 ||
    settings.pitch > 12
  )
    throw new Error(
      'Invalid speaker settings: speed must be 0.5-2 and pitch -12-12 semitones',
    );
}

export function resolveDubbingSpeakerSettings(
  cue: DubbingSpeakerCueLike,
  settings: DubbingSpeakerSettingsMap = {},
): DubbingSpeakerSettings {
  const id = primaryDubbingSpeakerId(cue);
  const value = id ? settings[String(id)] : undefined;
  if (!value) return { speed: 1, pitch: 0 };
  assertDubbingSpeakerSettings(value);
  return value;
}

export interface DubbingSpeakerCueLike {
  speakerIds?: readonly number[];
  primarySpeakerId?: number;
  /** Represents an explicit per-cue override only. */
  voiceId?: string;
}

export function primaryDubbingSpeakerId(
  cue: DubbingSpeakerCueLike,
): number | undefined {
  const ids = (cue.speakerIds || []).filter(
    (id, index, all) =>
      Number.isInteger(id) && id > 0 && all.indexOf(id) === index,
  );
  return cue.primarySpeakerId && ids.includes(cue.primarySpeakerId)
    ? cue.primarySpeakerId
    : ids[0];
}

/** Per-cue override > primary speaker mapping > global voice. */
export function resolveDubbingVoiceId(
  cue: DubbingSpeakerCueLike,
  speakerVoiceMap: DubbingSpeakerVoiceMap,
  globalVoiceId: string,
): string {
  if (cue.voiceId) return cue.voiceId;
  const primaryId = primaryDubbingSpeakerId(cue);
  const speakerVoice = primaryId
    ? speakerVoiceMap[String(primaryId)]
    : undefined;
  return !speakerVoice || speakerVoice === DUBBING_GLOBAL_VOICE_ID
    ? globalVoiceId
    : speakerVoice;
}

export function cueInheritsSpeaker(
  cue: DubbingSpeakerCueLike,
  speakerId: number,
): boolean {
  return !cue.voiceId && primaryDubbingSpeakerId(cue) === speakerId;
}

/** Compare a retained artifact's actual voice with the cue's current resolution. */
export function dubbingVoiceNeedsUpdate(
  cue: DubbingSpeakerCueLike,
  speakerVoiceMap: DubbingSpeakerVoiceMap,
  globalVoiceId: string,
  synthesizedVoiceId?: string,
): boolean {
  return Boolean(
    synthesizedVoiceId &&
      synthesizedVoiceId !==
        resolveDubbingVoiceId(cue, speakerVoiceMap, globalVoiceId),
  );
}

export function missingDubbingSpeakerVoiceIds(
  speakers: readonly Pick<DubbingSpeaker, 'id' | 'cueCount'>[],
  speakerVoiceMap: DubbingSpeakerVoiceMap,
  availableVoiceIds?: ReadonlySet<string>,
): number[] {
  if (speakers.filter((speaker) => speaker.cueCount > 0).length <= 1) return [];
  return speakers
    .filter((speaker) => speaker.cueCount > 0)
    .filter((speaker) => {
      const voiceId = speakerVoiceMap[String(speaker.id)];
      if (!voiceId) return true;
      return (
        voiceId !== DUBBING_GLOBAL_VOICE_ID &&
        availableVoiceIds !== undefined &&
        !availableVoiceIds.has(voiceId)
      );
    })
    .map((speaker) => speaker.id);
}

/**
 * Headless flows have an explicit task-level global voice but no role picker.
 * Record that choice for active, unmapped roles while preserving user mappings
 * and roles whose merge conflict still requires an explicit decision.
 */
export function withDubbingGlobalSpeakerFallback(
  speakers: readonly Pick<DubbingSpeaker, 'id' | 'cueCount'>[],
  speakerVoiceMap: DubbingSpeakerVoiceMap,
  excludedSpeakerIds: ReadonlySet<number> = new Set<number>(),
): DubbingSpeakerVoiceMap {
  const next = { ...speakerVoiceMap };
  for (const speaker of speakers) {
    if (
      speaker.cueCount <= 0 ||
      excludedSpeakerIds.has(speaker.id) ||
      next[String(speaker.id)]
    ) {
      continue;
    }
    next[String(speaker.id)] = DUBBING_GLOBAL_VOICE_ID;
  }
  return next;
}

/** A dubbing cue = subtitle cue + dubbing extensions. */
export interface DubbingCue {
  /** Row index (0-based), stable identifier within a session. */
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  /**
   * Per-cue voice override; defaults to global voice.
   * D2: v1 supports manual assignment only; this field is also reserved for future automatic speaker diarization.
   */
  voiceId?: string;
  speakerIds?: number[];
  primarySpeakerId?: number;
  /** Actual voice ID used in the last successful synthesis, for accurate stale detection. */
  synthesizedVoiceId?: string;
  synthesizedInputKey?: string;
  /** Stale flag that retains old audio while blocking silent export. */
  needsUpdate?: boolean;
  status: DubbingCueStatus;
  /** Overlaps in timeline with an adjacent cue (overlap warning; v1 resolves by shifting forward based on start). */
  overlap?: boolean;
  /** Measured synthesized duration (ms, populated after synthesis to replace estimate in re-evaluation). */
  synthesizedMs?: number;
  /** Effective combined speed multiplier (1 = original speed; product of pre-control and post-processing). */
  appliedSpeed?: number;
  /** Path to synthesized WAV artifact (for row-level playback). */
  wavPath?: string;
  /** Failure reason (when status = 'failed'). */
  error?: string;
}

/** Engine selection: local sherpa model or cloud provider instance. */
export type DubbingEngineSelection =
  | { kind: 'local'; modelId: string }
  | { kind: 'cloud'; providerId: string };

/** Background audio handling (D3: two options in v1; vocal/accompaniment separation in v2). */
export type DubbingBackgroundMode = 'mute' | 'duck';

/** Output mode (only audioOnly is available when there is no video input). */
export type DubbingOutputMode =
  | 'audioOnly' // Audio only (wav/mp3)
  | 'replaceTrack' // Video with replaced audio track
  | 'mixTrack' // Ducking mixed video (retains ducked original track)
  | 'addTrack'; // MKV with added audio track (dual tracks: original + dubbed)

/** Container format for audio-only output. */
export type DubbingAudioFormat = 'wav' | 'mp3';

/** Handling for cues that remain overlong after fallback (user option). */
export type DubbingOverflowMode = 'truncate' | 'shift';

/**
 * Overlapping cue resolution strategy (v1.5):
 * - shift (default): shifts subsequent cues forward based on start (v1 behavior);
 * - mix: splits overlapping cues onto separate lanes anchored to original timeline, mixing via amix into a single dubbing track on export.
 */
export type DubbingOverlapMode = 'shift' | 'mix';

/** Voice cloning synthesis quality preset (zipvoice numSteps 4/8; high takes roughly twice as long). */
export type DubbingCloneQuality = 'standard' | 'high';

/** Global dubbing workbench configuration (persisted in userConfig). */
export interface DubbingConfig {
  engine: DubbingEngineSelection;
  /** Explicit speech language; missing/auto inherits this subtitle's language. */
  language?: string;
  /** Global default voice (can be overridden by per-cue voiceId). */
  voice: string;
  /** Overall speech speed (1 = original speed), stacked on top of alignment engine's per-cue speed adjustment. */
  globalSpeed: number;
  /** Cloning engine quality preset (consumed only by cloneOnly engines; defaults to standard). */
  cloneQuality?: DubbingCloneQuality;
  /** Local parallel synthesis concurrency (1-3, default 1; each worker keeps one model copy in memory). */
  localConcurrency?: number;
  background: DubbingBackgroundMode;
  output: DubbingOutputMode;
  /** Applies when output = 'audioOnly'. */
  audioFormat?: DubbingAudioFormat;
  /** Legacy plan preference; unresolved overlong cues always block export. */
  overflow?: DubbingOverflowMode;
  /** Overlapping cue resolution strategy (defaults to shift). */
  overlapMode?: DubbingOverlapMode;
  /** Also export time-shifted subtitles (useful for audio-only output). */
  exportShiftedSubtitle?: boolean;
}

export function assertDubbingConfig(
  value: unknown,
): asserts value is DubbingConfig {
  const config = value as DubbingConfig | null;
  const engine = config?.engine;
  const id =
    engine?.kind === 'local'
      ? engine.modelId
      : engine?.kind === 'cloud'
        ? engine.providerId
        : undefined;
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    typeof id !== 'string' ||
    !id.trim() ||
    typeof config.voice !== 'string' ||
    !config.voice.trim() ||
    !Number.isFinite(config.globalSpeed) ||
    config.globalSpeed < 0.5 ||
    config.globalSpeed > 2 ||
    !['mute', 'duck'].includes(config.background) ||
    !['audioOnly', 'replaceTrack', 'mixTrack', 'addTrack'].includes(
      config.output,
    ) ||
    (config.language !== undefined && typeof config.language !== 'string') ||
    (config.cloneQuality !== undefined &&
      !['standard', 'high'].includes(config.cloneQuality)) ||
    (config.localConcurrency !== undefined &&
      (!Number.isInteger(config.localConcurrency) ||
        config.localConcurrency < 1 ||
        config.localConcurrency > 3)) ||
    (config.audioFormat !== undefined &&
      !['wav', 'mp3'].includes(config.audioFormat)) ||
    (config.overflow !== undefined &&
      !['truncate', 'shift'].includes(config.overflow)) ||
    (config.overlapMode !== undefined &&
      !['shift', 'mix'].includes(config.overlapMode)) ||
    (config.exportShiftedSubtitle !== undefined &&
      typeof config.exportShiftedSubtitle !== 'boolean')
  )
    throw new Error('Invalid dubbing configuration');
}

// ── Alignment engine (input/output contract for alignment.ts pure functions) ──

/** Roadmap 3.4: only measured excess <=15% may be compressed automatically. */
export const ALIGN_PRE_SPEED_THRESHOLD = 1.0; // <= 1.0 original speed
export const ALIGN_ONESHOT_THRESHOLD = 1.15;
export const ALIGN_OVERLONG_THRESHOLD = 1.15;
export const DUBBING_ALIGNMENT_RULES_VERSION = 2;

/** Per-cue speed adjustment action. */
export type AlignmentSpeedAction =
  | { type: 'none' }
  | { type: 'preSpeed'; speed: number } // Pre-synthesis speed control
  | { type: 'atempo'; factor: number }; // Post-processing tempo adjustment (cloud re-evaluation branch)

/** Slot plan for a single cue. */
export interface AlignmentPlanItem {
  index: number;
  /** Target start time on the concatenated timeline (ms; may be later than original startMs after shifting). */
  targetStartMs: number;
  /** Actual occupied duration of this dubbing clip on the track (ms, after truncation). */
  durationMs: number;
  /** Original interval plus explicitly approved following silence. */
  slotMs: number;
  /** Estimated (or measured) duration / available slot. */
  ratio: number;
  action: AlignmentSpeedAction;
  /** Trailing silence padding (ms, when shorter than slot). */
  padMs: number;
  /** Required speed factor exceeds threshold; added to manual fallback list. */
  overlong: boolean;
  /** Overlaps in timeline with an adjacent cue (shift resolves by start-order shifting; mix anchors to original timeline on separate lanes). */
  overlap: boolean;
  /** Lane index (always 0 in shift mode; overlapping cues in mix mode are assigned to separate lanes). */
  lane: number;
}

/** Alignment engine output: complete slot plan ready to drive the concatenator. */
export interface AlignmentPlan {
  items: AlignmentPlanItem[];
  /** Overlong cue index list (= rows in items where overlong is true, redundant summary for direct UI access). */
  overlongIndexes: number[];
  /** Overlapping cue index list. */
  overlapIndexes: number[];
}

// ── Progress events (pushed via dubbing: IPC) ─────────────────────────────────

/** Pipeline stage. */
export type DubbingStage =
  | 'parse' // Parse subtitles
  | 'synthesize' // Synthesize cues one by one
  | 'align' // Align and re-evaluate
  | 'concat' // Concatenate audio tracks
  | 'mux' // Background audio processing and output muxing
  | 'done';

/** Row-level progress event payload. */
export interface DubbingProgressEvent {
  taskId: string;
  stage: DubbingStage;
  /** Overall percentage 0..100. */
  percent: number;
  /** Current cue index (during synthesize/align stages). */
  cueIndex?: number;
  /** Cue status change (for incremental UI row list updates). */
  cueStatus?: DubbingCueStatus;
}

// ── Renderer view (data shape for dubbing: IPC) ───────────────────────────────

/** Row view (projected from main-side SessionCue via cueView). */
export interface DubbingCueView {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  voiceId?: string;
  speakerIds?: number[];
  primarySpeakerId?: number;
  synthesizedVoiceId?: string;
  synthesizedInputKey?: string;
  needsUpdate?: boolean;
  status: DubbingCueStatus;
  overlap: boolean;
  /** Measured final duration (ms). */
  synthesizedMs?: number;
  /** Duration after user speed/pitch, before automatic alignment. */
  originalMeasuredMs?: number;
  /** Explicitly borrowed following silence; never shifts other cues. */
  borrowedMs?: number;
  /** Combined extra multiplier applied by alignment layer (excluding overall speech speed). */
  appliedSpeed?: number;
  /** Required combined multiplier for overlong cues. */
  requiredFactor?: number;
  /** Row-level synthesized artifact (for media:// playback). */
  wavPath?: string;
  error?: string;
}

/** Return value of dubbing:loadSubtitle. */
export interface DubbingSessionView {
  operationRecovery?: {
    requestId: string;
    channel: string;
    status: string;
    result?: { success: boolean; data?: DubbingExportView; error?: string };
    persistenceError?: string;
  };
  /** Present only for an editor that acquired this session, never a read-only snapshot. */
  leaseId?: string;
  workItemId?: string;
  sessionId: string;
  subtitlePath: string;
  videoPath?: string;
  mediaDurationMs: number;
  subtitleLanguage?: string;
  detectedLanguage?: string;
  configSnapshot?: DubbingConfig;
  cues: DubbingCueView[];
  speakers: DubbingSpeaker[];
  speakerVoiceMap: DubbingSpeakerVoiceMap;
  speakerSettings?: DubbingSpeakerSettingsMap;
  speakerSettingsConflicts?: Record<string, DubbingSpeakerSettings[]>;
  /** Multiple legacy mappings exist after speaker merge/reassignment and must be re-confirmed by the user. */
  speakerVoiceConflicts?: Record<string, string[]>;
  /** Batch synthesis is running in the background (renderer restores running state on reconnect). */
  running?: boolean;
}

/** dubbing:progress event payload (with optional cue snapshot). */
export interface DubbingProgressPayload extends DubbingProgressEvent {
  leaseId: string;
  cue?: DubbingCueView;
}

/** Return value of dubbing:start. */
export interface DubbingBatchView {
  doneCount: number;
  overlongIndexes: number[];
  overlapIndexes: number[];
  failedIndexes: number[];
  cancelled?: boolean;
  cues: DubbingCueView[];
}

/** Return value of dubbing:export. */
export interface DubbingExportView {
  outputPath: string;
  shiftedSubtitlePath?: string;
  skippedIndexes: number[];
}

// ── Session persistence (session.json, P1: resumable row status & artifacts) ──

/**
 * Layout of a cue in bilingual delivered subtitles: dubbing reads only the translated lines in [from, to),
 * and exported shifted subtitles restore the original lines using it (see main/helpers/dubbing/bilingualScript.ts).
 */
export interface BilingualCueDisplay {
  /** Trimmed non-empty lines of this cue in the delivered subtitle */
  lines: string[];
  /** Translated text occupies lines[from..to) */
  from: number;
  to: number;
}

/** Persisted single-row record (wavFile is a filename relative to the session directory). */
export interface PersistedDubbingCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  /** Present only for bilingual delivered subtitles when translated lines are located; absent in legacy session.json */
  display?: BilingualCueDisplay;
  voiceId?: string;
  speakerIds?: number[];
  primarySpeakerId?: number;
  synthesizedVoiceId?: string;
  synthesizedInputKey?: string;
  needsUpdate?: boolean;
  status: DubbingCueStatus;
  overlap: boolean;
  finalMs?: number;
  originalMeasuredMs?: number;
  borrowedMs?: number;
  appliedSpeed?: number;
  requiredFactor?: number;
  /** Synthesized artifact filename (relative to session directory; falls back to pending if missing on restore) */
  wavFile?: string;
  error?: string;
  action: AlignmentSpeedAction;
}

/** Session metadata file (<sessionsRoot>/<sessionId>/session.json). */
export interface DubbingSessionMeta {
  /** Creation was not yet acknowledged by a durable task reference. */
  pendingTaskLink?: boolean;
  hasSavedTextEdits?: boolean;
  version: 1;
  sessionId: string;
  subtitlePath: string;
  /** Subtitle content hash (sha1): validity check on restore; content changes invalidate the session */
  subtitleHash: string;
  videoPath?: string;
  mediaDurationMs: number;
  updatedAt: number;
  /** Most recently used dubbing configuration (populated back into workbench on restore) */
  configSnapshot?: DubbingConfig;
  /** Last task settings, used to merge explicit task changes with workbench edits. */
  pipelineConfigSnapshot?: DubbingConfig;
  subtitleLanguage?: string;
  detectedLanguage?: string;
  proofreadDataFile?: string;
  speakers?: DubbingSpeaker[];
  speakerVoiceMap?: DubbingSpeakerVoiceMap;
  speakerSettings?: DubbingSpeakerSettingsMap;
  speakerSettingsConflicts?: Record<string, DubbingSpeakerSettings[]>;
  speakerVoiceConflicts?: Record<string, string[]>;
  /**
   * Cumulative runtime speech-rate calibration (sum(estimated) / sum(measured)). Optional: legacy session.json omits this field;
   * falls back to zero calibration on restore without breaking version compatibility.
   */
  calibration?: { totalEstimatedMs: number; totalMeasuredMs: number };
  cues: PersistedDubbingCue[];
}

export const DUBBING_SESSION_META_VERSION = 1;
