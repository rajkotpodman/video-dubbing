import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { parseDubbingCueEdits } from '../../../types/dubbingCueDraft';
import { writableComposeExtension } from '../../../types/composeContainer';
import { logMessage } from '../storeManager';
import { ensureTempDir } from '../fileUtils';
import { TaskCancelledError } from '../taskContext';
import {
  getSessionDir,
  assertSessionAvailable,
  hashSubtitleContent,
  persistSessionMeta,
  flushSessionMeta,
  readSessionMeta,
  deleteSessionData,
  resolvePersistedCue,
} from './sessionStore';
import type {
  BilingualCueDisplay,
  DubbingSessionMeta,
} from '../../../types/dubbing';
import {
  parseSubtitleCues,
  detectSubtitleFormat,
  serializeSubtitleCues,
  type SubtitleCue,
} from '../subtitleFormats';
import { normalizeDubbingSpeechText } from './textNormalization';
import { resolveTtsModelRequestForVoice } from './ttsLanguageRules';
import { detectDubbingLanguage, dubbingSubtitleLanguage } from './language';
import { dubbingInputKey, dubbingInputNeedsUpdate } from './synthesisIdentity';
import {
  resolveTtsLanguage,
  localTtsLanguageError,
  ttsBaseLanguage,
} from '../../../types/ttsLanguage';
import {
  computeSlots,
  estimateDurationMs,
  createCalibration,
  updateCalibration,
  recheckAfterSynthesis,
  buildAlignmentPlan,
  shiftedTimeline,
  type CueSlot,
  type FinalCue,
  type RateCalibration,
} from './alignment';
import {
  wavDurationMs,
  atempoWav,
  fitSpeechWav,
  applySpeakerSettingsWav,
  trimPreviewWav,
  assembleTrack,
  amixWavs,
  encodeMp3,
  probeMediaDurationMs,
} from './audioPipeline';
import { enqueueCompose, cancelComposeJob } from '../compose/composeQueue';
import {
  createComposeOutput,
  type ComposePublicationState,
} from '../compose/composeOutput';
import type {
  AlignmentPlan,
  AlignmentSpeedAction,
  DubbingConfig,
  DubbingCueStatus,
  DubbingEngineSelection,
  DubbingOverflowMode,
  DubbingOverlapMode,
  DubbingProgressEvent,
  DubbingStage,
} from '../../../types/dubbing';
import {
  CLONE_CORRECTIVE_SPEED_MIN,
  CLONE_ZH_RATE_MAX_CPS,
  CLONE_ZH_RATE_TARGET_CPS,
  cjkCharCount,
} from '../../../types/voiceClone';
import {
  getTtsCapabilities,
  resolveTtsRequestIntervalMs,
} from '../../../types/ttsProvider';
import {
  TTS_MODELS,
  type TtsModelId,
  getTtsModelRequest,
  isTtsModelInstalled,
  resolveTtsVoiceSid,
} from '../ttsModelCatalog';
import { getSherpaTtsRuntime } from '../sherpaOnnx/ttsRuntime';
import { getTtsProviderById } from '../ttsProviderManager';
import { synthesizeSegment } from '../../service/tts';
import { getCloudProviderGate } from '../engines/cloudProviderGate';
import {
  findDubbingProofreadDataFile,
  loadDubbingSpeakerMetadata,
} from './speakerMetadata';
import { composeDisplayText, resolveDubbingScript } from './bilingualScript';
import {
  cueInheritsSpeaker,
  dubbingVoiceNeedsUpdate,
  missingDubbingSpeakerVoiceIds,
  primaryDubbingSpeakerId,
  resolveDubbingVoiceId,
  resolveDubbingSpeakerSettings,
  assertDubbingSpeakerSettings,
  assertDubbingConfig,
  type DubbingSpeakerSettings,
  type DubbingSpeakerSettingsMap,
  type DubbingSpeaker,
  type DubbingSpeakerVoiceMap,
} from '../../../types/dubbing';

// ===========================================================================
// Dubbing session and pipeline orchestration: parse subtitles -> per-cue synthesis (local sequential / cloud concurrency gate) -> alignment re-measurement
// -> slot assembly -> background audio / output format. Row-level progress events, AbortSignal cancellation, single-cue failure without aborting the batch.
// ===========================================================================

/** Per-cue state within a session (main-process superset of DubbingCue). */
export interface SessionCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  /** Layout of bilingual delivery subtitles: text contains only the translation, and exported shifted subtitles preserve source lines based on this. */
  display?: BilingualCueDisplay;
  voiceId?: string;
  speakerIds?: number[];
  primarySpeakerId?: number;
  synthesizedVoiceId?: string;
  synthesizedInputKey?: string;
  needsUpdate?: boolean;
  status: DubbingCueStatus;
  overlap: boolean;
  /** Measured final duration (ms, after all speed adjustments). */
  finalMs?: number;
  originalMeasuredMs?: number;
  borrowedMs?: number;
  /** Combined extra speed factor applied by the alignment layer (excluding the user's global speech rate). */
  appliedSpeed?: number;
  wavPath?: string;
  error?: string;
  /** Required combined speed factor for overlong cues (for UI hints). */
  requiredFactor?: number;
  action: AlignmentSpeedAction;
}

export interface DubbingSession {
  pendingTaskLink?: boolean;
  hasSavedTextEdits?: boolean;
  id: string;
  subtitlePath: string;
  /** Subtitle content hash (used to validate session persistence recovery) */
  subtitleHash: string;
  videoPath?: string;
  mediaDurationMs: number;
  cues: SessionCue[];
  proofreadDataFile?: string;
  speakers: DubbingSpeaker[];
  speakerVoiceMap: DubbingSpeakerVoiceMap;
  speakerSettings?: DubbingSpeakerSettingsMap;
  speakerSettingsConflicts?: Record<string, DubbingSpeakerSettings[]>;
  speakerVoiceConflicts: Record<string, string[]>;
  workDir: string;
  running: boolean;
  abort: AbortController | null;
  calibration: RateCalibration;
  lastConfig?: DubbingConfig;
  pipelineConfigSnapshot?: DubbingConfig;
  subtitleLanguage?: string;
  detectedLanguage?: string;
  workItemId?: string;
  /**
   * Whether the session data has been deleted (cascaded from task deletion or confirmed rebuild).
   * Once set, all persistence writes become no-ops: batch finally / per-cue throttled saves
   * must not recreate an already rmSync'd session directory (guard against delete <-> flush race).
   */
  disposed?: boolean;
}

const sessions = new Map<string, DubbingSession>();

export function getDubbingSession(id: string): DubbingSession | undefined {
  assertSessionAvailable(id);
  return sessions.get(id);
}

export function resolvedSessionCueVoice(
  session: DubbingSession,
  cue: SessionCue,
  globalVoiceId: string,
): string {
  return resolveDubbingVoiceId(cue, session.speakerVoiceMap, globalVoiceId);
}

export function resolvedDubbingLanguage(
  config: Pick<DubbingConfig, 'engine' | 'language'>,
  voiceId: string,
  context: { subtitleLanguage?: string; detectedLanguage?: string } = {},
): string | undefined {
  let voiceLanguage: string | undefined;
  if (config.engine.kind === 'local') {
    const spec = TTS_MODELS[config.engine.modelId as TtsModelId];
    if (spec?.cloneOnly) {
      const { getClonedVoiceById } =
        require('../voiceClone/voiceCloneManager') as typeof import('../voiceClone/voiceCloneManager');
      voiceLanguage = getClonedVoiceById(voiceId)?.language;
    } else {
      voiceLanguage =
        spec?.voices.find((v) => v.id === voiceId)?.lang ??
        spec?.voices.find((v) => v.id === spec.defaultVoiceId)?.lang;
    }
  } else {
    const provider = getTtsProviderById(config.engine.providerId);
    if (provider?.type === 'edge' || provider?.type === 'azureSpeech') {
      voiceLanguage = /^([a-z]{2,3}-[A-Za-z]{2,4})-/.exec(voiceId)?.[1];
    }
  }
  return resolveTtsLanguage({
    ...context,
    language: config.language,
    voiceLanguage,
  });
}

/** Recompute from successful artifacts, never from the last attempted batch. */
export function syncDubbingVoiceStaleness(
  session: DubbingSession,
  config: DubbingConfig,
): number {
  session.detectedLanguage =
    detectDubbingLanguage(session.cues.map((c) => c.text).join('\n')) ??
    session.detectedLanguage;
  let count = 0;
  for (const cue of session.cues) {
    if (!cue.wavPath) continue;
    const synthesizedVoiceId =
      cue.synthesizedVoiceId || session.lastConfig?.voice;
    if (!cue.synthesizedVoiceId) cue.synthesizedVoiceId = synthesizedVoiceId;
    const voiceId = resolvedSessionCueVoice(session, cue, config.voice);
    const settings = resolveDubbingSpeakerSettings(
      cue,
      session.speakerSettings,
    );
    const key = dubbingInputKey(
      config,
      voiceId,
      normalizeDubbingSpeechText(cue.text),
      resolvedDubbingLanguage(config, voiceId, session),
      settings,
      { startMs: cue.startMs, endMs: cue.endMs },
    );
    cue.needsUpdate =
      (!cue.synthesizedInputKey &&
        (settings.speed !== 1 || settings.pitch !== 0)) ||
      dubbingInputNeedsUpdate(cue.synthesizedInputKey, key, config) ||
      dubbingVoiceNeedsUpdate(
        cue,
        session.speakerVoiceMap,
        config.voice,
        synthesizedVoiceId,
      );
    if (cue.needsUpdate) count += 1;
  }
  return count;
}

/** Session -> persisted metadata (converts wav paths to filenames relative to the session directory) */
function toSessionMeta(session: DubbingSession): DubbingSessionMeta {
  return {
    version: 1,
    pendingTaskLink: session.pendingTaskLink,
    hasSavedTextEdits: session.hasSavedTextEdits,
    sessionId: session.id,
    subtitlePath: session.subtitlePath,
    subtitleHash: session.subtitleHash,
    videoPath: session.videoPath,
    mediaDurationMs: session.mediaDurationMs,
    updatedAt: Date.now(),
    configSnapshot: session.lastConfig,
    pipelineConfigSnapshot: session.pipelineConfigSnapshot,
    subtitleLanguage: session.subtitleLanguage,
    detectedLanguage: session.detectedLanguage,
    proofreadDataFile: session.proofreadDataFile,
    speakers: session.speakers,
    speakerVoiceMap: session.speakerVoiceMap,
    speakerSettings: session.speakerSettings,
    speakerSettingsConflicts: session.speakerSettingsConflicts,
    speakerVoiceConflicts: session.speakerVoiceConflicts,
    // Persist calibration with the session so reopened partial sessions do not restart speech-rate estimation from zero
    calibration: session.calibration,
    cues: session.cues.map((c) => ({
      index: c.index,
      startMs: c.startMs,
      endMs: c.endMs,
      text: c.text,
      display: c.display,
      voiceId: c.voiceId,
      speakerIds: c.speakerIds,
      primarySpeakerId: c.primarySpeakerId,
      synthesizedVoiceId: c.synthesizedVoiceId,
      synthesizedInputKey: c.synthesizedInputKey,
      needsUpdate: c.needsUpdate,
      // Interrupted snapshot: persist 'synthesizing' as 'pending' (resumes synthesis on reopen)
      status: c.status === 'synthesizing' ? 'pending' : c.status,
      overlap: c.overlap,
      finalMs: c.finalMs,
      originalMeasuredMs: c.originalMeasuredMs,
      borrowedMs: c.borrowedMs,
      appliedSpeed: c.appliedSpeed,
      requiredFactor: c.requiredFactor,
      wavFile: c.wavPath ? path.basename(c.wavPath) : undefined,
      error: c.error,
      action: c.action,
    })),
  };
}

/** Throttled persistence after per-cue state changes (called frequently during batch synthesis) */
export function persistDubbingSession(session: DubbingSession): void {
  if (session.disposed) return;
  persistSessionMeta(toSessionMeta(session));
}

/** Immediate persistence at key checkpoints (after batch completion / export / dispose) */
export function flushDubbingSession(session: DubbingSession): void {
  if (session.disposed) return;
  flushSessionMeta(toSessionMeta(session));
}

/** Parse subtitles and create a session (media duration probed via ffmpeg -i; 0 if no video). */
export async function createDubbingSession(
  subtitlePath: string,
  videoPath?: string,
  proofreadDataFile?: string,
  subtitleLanguage?: string,
): Promise<DubbingSession> {
  const content = fs.readFileSync(subtitlePath, 'utf-8');
  const format = detectSubtitleFormat(subtitlePath);
  const parsed = parseSubtitleCues(content, format);
  if (parsed.length === 0) {
    throw new Error('Subtitle file is empty or could not be parsed');
  }
  const mediaDurationMs = videoPath ? await probeMediaDurationMs(videoPath) : 0;
  const sidecar = findDubbingProofreadDataFile(subtitlePath, proofreadDataFile);
  const speakerMetadata = loadDubbingSpeakerMetadata(
    subtitlePath,
    parsed,
    proofreadDataFile,
    sidecar,
  );
  // Bilingual delivery subtitles speak only the translated lines, matching pipeline reconstruction of translation-only subtitles (issue #537).
  const script = resolveDubbingScript(subtitlePath, parsed, sidecar?.data);
  if (script.unresolved.length) {
    logMessage(
      `dubbing: ${script.unresolved.length}/${parsed.length} cues of ${path.basename(subtitlePath)} are bilingual but their translation line was not found, so the whole text is dubbed`,
      'warning',
    );
  }
  // Only treat the sidecar target language as the dubbing language when translated lines are actually matched.
  const scriptLanguage =
    script.bilingual && script.unresolved.length < parsed.length
      ? script.targetLanguage
      : undefined;

  const id = randomUUID();
  // Persistent session directory (under app data dir): preserved across dispose so reopening can restore it
  const workDir = getSessionDir(id);
  fs.mkdirSync(workDir, { recursive: true });

  const session: DubbingSession = {
    id,
    pendingTaskLink: true,
    subtitlePath,
    subtitleHash: hashSubtitleContent(content),
    subtitleLanguage:
      subtitleLanguage ??
      scriptLanguage ??
      dubbingSubtitleLanguage(subtitlePath, proofreadDataFile),
    detectedLanguage: detectDubbingLanguage(
      script.cues.map((c) => c.text).join('\n'),
    ),
    videoPath,
    mediaDurationMs,
    workDir,
    running: false,
    abort: null,
    calibration: createCalibration(),
    proofreadDataFile: speakerMetadata.proofreadDataFile,
    speakers: speakerMetadata.speakers,
    speakerVoiceMap: {},
    speakerVoiceConflicts: {},
    cues: parsed.map((c: SubtitleCue, index: number) => {
      const assignment = speakerMetadata.assignments[index] || {};
      return {
        index,
        startMs: c.startMs,
        endMs: c.endMs,
        text: script.cues[index].text,
        ...(script.cues[index].display
          ? { display: script.cues[index].display }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(assignment, 'speakerIds')
          ? { speakerIds: [...(assignment.speakerIds || [])] }
          : {}),
        ...(assignment.primarySpeakerId
          ? { primarySpeakerId: assignment.primarySpeakerId }
          : {}),
        status: 'pending' as DubbingCueStatus,
        overlap: false,
        action: { type: 'none' as const },
      };
    }),
  };
  // Run overlap detection up front during load so warnings are immediately visible in the UI.
  const slots = computeSlots(session.cues, {
    mediaDurationMs: mediaDurationMs || undefined,
  });
  for (const slot of slots) {
    if (slot.overlapNext) session.cues[slot.index].overlap = true;
  }
  sessions.set(id, session);
  try {
    flushSessionMeta(toSessionMeta(session), true);
  } catch (error) {
    deleteDubbingSessionData(id);
    throw error;
  }
  return session;
}

/** Session restore result: ok = restored; stale = subtitle changed, rebuild required; missing = no recoverable data */
export type RestoreSessionResult =
  | { kind: 'ok'; session: DubbingSession }
  | { kind: 'stale'; subtitlePath: string; videoPath?: string }
  | { kind: 'missing' };

/**
 * Restore a session by sessionId: cue states and artifacts are restored only if the subtitle content hash matches;
 * if a single cue's wav is missing, only that cue falls back to pending. In-memory sessions are reused directly.
 */
export function restoreDubbingSession(
  sessionId: string,
  options?: { cache?: boolean },
): RestoreSessionResult {
  assertSessionAvailable(sessionId);
  const existing = sessions.get(sessionId);
  if (existing) return { kind: 'ok', session: existing };

  const meta = readSessionMeta(sessionId);
  if (!meta) return { kind: 'missing' };
  if (!fs.existsSync(meta.subtitlePath)) {
    return { kind: 'missing' };
  }
  const content = fs.readFileSync(meta.subtitlePath, 'utf-8');
  if (hashSubtitleContent(content) !== meta.subtitleHash) {
    return {
      kind: 'stale',
      subtitlePath: meta.subtitlePath,
      videoPath: meta.videoPath,
    };
  }

  const parsed = parseSubtitleCues(
    content,
    detectSubtitleFormat(meta.subtitlePath),
  );
  const refreshed = loadDubbingSpeakerMetadata(
    meta.subtitlePath,
    parsed,
    meta.proofreadDataFile,
  );
  const hasRefreshedMetadata = Boolean(refreshed.proofreadDataFile);
  const speakerVoiceMap: DubbingSpeakerVoiceMap = {
    ...(meta.speakerVoiceMap || {}),
  };
  const speakerVoiceConflicts: Record<string, string[]> = {
    ...(meta.speakerVoiceConflicts || {}),
  };
  const speakerSettings = { ...meta.speakerSettings };
  const speakerSettingsConflicts = { ...meta.speakerSettingsConflicts };

  // A renamed role keeps the same ID and therefore its mapping. If assignments
  // changed (for example a merge), collect all old candidate voices for the new
  // primary role; one candidate can migrate automatically, conflicting voices
  // require an explicit choice in the workbench.
  if (hasRefreshedMetadata) {
    const activeSpeakerIds = new Set(
      refreshed.speakers.map((speaker) => String(speaker.id)),
    );
    for (const speakerId of Object.keys(speakerVoiceConflicts)) {
      if (!activeSpeakerIds.has(speakerId)) {
        delete speakerVoiceConflicts[speakerId];
      }
    }
    const candidates = new Map<number, Set<string>>();
    for (const speakerId of Object.keys(speakerSettingsConflicts)) {
      if (!activeSpeakerIds.has(speakerId))
        delete speakerSettingsConflicts[speakerId];
    }
    const settingsCandidates = new Map<
      number,
      Map<string, DubbingSpeakerSettings>
    >();
    meta.cues.forEach((persisted, index) => {
      const newAssignment = refreshed.assignments[index];
      if (!newAssignment) return;
      const newPrimary = primaryDubbingSpeakerId(newAssignment);
      const oldPrimary = primaryDubbingSpeakerId(persisted);
      if (!newPrimary) return;
      const choices =
        settingsCandidates.get(newPrimary) ||
        new Map<string, DubbingSpeakerSettings>();
      const addSettings = (value: DubbingSpeakerSettings) => {
        assertDubbingSpeakerSettings(value);
        choices.set(`${value.speed}:${value.pitch}`, value);
      };
      if (speakerSettings[String(newPrimary)])
        addSettings(speakerSettings[String(newPrimary)]);
      if (oldPrimary)
        addSettings(
          resolveDubbingSpeakerSettings(persisted, meta.speakerSettings),
        );
      for (const id of new Set([newPrimary, oldPrimary])) {
        if (id)
          (meta.speakerSettingsConflicts?.[String(id)] || []).forEach(
            addSettings,
          );
      }
      settingsCandidates.set(newPrimary, choices);
      const values = candidates.get(newPrimary) || new Set<string>();
      const currentVoice = speakerVoiceMap[String(newPrimary)];
      const previousVoice = oldPrimary
        ? speakerVoiceMap[String(oldPrimary)]
        : undefined;
      if (currentVoice) values.add(currentVoice);
      if (previousVoice) values.add(previousVoice);
      candidates.set(newPrimary, values);
    });
    for (const [speakerId, voices] of candidates) {
      if (voices.size === 1) {
        speakerVoiceMap[String(speakerId)] = Array.from(voices)[0];
        delete speakerVoiceConflicts[String(speakerId)];
      } else if (voices.size > 1) {
        delete speakerVoiceMap[String(speakerId)];
        speakerVoiceConflicts[String(speakerId)] = Array.from(voices);
      }
    }
    for (const [speakerId, choices] of settingsCandidates) {
      if (choices.size === 1) {
        speakerSettings[String(speakerId)] = Array.from(choices.values())[0];
        delete speakerSettingsConflicts[String(speakerId)];
      } else if (choices.size > 1) {
        speakerSettingsConflicts[String(speakerId)] = Array.from(
          choices.values(),
        );
      }
    }
  }

  const session: DubbingSession = {
    id: meta.sessionId,
    subtitlePath: meta.subtitlePath,
    subtitleHash: meta.subtitleHash,
    videoPath:
      meta.videoPath && fs.existsSync(meta.videoPath)
        ? meta.videoPath
        : undefined,
    mediaDurationMs: meta.mediaDurationMs,
    workDir: getSessionDir(meta.sessionId),
    running: false,
    abort: null,
    // Restore persisted calibration when available (legacy meta without this field starts from zero)
    calibration:
      meta.calibration &&
      Number.isFinite(meta.calibration.totalEstimatedMs) &&
      Number.isFinite(meta.calibration.totalMeasuredMs)
        ? {
            totalEstimatedMs: meta.calibration.totalEstimatedMs,
            totalMeasuredMs: meta.calibration.totalMeasuredMs,
          }
        : createCalibration(),
    lastConfig: meta.configSnapshot,
    pendingTaskLink: meta.pendingTaskLink,
    hasSavedTextEdits: meta.hasSavedTextEdits,
    pipelineConfigSnapshot: meta.pipelineConfigSnapshot,
    subtitleLanguage:
      meta.subtitleLanguage ??
      dubbingSubtitleLanguage(meta.subtitlePath, meta.proofreadDataFile),
    detectedLanguage: meta.detectedLanguage,
    proofreadDataFile: refreshed.proofreadDataFile || meta.proofreadDataFile,
    speakers: hasRefreshedMetadata ? refreshed.speakers : meta.speakers || [],
    speakerVoiceMap,
    speakerSettings,
    speakerSettingsConflicts,
    speakerVoiceConflicts,
    cues: meta.cues.map((persisted) => {
      const resolved = resolvePersistedCue(meta.sessionId, persisted);
      const assignment = hasRefreshedMetadata
        ? refreshed.assignments[resolved.index] || {}
        : resolved;
      return {
        index: resolved.index,
        startMs: resolved.startMs,
        endMs: resolved.endMs,
        text: resolved.text,
        ...(resolved.display ? { display: resolved.display } : {}),
        voiceId: resolved.voiceId,
        ...(Object.prototype.hasOwnProperty.call(assignment, 'speakerIds')
          ? { speakerIds: [...(assignment.speakerIds || [])] }
          : {}),
        ...(assignment.primarySpeakerId
          ? { primarySpeakerId: assignment.primarySpeakerId }
          : {}),
        synthesizedVoiceId: resolved.synthesizedVoiceId,
        synthesizedInputKey: resolved.synthesizedInputKey,
        needsUpdate: resolved.needsUpdate,
        status: resolved.status,
        overlap: resolved.overlap,
        finalMs: resolved.finalMs,
        originalMeasuredMs: resolved.originalMeasuredMs,
        borrowedMs: resolved.borrowedMs,
        appliedSpeed: resolved.appliedSpeed,
        requiredFactor: resolved.requiredFactor,
        wavPath: resolved.wavPath,
        error: resolved.error,
        action: resolved.action,
      };
    }),
  };
  if (session.lastConfig)
    syncDubbingVoiceStaleness(session, session.lastConfig);
  if (options?.cache !== false) sessions.set(session.id, session);
  logMessage(
    `dubbing session restored: ${session.id} (${session.cues.filter((c) => c.wavPath).length}/${session.cues.length} cues with artifacts)`,
    'info',
  );
  return { kind: 'ok', session };
}

/**
 * Release a session (on file switch / page close): keeps directory and metadata so reopening can restore it.
 * When keepRunning=true (leaving the page) and a batch is running, execution is not aborted -- the batch continues in the background,
 * the session stays in memory for live reconnection from recent tasks, and the IPC layer updates the task item status upon completion.
 */
export function disposeDubbingSession(
  id: string,
  opts?: { keepRunning?: boolean },
): void {
  const session = sessions.get(id);
  if (!session) return;
  if (opts?.keepRunning && session.running) {
    persistDubbingSession(session);
    return;
  }
  session.abort?.abort();
  sessions.delete(id);
  const hasArtifacts = session.cues.some(
    (c) => c.wavPath || c.status === 'failed',
  );
  const hasRoleSettings =
    Object.keys(session.speakerVoiceMap).length > 0 ||
    Object.keys(session.speakerSettings || {}).length > 0;
  if (
    hasArtifacts ||
    hasRoleSettings ||
    session.workItemId ||
    session.lastConfig ||
    session.hasSavedTextEdits
  ) {
    flushDubbingSession(session);
  } else {
    session.disposed = true;
    deleteSessionData(id);
  }
}

/** Permanently delete session data (cascaded from task deletion or user-confirmed rebuild). */
export function deleteDubbingSessionData(id: string): void {
  deleteSessionData(id);
  forgetDubbingSession(id);
}

export function forgetDubbingSession(id: string): void {
  const session = sessions.get(id);
  if (session) {
    // Set disposed before aborting so that after an active batch is interrupted, its finally / per-cue persistence
    // becomes a no-op instead of recreating the just-deleted session directory
    session.disposed = true;
    session.abort?.abort();
    sessions.delete(id);
  }
}

// ── Engine adapter (unifies local worker / cloud service behind a single synth function) ──

interface EngineAdapter {
  concurrency: number;
  synthesize: (
    text: string,
    voiceId: string,
    speed: number,
    outWavPath: string,
    signal?: AbortSignal,
    language?: string,
    preview?: import('../../../types/ttsProvider').TtsSegmentRequest['preview'],
  ) => Promise<{ durationMs: number }>;
}

function buildEngineAdapter(
  engine: DubbingEngineSelection,
  opts?: { cloneQuality?: 'standard' | 'high'; localConcurrency?: number },
): EngineAdapter {
  if (engine.kind === 'local') {
    const modelId = engine.modelId as TtsModelId;
    const spec = TTS_MODELS[modelId];
    if (!spec) throw new Error(`Unknown local TTS model: ${engine.modelId}`);
    if (!isTtsModelInstalled(modelId)) {
      throw new Error(
        `Local model ${spec.displayName} is not installed. Please download it on the "Dubbing Services" page first.`,
      );
    }
    const model = getTtsModelRequest(modelId);
    const runtime = getSherpaTtsRuntime();
    // Local parallel synthesis: process pool scales on demand (one model instance per worker in memory, shrunk after batch ends).
    const localConcurrency = Math.max(
      1,
      Math.min(3, Math.floor(Number(opts?.localConcurrency)) || 1),
    );
    runtime.setPoolSize(localConcurrency);

    const runSynthesize = async (
      req: Parameters<typeof runtime.synthesize>[0],
      signal?: AbortSignal,
    ) => {
      if (signal?.aborted) throw new TaskCancelledError();
      const { id, result } = runtime.synthesize(req);
      const onAbort = () => runtime.cancel(id);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await result;
        return { durationMs: r.durationMs };
      } catch (e) {
        if ((e as { code?: string })?.code === 'cancelled') {
          throw new TaskCancelledError();
        }
        throw e;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    };

    if (spec.cloneOnly) {
      // Zero-shot voice cloning (zipvoice): voiceId = cloned voice ID, reference pair injected per synthesis call.
      // Measured speed parameter is severely non-linear -> declared 'none', so per-cue duration convergence uses the atempo re-measurement branch;
      // user global speech rate is still passed through via speed (for listening preference, excluded from alignment decisions).
      const { getClonedVoiceById } =
        require('../voiceClone/voiceCloneManager') as typeof import('../voiceClone/voiceCloneManager');
      return {
        concurrency: localConcurrency, // Parallel process pool (one model instance in memory per worker)
        synthesize: async (
          text,
          voiceId,
          speed,
          outWavPath,
          signal,
          language,
        ) => {
          if (localTtsLanguageError(modelId, language))
            throw new Error(
              `${spec.displayName} does not support dubbing language ${language}. Please choose an engine that supports this language.`,
            );
          const voice = getClonedVoiceById(voiceId);
          if (!voice || voice.engine !== 'zipvoice') {
            throw new Error('Cloned voice does not exist or has been deleted. Please select another voice.');
          }
          if (!voice.refWavPath || !fs.existsSync(voice.refWavPath)) {
            throw new Error(
              `Reference audio for cloned voice "${voice.name}" is missing. Please delete and recreate it.`,
            );
          }
          const r = await runSynthesize(
            {
              model,
              text,
              language,
              sid: 0,
              speed,
              outWavPath,
              generationConfig: {
                refWavPath: voice.refWavPath,
                refText: voice.refText || '',
                referenceLanguage: voice.language,
                // Quality preset: standard=4 (RTF ~0.44) / high=8 (~0.91, roughly 2x duration).
                numSteps: opts?.cloneQuality === 'high' ? 8 : 4,
              },
            },
            signal,
          );
          // Cross-lingual compression correction (closed-loop, deterministic): with English reference + Chinese text,
          // the model severely underestimates duration, compressing Chinese to 8-12 chars/sec (natural is 3.5-5.5, sounding
          // slurred). The speed parameter exhibits cliff-like non-linearity (0.53 -> 0.9 chars/sec, 10x overshoot) and is
          // unusable -- instead, when measured character rate exceeds threshold, slow down via atempo to the target rate
          // (linear and accurate). Cues still exceeding their slot after slowdown fall back to the existing overlong handler.
          const zhChars = cjkCharCount(text);
          if (zhChars >= 4 && r.durationMs > 0) {
            const cps = zhChars / (r.durationMs / 1000);
            if (cps > CLONE_ZH_RATE_MAX_CPS) {
              const factor = Math.max(
                CLONE_CORRECTIVE_SPEED_MIN,
                CLONE_ZH_RATE_TARGET_CPS / cps,
              );
              const ratePath = outWavPath.replace(/\.wav$/i, '.rate.wav');
              await atempoWav(outWavPath, ratePath, factor, signal);
              fs.copyFileSync(ratePath, outWavPath);
              fs.rmSync(ratePath, { force: true });
              return { durationMs: wavDurationMs(outWavPath) };
            }
          }
          return r;
        },
      };
    }

    return {
      concurrency: localConcurrency, // Parallel process pool (one model instance in memory per worker)
      synthesize: async (
        text,
        voiceId,
        speed,
        outWavPath,
        signal,
        language,
      ) => {
        if (localTtsLanguageError(modelId, language))
          throw new Error(
            `${spec.displayName} does not support dubbing language ${language}. Please choose an engine that supports this language.`,
          );
        return runSynthesize(
          {
            model: resolveTtsModelRequestForVoice(
              spec,
              model,
              voiceId,
              language,
            ),
            text,
            language,
            sid: resolveTtsVoiceSid(spec, voiceId),
            speed,
            outWavPath,
          },
          signal,
        );
      },
    };
  }

  const provider = getTtsProviderById(engine.providerId);
  if (!provider)
    throw new Error('Selected cloud dubbing provider does not exist. Please configure it on the "Engines & Models" page first.');
  const caps = getTtsCapabilities(provider.type);
  const concurrency = Math.max(
    1,
    Math.floor(Number(provider.concurrency)) || caps.concurrency || 1,
  );
  const gate = getCloudProviderGate(`tts:${provider.id}`);
  gate.setLimits(concurrency, resolveTtsRequestIntervalMs(provider));
  return {
    concurrency,
    synthesize: async (
      text,
      voiceId,
      speed,
      outWavPath,
      signal,
      language,
      preview,
    ) => {
      const release = await gate.acquire(signal);
      try {
        const r = await synthesizeSegment(provider, {
          text,
          language,
          voice: voiceId,
          speed,
          outWavPath,
          signal,
          preview,
        });
        return { durationMs: r.durationMs };
      } finally {
        release();
      }
    },
  };
}

// ── Per-cue synthesis + alignment re-measurement (shared by batch and single-cue regeneration) ──

async function synthesizeAndAlignCue(
  session: DubbingSession,
  cue: SessionCue,
  slot: CueSlot,
  adapter: EngineAdapter,
  config: DubbingConfig,
  signal?: AbortSignal,
  retainPreviousArtifact = false,
): Promise<void> {
  const globalSpeed =
    Number.isFinite(config.globalSpeed) && config.globalSpeed > 0
      ? config.globalSpeed
      : 1;
  const voiceId = resolvedSessionCueVoice(session, cue, config.voice);
  const speakerSettings = resolveDubbingSpeakerSettings(
    cue,
    session.speakerSettings,
  );
  const previousWavPath = cue.wavPath;
  const attemptId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const wavPath = path.join(
    session.workDir,
    `cue-${cue.index}-${attemptId}.wav`,
  );
  const attemptPaths = new Set([wavPath]);
  try {
    // Keep `[Speaker N]` in session/display subtitles; strip only at the final boundary for duration estimation and TTS input.
    const speechText = normalizeDubbingSpeechText(cue.text);
    const language = resolvedDubbingLanguage(config, voiceId, session);
    const inputKey = dubbingInputKey(
      config,
      voiceId,
      speechText,
      language,
      speakerSettings,
      { startMs: cue.startMs, endMs: cue.endMs },
    );

    if (!speechText) {
      // Empty cue: silence placeholder, no synthesis needed.
      cue.status = 'done';
      cue.finalMs = 0;
      cue.originalMeasuredMs = 0;
      cue.borrowedMs = undefined;
      cue.requiredFactor = undefined;
      cue.appliedSpeed = 1;
      cue.wavPath = undefined;
      cue.synthesizedVoiceId = voiceId;
      cue.synthesizedInputKey = inputKey;
      cue.needsUpdate = false;
      cue.action = { type: 'none' };
      return;
    }

    const est = estimateDurationMs(speechText);
    let appliedExtra = 1;
    const synthSpeed = globalSpeed;
    const r = await adapter.synthesize(
      speechText,
      voiceId,
      synthSpeed,
      wavPath,
      signal,
      language,
    );
    // Calibration sample: normalize back to 1.0x equivalent duration (measured * combined speed).
    // Concurrency safety invariant: reading the old value and writing the new value must stay in the same synchronous
    // statement (no await in between) so accumulation is atomic on Node's single thread; splitting loses samples under parallel synthesis.
    session.calibration = updateCalibration(
      session.calibration,
      est,
      Math.round(r.durationMs * synthSpeed),
    );

    let currentWav = wavPath;
    const applyRole = async () => {
      currentWav = wavPath;
      if (speakerSettings.speed === 1 && speakerSettings.pitch === 0) return;
      const rolePath = path.join(
        session.workDir,
        `cue-${cue.index}-${attemptId}-role.wav`,
      );
      attemptPaths.add(rolePath);
      await applySpeakerSettingsWav(wavPath, rolePath, speakerSettings, signal);
      currentWav = rolePath;
    };
    await applyRole();
    let action: AlignmentSpeedAction = { type: 'none' };
    let overlong = false;
    let requiredFactor: number | undefined;
    const originalMeasuredMs = wavDurationMs(currentWav);

    // Measure at user speed; never resynthesize or borrow silence automatically.
    for (;;) {
      if (signal?.aborted) throw new TaskCancelledError();
      const measured = wavDurationMs(currentWav);
      const recheck = recheckAfterSynthesis(
        measured,
        slot.slotMs,
        appliedExtra,
        {
          canResynthesize: false,
        },
      );
      if (recheck.type === 'fit') break;
      if (recheck.type === 'overlong') {
        overlong = true;
        requiredFactor = recheck.requiredFactor;
        break;
      }
      // atempo: post-process speed adjustment on the generated wav.
      const tempoPath = path.join(
        session.workDir,
        `cue-${cue.index}-${attemptId}-atempo.wav`,
      );
      attemptPaths.add(tempoPath);
      await fitSpeechWav(currentWav, tempoPath, slot.slotMs, signal);
      currentWav = tempoPath;
      appliedExtra *= recheck.factor;
      action = { type: 'atempo', factor: recheck.factor };
      break;
    }

    const finalMs = wavDurationMs(currentWav);
    if (signal?.aborted || session.disposed) throw new TaskCancelledError();
    cue.wavPath = currentWav;
    cue.finalMs = finalMs;
    cue.originalMeasuredMs = originalMeasuredMs;
    cue.borrowedMs = undefined;
    cue.appliedSpeed = appliedExtra;
    cue.action = action;
    cue.requiredFactor = requiredFactor;
    cue.status = overlong ? 'overlong' : 'done';
    cue.error = undefined;
    cue.synthesizedVoiceId = voiceId;
    cue.synthesizedInputKey = inputKey;
    cue.needsUpdate = false;
    if (
      !retainPreviousArtifact &&
      previousWavPath &&
      previousWavPath !== currentWav
    ) {
      try {
        if (
          path.dirname(previousWavPath) === session.workDir &&
          fs.existsSync(previousWavPath)
        ) {
          fs.unlinkSync(previousWavPath);
        }
      } catch {
        // The new artifact is already authoritative; stale-file cleanup is best effort.
      }
    }
  } finally {
    for (const file of attemptPaths) {
      if (file === cue.wavPath) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        // Only paths from this attempt are eligible for cleanup.
      }
    }
  }
}

// ── Batch synthesis ─────────────────────────────────────────────────────────

export interface BatchResult {
  doneCount: number;
  overlongIndexes: number[];
  overlapIndexes: number[];
  failedIndexes: number[];
  cancelled?: boolean;
}

/**
 * Batch synthesis: processes all non-done cues (re-runs pending/failed/overlong),
 * sequentially for local engines and concurrently within the cloud concurrency gate; single-cue failures do not abort the batch, summarized at the end.
 * force = full re-run (used when voice/speed changes after all cues completed).
 */
export async function runDubbingBatch(
  session: DubbingSession,
  config: DubbingConfig,
  onProgress: (e: DubbingProgressEvent) => void,
  opts?: { force?: boolean; staleOnly?: boolean; speakerId?: number },
): Promise<BatchResult> {
  if (session.running || session.disposed)
    throw new Error('This session already has an active synthesis task or has been closed');
  assertSpeakerConflictsResolved(session);
  const missingSpeakers = missingDubbingSpeakerVoiceIds(
    session.speakers,
    session.speakerVoiceMap,
  );
  if (missingSpeakers.length) {
    throw new Error(`${missingSpeakers.length} speaker(s) still have no voice selected`);
  }
  syncDubbingVoiceStaleness(session, config);
  const adapter = buildEngineAdapter(config.engine, {
    cloneQuality: config.cloneQuality,
    localConcurrency: config.localConcurrency,
  });
  session.running = true;
  session.abort = new AbortController();
  session.lastConfig = config;
  const signal = session.abort.signal;

  const slots = computeSlots(
    session.cues.map((c) => ({ ...c, borrowedMs: undefined })),
    {
      mediaDurationMs: session.mediaDurationMs || undefined,
    },
  );
  const slotByIndex = new Map(slots.map((s) => [s.index, s]));

  const targets = session.cues.filter((cue) => {
    if (
      opts?.speakerId !== undefined &&
      primaryDubbingSpeakerId(cue) !== opts.speakerId
    ) {
      return false;
    }
    if (opts?.staleOnly) return Boolean(cue.needsUpdate);
    if (opts?.force) return true;
    return (
      cue.needsUpdate || (cue.status !== 'done' && cue.status !== 'accepted')
    );
  });
  const total = targets.length;
  let processed = 0;
  let cancelled = false;

  const emit = (cue: SessionCue, stage: DubbingStage) => {
    onProgress({
      taskId: session.id,
      stage,
      percent: total > 0 ? Math.round((processed / total) * 100) : 100,
      cueIndex: cue.index,
      cueStatus: cue.status,
    });
  };

  const runOne = async (cue: SessionCue) => {
    if (signal.aborted) return;
    const previous = { ...cue };
    cue.status = 'synthesizing';
    emit(cue, 'synthesize');
    try {
      await synthesizeAndAlignCue(
        session,
        cue,
        slotByIndex.get(cue.index)!,
        adapter,
        config,
        signal,
        true,
      );
      try {
        flushSessionMeta(toSessionMeta(session), true);
      } catch (error) {
        const generated = cue.wavPath;
        Object.assign(cue, previous);
        if (generated && generated !== previous.wavPath) {
          try {
            fs.unlinkSync(generated);
          } catch {
            /* attempt cleanup */
          }
        }
        throw error;
      }
      if (
        previous.wavPath &&
        previous.wavPath !== cue.wavPath &&
        path.dirname(previous.wavPath) === session.workDir
      ) {
        try {
          fs.unlinkSync(previous.wavPath);
        } catch {
          /* stale artifact cleanup */
        }
      }
    } catch (e) {
      if (e instanceof TaskCancelledError || signal.aborted) {
        cancelled = true;
        cue.status = 'pending';
      } else {
        cue.status = 'failed';
        cue.error = e instanceof Error ? e.message : String(e);
        logMessage(`dubbing cue ${cue.index} failed: ${cue.error}`, 'warning');
      }
    }
    processed += 1;
    emit(cue, 'synthesize');
    // Throttled per-cue persistence: at most one debounce window is lost if reopened after crash/exit
    persistDubbingSession(session);
  };

  try {
    if (adapter.concurrency <= 1) {
      for (const cue of targets) {
        if (signal.aborted) {
          cancelled = true;
          break;
        }
        await runOne(cue);
      }
    } else {
      // Cloud: fixed number of workers pull from queue (concurrency gate in adapter acts as a secondary safeguard).
      let next = 0;
      const workerCount = Math.min(adapter.concurrency, targets.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          for (;;) {
            if (signal.aborted) return;
            const i = next++;
            if (i >= targets.length) return;
            await runOne(targets[i]);
          }
        }),
      );
      if (signal.aborted) cancelled = true;
    }
  } finally {
    session.running = false;
    session.abort = null;
    flushDubbingSession(session);
    // Parallel batch finished: shrink process pool back to 1 (each member holds one model instance in memory).
    if (config.engine.kind === 'local' && adapter.concurrency > 1) {
      getSherpaTtsRuntime().shrinkTo(1);
    }
  }

  return {
    doneCount: session.cues.filter(
      (c) => !c.needsUpdate && (c.status === 'done' || c.status === 'accepted'),
    ).length,
    overlongIndexes: session.cues
      .filter((c) => c.status === 'overlong')
      .map((c) => c.index),
    overlapIndexes: session.cues.filter((c) => c.overlap).map((c) => c.index),
    failedIndexes: session.cues
      .filter((c) => c.status === 'failed')
      .map((c) => c.index),
    cancelled,
  };
}

// ── Single-cue operations ───────────────────────────────────────────────────

/** Re-synthesize a single cue (optionally with new text/voice): re-runs synthesis + re-measurement for this cue only, leaving others untouched. */
export async function resynthesizeCue(
  session: DubbingSession,
  index: number,
  overrides: {
    text?: string;
    voiceId?: string;
    expectedCue?: {
      text: string;
      wavPath?: string;
      synthesizedInputKey?: string;
      voiceId?: string;
    };
  },
  config: DubbingConfig,
): Promise<SessionCue> {
  assertSpeakerConflictsResolved(session);
  const cue = session.cues.find((c) => c.index === index);
  if (!cue) throw new Error(`Cue does not exist: ${index}`);
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  if (
    overrides.expectedCue &&
    Object.entries(overrides.expectedCue).some(
      ([key, value]) => cue[key] !== value,
    )
  )
    throw new Error('Dubbing cue changed in another window; please shorten again');
  const hadPreviousArtifact = Boolean(cue.wavPath);

  const adapter = buildEngineAdapter(config.engine, {
    cloneQuality: config.cloneQuality,
  });
  // Save the requested edit before generating audio; a failed attempt remains retryable.
  commitSpeakerChange(session, config, () => {
    if (overrides.text !== undefined) cue.text = overrides.text;
    if (overrides.voiceId !== undefined)
      cue.voiceId = overrides.voiceId || undefined;
  });
  const previous = { ...cue };

  const slots = computeSlots(
    session.cues.map((c) => ({ ...c, borrowedMs: undefined })),
    {
      mediaDurationMs: session.mediaDurationMs || undefined,
    },
  );
  const slot = slots.find((s) => s.index === index)!;

  session.abort = new AbortController();
  session.running = true;
  cue.status = 'synthesizing';
  try {
    await synthesizeAndAlignCue(
      session,
      cue,
      slot,
      adapter,
      config,
      session.abort.signal,
      true,
    );
    try {
      flushSessionMeta(toSessionMeta(session), true);
    } catch (error) {
      const generated = cue.wavPath;
      Object.assign(cue, previous);
      if (generated && generated !== previous.wavPath) {
        try {
          fs.unlinkSync(generated);
        } catch {
          /* attempt cleanup */
        }
      }
      throw error;
    }
    if (
      previous.wavPath &&
      previous.wavPath !== cue.wavPath &&
      path.dirname(previous.wavPath) === session.workDir
    ) {
      try {
        fs.unlinkSync(previous.wavPath);
      } catch {
        /* stale artifact cleanup */
      }
    }
  } catch (e) {
    if (e instanceof TaskCancelledError) {
      cue.status = 'pending';
      throw e;
    }
    cue.status = 'failed';
    cue.error = e instanceof Error ? e.message : String(e);
    if (hadPreviousArtifact) cue.needsUpdate = true;
    throw e;
  } finally {
    session.running = false;
    session.abort = null;
    flushDubbingSession(session);
  }
  return cue;
}

/** Record per-cue voice override only (for pending cues: takes effect during batch synthesis without triggering synthesis now). */
export function setCueVoiceOverride(
  session: DubbingSession,
  index: number,
  voiceId: string,
): SessionCue {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  if (typeof voiceId !== 'string') throw new Error('Invalid voice ID');
  const cue = session.cues.find((c) => c.index === index);
  if (!cue) throw new Error(`Cue does not exist: ${index}`);
  commitSpeakerChange(session, session.lastConfig, () => {
    cue.voiceId = voiceId || undefined;
    if (cue.wavPath) cue.needsUpdate = true;
  });
  return cue;
}

export function setSpeakerVoiceMapping(
  session: DubbingSession,
  speakerId: number,
  voiceId: string,
  globalVoiceId: string,
  config?: DubbingConfig,
): { affectedCount: number } {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  if (!session.speakers.some((speaker) => speaker.id === speakerId)) {
    throw new Error(`Speaker does not exist: ${speakerId}`);
  }
  if (typeof voiceId !== 'string' || !voiceId.trim())
    throw new Error('Speaker voice cannot be empty');
  commitSpeakerChange(session, config, () => {
    session.speakerVoiceMap = {
      ...session.speakerVoiceMap,
      [String(speakerId)]: voiceId,
    };
    session.speakerVoiceConflicts = { ...session.speakerVoiceConflicts };
    delete session.speakerVoiceConflicts[String(speakerId)];
    if (!config) {
      for (const cue of session.cues) {
        if (!cueInheritsSpeaker(cue, speakerId) || !cue.wavPath) continue;
        const resolved = resolvedSessionCueVoice(session, cue, globalVoiceId);
        const synthesizedVoiceId =
          cue.synthesizedVoiceId || session.lastConfig?.voice;
        cue.needsUpdate =
          Boolean(cue.needsUpdate) ||
          Boolean(synthesizedVoiceId && synthesizedVoiceId !== resolved);
      }
    }
  });
  const affectedCount = session.cues.filter(
    (cue) =>
      cueInheritsSpeaker(cue, speakerId) && cue.wavPath && cue.needsUpdate,
  ).length;
  return { affectedCount };
}

export function saveDubbingCueTexts(
  session: DubbingSession,
  value: unknown,
): void {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  const edits = parseDubbingCueEdits(value);
  const cuesByIndex = new Map(session.cues.map((cue) => [cue.index, cue]));
  const changes = edits.map((edit) => {
    const cue = cuesByIndex.get(edit.index);
    if (
      !cue ||
      cue.startMs !== edit.startMs ||
      cue.endMs !== edit.endMs ||
      (cue.text !== edit.baseText && cue.text !== edit.text)
    )
      throw new Error(
        `Dubbing cue ${edit.index + 1} changed; review the saved text before retrying`,
      );
    return { cue, edit };
  });
  // Validate the entire batch first. Identical replay is safe after a lost reply.
  commitSpeakerChange(session, session.lastConfig, () => {
    for (const { cue, edit } of changes) {
      if (cue.text === edit.text) continue;
      cue.text = edit.text;
      if (cue.wavPath) cue.needsUpdate = true;
    }
    if (changes.length) session.hasSavedTextEdits = true;
    if (!session.lastConfig)
      session.detectedLanguage =
        detectDubbingLanguage(session.cues.map((cue) => cue.text).join('\n')) ??
        session.detectedLanguage;
  });
}

export function saveDubbingConfig(
  session: DubbingSession,
  config: DubbingConfig,
): void {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  assertDubbingConfig(config);
  commitSpeakerChange(session, structuredClone(config), () => {});
}

function commitSpeakerChange(
  session: DubbingSession,
  config: DubbingConfig | undefined,
  change: () => void,
): void {
  const previous = {
    speakerVoiceMap: session.speakerVoiceMap,
    speakerVoiceConflicts: session.speakerVoiceConflicts,
    speakerSettings: session.speakerSettings,
    speakerSettingsConflicts: session.speakerSettingsConflicts,
    detectedLanguage: session.detectedLanguage,
    lastConfig: session.lastConfig,
    hasSavedTextEdits: session.hasSavedTextEdits,
  };
  const cueStates = session.cues.map((cue) => ({
    text: cue.text,
    voiceId: cue.voiceId,
    needsUpdate: cue.needsUpdate,
    synthesizedVoiceId: cue.synthesizedVoiceId,
  }));
  try {
    change();
    if (config) {
      syncDubbingVoiceStaleness(session, config);
      session.lastConfig = config;
    }
    flushSessionMeta(toSessionMeta(session), true);
  } catch (error) {
    Object.assign(session, previous);
    session.cues.forEach((cue, index) => Object.assign(cue, cueStates[index]));
    throw error;
  }
}

export function setSpeakerSettings(
  session: DubbingSession,
  speakerId: number,
  settings: DubbingSpeakerSettings,
  config: DubbingConfig,
): void {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  if (!session.speakers.some((speaker) => speaker.id === speakerId))
    throw new Error(`Unknown speaker: ${speakerId}`);
  assertDubbingSpeakerSettings(settings);
  commitSpeakerChange(session, config, () => {
    session.speakerSettings = {
      ...session.speakerSettings,
      [String(speakerId)]: { speed: settings.speed, pitch: settings.pitch },
    };
    session.speakerSettingsConflicts = { ...session.speakerSettingsConflicts };
    delete session.speakerSettingsConflicts[String(speakerId)];
  });
}

export async function setDubbingMedia(
  session: DubbingSession,
  videoPath: string | undefined,
): Promise<void> {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  session.running = true;
  const previous = {
    videoPath: session.videoPath,
    mediaDurationMs: session.mediaDurationMs,
  };
  const previousCues = session.cues.map((cue) => ({ ...cue }));
  try {
    if (videoPath && !fs.statSync(videoPath).isFile())
      throw new Error('Media path is not a file');
    const mediaDurationMs = videoPath
      ? await probeMediaDurationMs(videoPath)
      : 0;
    if (videoPath && mediaDurationMs <= 0) throw new Error('Unable to read media duration');
    if (session.disposed || sessions.get(session.id) !== session)
      throw new Error('Dubbing session is unavailable');
    session.videoPath = videoPath;
    session.mediaDurationMs = mediaDurationMs;
    const slots = computeSlots(session.cues, {
      mediaDurationMs: mediaDurationMs || undefined,
    });
    const slotByIndex = new Map(slots.map((slot) => [slot.index, slot]));
    for (const cue of session.cues) {
      if (
        !cue.wavPath ||
        !['done', 'accepted', 'overlong'].includes(cue.status)
      )
        continue;
      const duration = wavDurationMs(cue.wavPath);
      const slot = slotByIndex.get(cue.index)!;
      if (duration > slot.slotMs) {
        cue.borrowedMs = undefined;
        cue.status = 'overlong';
        cue.requiredFactor =
          slot.slotMs > 0 ? duration / slot.slotMs : Infinity;
      } else if (cue.status === 'overlong') {
        cue.status = 'done';
        cue.requiredFactor = undefined;
      }
    }
    flushSessionMeta(toSessionMeta(session), true);
  } catch (error) {
    Object.assign(session, previous);
    session.cues.forEach((cue, index) =>
      Object.assign(cue, previousCues[index]),
    );
    throw error;
  } finally {
    session.running = false;
  }
}

function assertSpeakerConflictsResolved(session: DubbingSession): void {
  const unresolved = session.speakers.some(
    (speaker) =>
      (session.speakerVoiceConflicts[String(speaker.id)]?.length || 0) > 1 ||
      (session.speakerSettingsConflicts?.[String(speaker.id)]?.length || 0) > 1,
  );
  if (unresolved) throw new Error('Please confirm voice and speed/pitch settings for merged speakers first');
}

/** Keep the complete WAV, extending only this cue into verified following silence. */
export function borrowFollowingSilence(
  session: DubbingSession,
  index: number,
  config: DubbingConfig,
): SessionCue {
  if (session.running || session.disposed)
    throw new Error('Dubbing session is busy or unavailable');
  assertSpeakerConflictsResolved(session);
  syncDubbingVoiceStaleness(session, config);
  const cue = session.cues.find((c) => c.index === index);
  if (!cue) throw new Error(`Cue does not exist: ${index}`);
  if (cue.needsUpdate) throw new Error('Please regenerate cues whose inputs changed first');
  if (cue.status !== 'overlong' || !cue.wavPath) {
    throw new Error('This cue is not a pending overlong cue');
  }
  const slots = computeSlots(session.cues, {
    mediaDurationMs: session.mediaDurationMs || undefined,
  });
  const slot = slots.find((s) => s.index === index)!;
  const measured = wavDurationMs(cue.wavPath);
  const needed = measured - slot.slotMs;
  if (needed <= 0 || needed > slot.availableGapMs)
    throw new Error(
      'Insufficient following silence to extend without overlapping other subtitles or exceeding media end',
    );
  const previous = { ...cue };
  try {
    cue.borrowedMs = needed;
    cue.finalMs = measured;
    cue.status = 'accepted';
    cue.error = undefined;
    flushSessionMeta(toSessionMeta(session), true);
  } catch (error) {
    Object.assign(cue, previous);
    throw error;
  }
  return cue;
}

// ── Export ──────────────────────────────────────────────────────────────────

export interface ExportResult {
  /** Primary artifact (audio or video). */
  outputPath: string;
  /** Optional shifted subtitles. */
  shiftedSubtitlePath?: string;
  /** Cues skipped because they have no synthesized artifact (failed/unsynthesized). */
  skippedIndexes: number[];
  plan: AlignmentPlan;
}

/** Summarize the final timeline plan for the current session (for export and UI overview). */
export function buildSessionPlan(
  session: DubbingSession,
  overflow: 'truncate' | 'shift',
  overlapMode: 'shift' | 'mix' = 'shift',
): AlignmentPlan {
  const slots = computeSlots(session.cues, {
    mediaDurationMs: session.mediaDurationMs || undefined,
  });
  const finals: FinalCue[] = session.cues
    .filter((c) => c.wavPath && c.finalMs !== undefined)
    .map((c) => ({
      index: c.index,
      startMs: c.startMs,
      durationMs: c.finalMs!,
      action: c.action,
      overlong: c.status === 'overlong',
    }));
  return buildAlignmentPlan(finals, slots, { overflow, overlapMode });
}

/** Output of buildDubTrack: complete dubbing track + optional shifted subtitles + plan. */
export interface DubTrackResult {
  /** Complete dubbing track wav (inside session directory, anchored to media timeline) */
  trackPath: string;
  shiftedSubtitlePath?: string;
  /** Cues skipped because they have no synthesized artifact (failed/unsynthesized) */
  skippedIndexes: number[];
  plan: AlignmentPlan;
}

/**
 * Build the complete dubbing track from synthesized cues (planning -> slot assembly -> multi-lane mixing), optionally emitting shifted subtitles.
 * Does not mux video (handled separately by export/compose stages). Shared by workbench export and pipeline dubbing stage.
 */
export async function buildDubTrack(
  session: DubbingSession,
  opts: DubTrackOptions,
): Promise<DubTrackResult> {
  if (
    session.disposed ||
    (session.running && (!opts.signal || session.abort?.signal !== opts.signal))
  )
    throw new Error('Dubbing session is currently in use or closed; please try again later');
  const ownsLock = !session.running;
  const controller = ownsLock ? new AbortController() : session.abort!;
  const onAbort = () => controller.abort();
  if (ownsLock) {
    session.running = true;
    session.abort = controller;
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) controller.abort();
  }
  let directory: string | undefined;
  try {
    controller.signal.throwIfAborted();
    directory = fs.mkdtempSync(path.join(session.workDir, 'dub-track-'));
    return await buildDubTrackUnlocked(
      session,
      { ...opts, signal: controller.signal },
      directory,
    );
  } catch (error) {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    if (ownsLock) {
      opts.signal?.removeEventListener('abort', onAbort);
      session.running = false;
      session.abort = null;
    }
  }
}

interface DubTrackOptions {
  /** Current task/workbench synthesis settings, used to reject stale artifacts. */
  config: DubbingConfig;
  overflow?: DubbingOverflowMode;
  overlapMode?: DubbingOverlapMode;
  /** Headless pipeline mode: allow overlong cues to be handled by overflow ('shift' | 'truncate') in buildSessionPlan. */
  allowOverlong?: boolean;
  signal?: AbortSignal;
  /**
   * Shifted subtitle output: always = write whenever requested (workbench export semantics);
   * ifShifted = write only when planning actually shifted the timeline (pipeline semantics).
   * displayTextByIndex = display text override (cue index -> text): the pipeline replaces
   * translation-only dubbing text with delivery subtitle text (e.g., bilingual), and the workbench
   * does the same for bilingual subtitles (see bilingualScript.composeDisplayText), while keeping the
   * planned timeline; defaults to the session cue text.
   */
  shiftedSubtitle?: {
    path?: string;
    mode: 'always' | 'ifShifted';
    displayTextByIndex?: Map<number, string>;
    preserveOriginalWindows?: boolean;
  };
}

async function buildDubTrackUnlocked(
  session: DubbingSession,
  opts: DubTrackOptions,
  directory: string,
): Promise<DubTrackResult> {
  assertSpeakerConflictsResolved(session);
  const staleCount = syncDubbingVoiceStaleness(session, opts.config);
  if (staleCount > 0) {
    flushDubbingSession(session);
    throw new Error(
      `${staleCount} dubbing cue(s) have changed language, text, or synthesis settings; please regenerate them first`,
    );
  }
  const slots = computeSlots(session.cues, {
    mediaDurationMs: session.mediaDurationMs || undefined,
  });
  const slotByIndex = new Map(slots.map((slot) => [slot.index, slot]));
  const unresolved = session.cues.filter((cue) => {
    if (!normalizeDubbingSpeechText(cue.text)) return false;
    if (!cue.wavPath) return true;
    if (opts.allowOverlong) {
      return !['done', 'accepted', 'overlong'].includes(cue.status);
    }
    return (
      !['done', 'accepted'].includes(cue.status) ||
      wavDurationMs(cue.wavPath) > (slotByIndex.get(cue.index)?.slotMs ?? 0)
    );
  });
  if (unresolved.length)
    throw new Error(
      `${unresolved.length} dubbing cue(s) are ungenerated, failed, or overlong; please resolve them before exporting`,
    );
  const withWav = session.cues.filter((c) => c.wavPath && c.finalMs);
  if (withWav.length === 0) {
    throw new Error('No exportable dubbing cues; please start dubbing first');
  }
  const overflow = opts.overflow ?? 'truncate';
  // Borrowing must not move any later cue, including pre-existing overlapping dialogue.
  const overlapMode = session.cues.some((cue) => cue.borrowedMs)
    ? 'mix'
    : (opts.overlapMode ?? 'mix');
  const signal = opts.signal;
  const plan = buildSessionPlan(session, overflow, overlapMode);
  const wavByIndex = new Map(session.cues.map((c) => [c.index, c.wavPath]));

  const trackPath = path.join(directory, 'dub-track.wav');
  const totalDurationMs =
    session.mediaDurationMs ||
    Math.max(...plan.items.map((i) => i.targetStartMs + i.durationMs), 0);

  // Group by lane (shift mode always uses lane 0; mix mode splits overlapping cues across lanes anchored to the original timeline).
  const laneSegments = new Map<
    number,
    Array<{ wavPath: string; targetStartMs: number; maxDurationMs: number }>
  >();
  for (const item of plan.items) {
    const wav = wavByIndex.get(item.index);
    if (!wav) continue;
    const arr = laneSegments.get(item.lane) ?? [];
    arr.push({
      wavPath: wav,
      targetStartMs: item.targetStartMs,
      maxDurationMs: item.durationMs,
    });
    laneSegments.set(item.lane, arr);
  }
  const lanes: number[] = [];
  laneSegments.forEach((_, lane) => lanes.push(lane));
  lanes.sort((a, b) => a - b);
  if (lanes.length <= 1) {
    // Single lane: same path as shift mode, zero extra overhead.
    await assembleTrack(laneSegments.get(lanes[0] ?? 0) ?? [], trackPath, {
      totalDurationMs,
      signal,
    });
  } else {
    // Multi-lane: assemble each lane (padded to uniform total duration) -> amix into a single dubbing track (with limiting to prevent clipping).
    const laneTracks: string[] = [];
    for (const lane of lanes) {
      const lanePath = path.join(directory, `dub-lane-${lane}.wav`);
      await assembleTrack(laneSegments.get(lane)!, lanePath, {
        totalDurationMs,
        signal,
      });
      laneTracks.push(lanePath);
    }
    await amixWavs(laneTracks, trackPath, signal);
    for (const lanePath of laneTracks) fs.unlinkSync(lanePath);
  }
  signal?.throwIfAborted();

  // Shifted subtitles: serialize using the planned timeline; in ifShifted mode, emit only if the timeline actually changed
  let shiftedSubtitlePath: string | undefined;
  if (opts.shiftedSubtitle) {
    let timeline = shiftedTimeline(plan);
    if (opts.shiftedSubtitle.preserveOriginalWindows) {
      const planned = new Map(timeline.map((item) => [item.index, item]));
      timeline = session.cues.map((cue) => {
        const item = planned.get(cue.index);
        const startMs = item?.startMs ?? cue.startMs;
        return {
          index: cue.index,
          startMs,
          endMs: Math.max(
            cue.endMs + startMs - cue.startMs,
            item?.endMs ?? cue.endMs,
          ),
        };
      });
    }
    const originalByIndex = new Map(
      session.cues.map((c) => [c.index, c] as const),
    );
    const timelineChanged = timeline.some((t) => {
      const original = originalByIndex.get(t.index);
      return (
        !original ||
        t.startMs !== original.startMs ||
        t.endMs !== original.endMs
      );
    });
    if (opts.shiftedSubtitle.mode === 'always' || timelineChanged) {
      const textByIndex = new Map(session.cues.map((c) => [c.index, c.text]));
      const displayByIndex = opts.shiftedSubtitle.displayTextByIndex;
      const cues: SubtitleCue[] = timeline
        .filter((t) => t.endMs > t.startMs)
        .map((t) => ({
          startMs: t.startMs,
          endMs: t.endMs,
          text: displayByIndex?.get(t.index) ?? textByIndex.get(t.index) ?? '',
        }));
      shiftedSubtitlePath =
        opts.shiftedSubtitle.path ?? path.join(directory, 'dubbed-shifted.srt');
      fs.mkdirSync(path.dirname(shiftedSubtitlePath), { recursive: true });
      fs.writeFileSync(shiftedSubtitlePath, serializeSubtitleCues(cues, 'srt'));
    }
  }

  const planned = new Set(plan.items.map((i) => i.index));
  return {
    trackPath,
    shiftedSubtitlePath,
    skippedIndexes: session.cues
      .filter((c) => !planned.has(c.index) || !c.wavPath)
      .map((c) => c.index),
    plan,
  };
}

/** Export: build dubbing track -> background audio / output format -> optional shifted subtitles. */
export async function exportDubbing(
  session: DubbingSession,
  config: DubbingConfig,
  onProgress: (e: DubbingProgressEvent) => void,
  onPublication?: (
    state: ComposePublicationState & { skippedIndexes: number[] },
  ) => void,
): Promise<ExportResult> {
  if (session.running || session.disposed)
    throw new Error('Synthesis is in progress or session is closed; please wait or cancel first');
  const withWav = session.cues.filter((c) => c.wavPath && c.finalMs);
  if (withWav.length === 0) {
    throw new Error('No exportable dubbing cues; please start dubbing first');
  }
  if (!session.videoPath && config.output !== 'audioOnly') {
    throw new Error('No video file provided; only audio-only export is supported');
  }

  session.running = true;
  session.abort = new AbortController();
  session.lastConfig = config;
  const signal = session.abort.signal;
  const emit = (stage: DubbingStage, percent: number) =>
    onProgress({ taskId: session.id, stage, percent });

  let output: ReturnType<typeof createComposeOutput> | undefined;
  let track: DubTrackResult | undefined;
  try {
    emit('concat', 10);
    output = createComposeOutput(
      resolveOutputPath(session, config),
      [
        session.subtitlePath,
        ...(session.videoPath ? [session.videoPath] : []),
        ...withWav.map((cue) => cue.wavPath!),
      ],
      onPublication
        ? (state) =>
            onPublication({
              ...state,
              skippedIndexes: track?.skippedIndexes || [],
            })
        : undefined,
    );
    track = await buildDubTrack(session, {
      config,
      overflow: config.overflow,
      overlapMode: config.overlapMode,
      signal,
      shiftedSubtitle: config.exportShiftedSubtitle
        ? {
            path: path.join(output.directory, 'aligned.srt'),
            mode: 'always',
            // Bilingual delivery subtitles: dubbing speaks only the translation, while aligned subtitles still retain source lines (#537)
            displayTextByIndex: new Map(
              session.cues
                .filter((cue) => cue.display)
                .map((cue) => [cue.index, composeDisplayText(cue)] as const),
            ),
          }
        : undefined,
    });
    const trackPath = track.trackPath;

    emit('mux', 60);
    if (config.output === 'audioOnly') {
      if ((config.audioFormat ?? 'wav') === 'mp3') {
        await encodeMp3(trackPath, output.staged, signal);
      } else {
        await fs.promises.copyFile(trackPath, output.staged);
      }
    } else {
      // Video output modes (replace/mix/addTrack) run through the unified compose queue (single global encoding slot, queueable);
      // cancelling the session also cancels the corresponding compose job.
      const audioMode =
        config.output === 'replaceTrack'
          ? ('replace' as const)
          : config.output === 'mixTrack'
            ? ('mix' as const)
            : ('addTrack' as const);
      const { jobId, done } = enqueueCompose(
        {
          videoPath: session.videoPath!,
          outputPath: output.staged,
          subtitle: { mode: 'none' },
          audio: { mode: audioMode, trackPath },
        },
        'dubbingExport',
      );
      const onAbort = () => cancelComposeJob(jobId);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const composeResult = await done;
        if (composeResult.cancelled || signal.aborted) {
          throw new TaskCancelledError();
        }
        if (!composeResult.success || !composeResult.outputPath) {
          throw new Error(composeResult.error || 'Failed to mux synthesized audio track');
        }
        if (composeResult.outputPath !== output.staged)
          await fs.promises.copyFile(composeResult.outputPath, output.staged);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    }

    const outputPath = await output.publish(
      signal,
      track.shiftedSubtitlePath
        ? [{ stagedPath: track.shiftedSubtitlePath, suffix: '.dubbed.srt' }]
        : [],
    );
    const shiftedSubtitlePath = track.shiftedSubtitlePath
      ? path.join(
          path.dirname(outputPath),
          path.parse(outputPath).name + '.dubbed.srt',
        )
      : undefined;
    emit('done', 100);
    return {
      outputPath,
      shiftedSubtitlePath,
      skippedIndexes: track.skippedIndexes,
      plan: track.plan,
    };
  } finally {
    try {
      output?.cleanup();
      if (track)
        fs.rmSync(path.dirname(track.trackPath), {
          recursive: true,
          force: true,
        });
    } finally {
      session.running = false;
      session.abort = null;
      flushDubbingSession(session);
    }
  }
}

/** Output path: `<name>-dubbed.<ext>` alongside the video; alongside the subtitle for audio-only export. */
function resolveOutputPath(
  session: DubbingSession,
  config: DubbingConfig,
): string {
  const baseSource =
    config.output === 'audioOnly' || !session.videoPath
      ? session.subtitlePath
      : session.videoPath;
  const dir = path.dirname(baseSource);
  const stem = path.basename(baseSource, path.extname(baseSource));
  const ext =
    config.output === 'audioOnly'
      ? (config.audioFormat ?? 'wav') === 'mp3'
        ? '.mp3'
        : '.wav'
      : config.output === 'addTrack'
        ? '.mkv'
        : // Keep source container; WebM/Ogg cannot mux dubbed AAC, so fall back to MP4 (#521)
          writableComposeExtension(path.extname(session.videoPath!) || '.mp4');
  return path.join(dir, `${stem}-dubbed${ext}`);
}

/** Preview synthesis: temporary wav (outside session), returns path for media:// playback. */
export async function previewVoice(
  engine: DubbingEngineSelection,
  voiceId: string,
  text: string | undefined,
  opts?: {
    cloneQuality?: 'standard' | 'high';
    language?: string;
    subtitleLanguage?: string;
    detectedLanguage?: string;
    speakerSettings?: DubbingSpeakerSettings;
    signal?: AbortSignal;
    maxDurationMs?: number;
    onPcm?: (pcm: Uint8Array, sampleRate: number) => void;
  },
): Promise<{ wavPath: string; durationMs: number }> {
  const adapter = buildEngineAdapter(engine, opts);
  if (opts?.speakerSettings) assertDubbingSpeakerSettings(opts.speakerSettings);
  const language = resolvedDubbingLanguage(
    { engine, language: opts?.language },
    voiceId,
    {
      subtitleLanguage: opts?.subtitleLanguage,
      detectedLanguage:
        opts?.detectedLanguage ??
        (text ? detectDubbingLanguage(text) : undefined),
    },
  );
  const sample =
    text?.trim() ||
    (ttsBaseLanguage(language) === 'zh'
      ? '\u4f60\u597d\uff0c\u9879\u76ee\u5df2\u7ecf\u5b8c\u6210\u4e8690%\u3002'
      : 'Hello, the project is 90% complete.');
  const outWavPath = path.join(
    ensureTempDir(),
    'dubbing',
    `preview-${randomUUID()}.wav`,
  );
  fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
  const paths = [outWavPath];
  let resultPath: string | undefined;
  let streamed = false;
  try {
    await adapter.synthesize(
      normalizeDubbingSpeechText(sample),
      voiceId,
      1,
      outWavPath,
      opts?.signal,
      language,
      opts?.onPcm
        ? {
            settings: opts.speakerSettings,
            onPcm: (pcm, rate) => {
              streamed = true;
              opts.onPcm!(pcm, rate);
            },
          }
        : undefined,
    );
    let currentPath = outWavPath;
    if (
      !streamed &&
      opts?.speakerSettings &&
      (opts.speakerSettings.speed !== 1 || opts.speakerSettings.pitch !== 0)
    ) {
      const adjusted = outWavPath.replace(/\.wav$/, '-role.wav');
      paths.push(adjusted);
      await applySpeakerSettingsWav(
        outWavPath,
        adjusted,
        opts.speakerSettings,
        opts.signal,
      );
      currentPath = adjusted;
    }
    if (!streamed && opts?.maxDurationMs) {
      const clipped = outWavPath.replace(/\.wav$/, '-clip.wav');
      paths.push(clipped);
      await trimPreviewWav(
        currentPath,
        clipped,
        Math.min(3000, Math.max(100, opts.maxDurationMs)),
        opts.signal,
      );
      currentPath = clipped;
    }
    if (opts?.signal?.aborted) throw new TaskCancelledError();
    const durationMs = wavDurationMs(currentPath);
    resultPath = currentPath;
    return { wavPath: currentPath, durationMs };
  } finally {
    for (const file of paths) {
      if (file === resultPath) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        /* only this preview's files */
      }
    }
  }
}

/** Cancel the session's active batch synthesis or export. */
export function cancelDubbing(session: DubbingSession): boolean {
  if (!session.abort) return false;
  session.abort.abort();
  return true;
}
