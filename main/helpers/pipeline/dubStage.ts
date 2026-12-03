/**
 * Pipeline dubbing stage runner: after the subtitle generation segment finishes, batch-dubs
 * the file's final subtitles into a complete dubbed audio track.
 *
 * - Text source: pure translation preferred (dubTextSource), saved as an immutable snapshot by content hash
 *   (on retry, session recovery runs only failed/incomplete cues; translation change -> hash mismatch -> auto-recreate session).
 * - Execution: headless dubbing session (sessionId attached to file so workbench can reopen and inspect) ->
 *   runDubbingBatch (cue progress -> dubbing stage progress) -> buildDubTrack produces dubbed track and
 *   shifted subtitle (when time-shifting occurs), saving paths on file fields for the compose stage.
 * - Mutual exclusion: global dubStage lock (neither local TTS worker pool nor cloud quotas suit multi-file concurrency);
 *   transcription/translation of queued files still runs in parallel.
 * - Overflow/failed cues block finalization; retry after explicit resolution in the workbench, keeping completed cues reusable.
 */

import fs from 'fs';
import path from 'path';
import { logMessage } from '../storeManager';
import { ensureTempDir } from '../fileUtils';
import {
  TaskCancelledError,
  getTaskSignal,
  getTaskContext,
  throwIfTaskCancelled,
} from '../taskContext';
import { GroupMutex } from '../engines/transcribeGate';
import { createComposeOutput } from '../compose/composeOutput';
import {
  createDubbingSession,
  deleteDubbingSessionData,
  restoreDubbingSession,
  cancelDubbing,
  runDubbingBatch,
  buildDubTrack,
  flushDubbingSession,
  type DubbingSession,
} from '../dubbing/dubbingProcessor';
import { hashSubtitleContent } from '../dubbing/sessionStore';
import { dubbingSessionOwnership } from '../dubbing/sessionOwnership';
import { readConfigDraft, readCueDraft } from '../dubbing/configDraftStore';
import {
  serializeSubtitleCues,
  parseSubtitleCues,
  detectSubtitleFormatFromContent,
} from '../subtitleFormats';
import { readProofreadDataFile } from '../proofreadData';
import {
  pickDubTextSource,
  cuesFromSidecarTargets,
  pipelineDubLanguage,
} from './dubTextSource';
import type { IFiles, IFormData, PipelineDubConfig } from '../../../types';
import {
  withDubbingGlobalSpeakerFallback,
  type DubbingConfig,
} from '../../../types/dubbing';

/** Global mutex for dubbing stage (serialized across tasks/files; line-level concurrency is governed by engine config) */
const dubStageMutex = new GroupMutex();

const STAGE_KEY = 'dubbing';

function reserveSession(sessionId: string): () => void {
  const release = dubbingSessionOwnership.acquirePipeline(sessionId);
  try {
    if (readConfigDraft(sessionId) !== null || readCueDraft(sessionId) !== null)
      throw new Error(
        'Dubbing project has unconfirmed edits; restore or discard them in the dubbing workbench before retrying',
      );
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function emitStatus(event: any, file: IFiles, status: string) {
  if (status === 'loading' || status === 'done') file.dubbingError = '';
  event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: status });
}

function emitError(event: any, file: IFiles, message: string) {
  event.sender.send('taskStatusChange', file, STAGE_KEY, 'error');
  event.sender.send('taskErrorChange', file, STAGE_KEY, message);
}

/**
 * Keep an immutable text snapshot by content. Create a new session when upstream changes without deleting old revisions or WAVs.
 */
async function materializeDubSubtitle(
  file: IFiles,
  formData: IFormData & { translateProvider?: string },
): Promise<string> {
  const source = pickDubTextSource(file, formData, (p) => fs.existsSync(p));
  const outDir = path.join(
    getTaskContext()?.fileRunDirectory || ensureTempDir(),
    'pipeline-dub',
  );
  fs.mkdirSync(outDir, { recursive: true });
  let content: string;
  if (source.type === 'ready') {
    const raw = fs.readFileSync(source.path, 'utf-8');
    content = serializeSubtitleCues(
      parseSubtitleCues(raw, detectSubtitleFormatFromContent(source.path, raw)),
      'srt',
    );
  } else if (source.type === 'sidecar') {
    const data = await readProofreadDataFile(source.sidecarPath);
    const cues =
      source.content === 'source'
        ? data.cues.map((cue) => ({
            startMs: cue.startMs,
            endMs: cue.endMs,
            text: cue.source.trim(),
          }))
        : cuesFromSidecarTargets(data?.cues ?? []);
    if (!cues.length || cues.every((c) => !c.text)) {
      throw new Error(
        'Dubbing text source is empty: no usable translation in proofread data',
      );
    }
    content = serializeSubtitleCues(cues, 'srt');
    logMessage(`dub stage: rebuilt pure translation from sidecar`, 'info');
  } else {
    throw new Error(
      source.reason === 'bilingual-unresolvable'
        ? 'Unable to obtain pure translated text (only bilingual deliverable exists and proofread data is missing); please rerun translation and try again'
        : 'No subtitle file available for dubbing',
    );
  }
  const outPath = path.join(
    outDir,
    `${file.uuid}-${hashSubtitleContent(content)}.srt`,
  );
  try {
    fs.writeFileSync(outPath, content, { encoding: 'utf-8', flag: 'wx' });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
      fs.readFileSync(outPath, 'utf-8') !== content
    )
      throw error;
  }
  return outPath;
}

/**
 * Deliverable subtitles preserve original display durations and bilingual source text, replacing only
 * explicitly matched old dubbed text. Ambiguous line structure/timings reject composition to avoid
 * silently writing stale translations or mismatched lines into the final output.
 */
function resolveDubSubtitle(file: IFiles, session: DubbingSession) {
  const original = parseSubtitleCues(
    fs.readFileSync(session.subtitlePath, 'utf-8'),
    'srt',
  );
  const candidates = [
    file.tempFinalSubtitleFile,
    file.translatedSrtFile,
    file.tempSrtFile,
    file.srtFile,
  ];
  const mode = session.cues.some(
    (cue, index) => cue.text !== original[index]?.text,
  )
    ? ('always' as const)
    : ('ifShifted' as const);
  for (const candidate of candidates) {
    if (!candidate || /\.txt$/i.test(candidate) || !fs.existsSync(candidate)) {
      continue;
    }
    const content = fs.readFileSync(candidate, 'utf-8');
    const cues = parseSubtitleCues(
      content,
      detectSubtitleFormatFromContent(candidate, content),
    );
    if (
      cues.length !== session.cues.length ||
      original.length !== session.cues.length
    )
      throw new Error(
        'Deliverable subtitle and dubbing cue counts do not match; please re-proofread subtitles before exporting',
      );
    const displayTextByIndex = new Map(
      cues.map((cue, index) => {
        const base = original[index];
        const current = session.cues[index];
        if (cue.startMs !== base.startMs || cue.endMs !== base.endMs)
          throw new Error(
            'Deliverable subtitle and dubbing timelines do not match; please re-proofread subtitles before exporting',
          );
        if (current.text === base.text) return [current.index, cue.text];
        // Replace a unique block of translation lines, retaining source lines.
        const lines = cue.text.split('\n').map((line) => line.trim());
        const oldLines = base.text.split('\n').map((line) => line.trim());
        const matches = lines.flatMap((_, offset) =>
          oldLines.every((line, i) => lines[offset + i] === line)
            ? [offset]
            : [],
        );
        if (matches.length !== 1)
          throw new Error(
            `Unable to safely update bilingual subtitle at line ${index + 1}; unify text on the proofread page and retry`,
          );
        lines.splice(matches[0], oldLines.length, current.text);
        return [current.index, lines.join('\n')];
      }),
    );
    return { mode, preserveOriginalWindows: true, displayTextByIndex };
  }
  return { mode, preserveOriginalWindows: true };
}

/**
 * Tasks without a compose stage: the dubbed track is the final deliverable, exported beside the input file
 * as `<name>-dubbed.wav` (wav files inside the session dir are invisible to users). Existing deliverables are preserved on each publish.
 */
async function exportDubbedAudioDeliverable(
  file: IFiles,
  trackPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const dir = path.dirname(file.filePath);
  const stem = path.basename(file.filePath, path.extname(file.filePath));
  const output = createComposeOutput(path.join(dir, `${stem}-dubbed.wav`), [
    file.filePath,
    trackPath,
  ]);
  try {
    await fs.promises.copyFile(trackPath, output.staged);
    await getTaskContext()?.verifyInput?.();
    const target = await output.publish(signal ?? new AbortController().signal);
    file.dubbedAudioPath = target;
    logMessage(`dubbed audio deliverable: ${target}`, 'info');
  } finally {
    output.cleanup();
  }
}

/** Get or restore the dubbing session for this file (restore completed cues if hash matches; recreate if mismatched/missing) */
async function ensureDubSession(
  file: IFiles,
  subtitlePath: string,
  isMediaInput: boolean,
  subtitleLanguage?: string,
): Promise<DubbingSession> {
  if (file.dubbingSessionId) {
    const restored = restoreDubbingSession(file.dubbingSessionId);
    if (restored.kind === 'ok' && restored.session.running)
      throw new Error(
        'Dubbing session is currently in use; please wait for workbench operations to finish and retry',
      );
    if (
      restored.kind === 'ok' &&
      restored.session.subtitleHash ===
        hashSubtitleContent(fs.readFileSync(subtitlePath, 'utf-8'))
    ) {
      restored.session.subtitleLanguage =
        subtitleLanguage ?? restored.session.subtitleLanguage;
      logMessage(
        `dub stage: session restored (${restored.session.cues.filter((c) => c.wavPath).length} cues reusable)`,
        'info',
      );
      return restored.session;
    }
    // Keep the previous revision and audio even if replacement creation fails.
  }
  return createDubbingSession(
    subtitlePath,
    isMediaInput ? file.filePath : undefined,
    file.proofreadDataFile,
    subtitleLanguage,
  );
}

function toDubbingConfig(dub: PipelineDubConfig): DubbingConfig {
  return {
    engine: dub.engine,
    language: dub.language,
    voice: dub.voice,
    globalSpeed: dub.globalSpeed || 1,
    cloneQuality: dub.cloneQuality ?? 'standard',
    localConcurrency: dub.localConcurrency ?? 1,
    background: 'mute',
    output: 'audioOnly',
    overflow: dub.overflow ?? 'shift',
    overlapMode: dub.overlapMode ?? 'shift',
    exportShiftedSubtitle: false,
  };
}

function resolvePipelineConfig(
  session: DubbingSession,
  dub: PipelineDubConfig,
): DubbingConfig {
  const task = toDubbingConfig(dub);
  const config = { ...task, ...session.lastConfig };
  if (session.pipelineConfigSnapshot) {
    for (const key of Object.keys(task) as Array<keyof DubbingConfig>) {
      if (
        JSON.stringify(task[key]) !==
        JSON.stringify(session.pipelineConfigSnapshot[key])
      )
        Object.assign(config, { [key]: task[key] });
    }
  }
  session.pipelineConfigSnapshot = task;
  session.lastConfig = config;
  flushDubbingSession(session);
  return config;
}

/**
 * The automatic pipeline has no role picker. Its configured global voice is an
 * explicit fallback for previously unmapped roles; real merge conflicts remain
 * unresolved so the normal batch guard still stops and asks for a decision.
 */
function applyHeadlessSpeakerVoiceFallback(session: DubbingSession): void {
  const conflictedSpeakerIds = new Set(
    Object.entries(session.speakerVoiceConflicts)
      .filter(([, voices]) => voices.length > 1)
      .map(([id]) => Number(id)),
  );
  session.speakerVoiceMap = withDubbingGlobalSpeakerFallback(
    session.speakers,
    session.speakerVoiceMap,
    conflictedSpeakerIds,
  );
}

/**
 * Resume path when the dubbing stage has already completed: skips batch synthesis,
 * but **always** rebuilds the dubbed track and shifted subtitle from the session's current cue state—
 * line-level edits made at the dubbing review checkpoint (regenerate/change voice/borrow gap)
 * flow into the final video this way. Falls back to the full dubbing stage if the session cannot be restored.
 */
export async function rebuildDubTrackForFile(
  event: any,
  file: IFiles,
  formData: IFormData & { translateProvider?: string },
): Promise<void> {
  let release = () => {};
  try {
    release = file.dubbingSessionId
      ? reserveSession(file.dubbingSessionId)
      : () => {};
    await rebuildReservedDubTrack(event, file, formData, release);
  } catch (error) {
    if (!(error instanceof TaskCancelledError) && !getTaskSignal()?.aborted)
      emitError(
        event,
        file,
        error instanceof Error ? error.message : String(error),
      );
    throw error;
  } finally {
    release();
  }
}

async function rebuildReservedDubTrack(
  event: any,
  file: IFiles,
  formData: IFormData & { translateProvider?: string },
  release: () => void,
): Promise<void> {
  const dub = formData.dub!;
  const subtitlePath = await materializeDubSubtitle(file, formData);
  const restored = file.dubbingSessionId
    ? restoreDubbingSession(file.dubbingSessionId)
    : ({ kind: 'missing' } as const);
  if (
    restored.kind !== 'ok' ||
    restored.session.subtitleHash !==
      hashSubtitleContent(fs.readFileSync(subtitlePath, 'utf-8'))
  ) {
    logMessage(
      `dub track rebuild: session unavailable (${restored.kind}), rerun dub stage`,
      'warning',
    );
    release();
    await runDubStage(event, file, formData);
    return;
  }
  const session = restored.session;
  if (session.running)
    throw new Error('Dubbing session is currently in use; please retry later');
  session.subtitleLanguage =
    pipelineDubLanguage(formData) ?? session.subtitleLanguage;
  const signal = getTaskSignal();
  emitStatus(event, file, 'loading');
  try {
    throwIfTaskCancelled();
    const config = resolvePipelineConfig(session, dub);
    const track = await buildDubTrack(session, {
      // Review workbench settings are authoritative after a completed stage.
      config,
      overflow: config.overflow,
      overlapMode: config.overlapMode,
      allowOverlong:
        config.overflow === 'shift' || config.overflow === 'truncate',
      signal,
      shiftedSubtitle: resolveDubSubtitle(file, session),
    });
    flushDubbingSession(session);
    file.dubbedTrackPath = track.trackPath;
    file.shiftedSubtitlePath = track.shiftedSubtitlePath;
    if (!formData.compose) {
      await exportDubbedAudioDeliverable(file, track.trackPath, signal);
    }
    event.sender.send('taskProgressChange', file, STAGE_KEY, 100);
    emitStatus(event, file, 'done');
    logMessage(`dub track rebuilt for ${file.fileName}`, 'info');
  } catch (error) {
    if (error instanceof TaskCancelledError || signal?.aborted) {
      event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: '' });
      throw new TaskCancelledError();
    }
    const message = error instanceof Error ? error.message : String(error);
    logMessage(`dub track rebuild error: ${message}`, 'error');
    emitError(event, file, message);
    throw error;
  }
}

/**
 * Execute the dubbing stage. Populates file.dubbedTrackPath / shiftedSubtitlePath /
 * dubbingSessionId on success; sets stage error and throws on failure (interrupting subsequent stages for this file).
 */
export async function runDubStage(
  event: any,
  file: IFiles,
  formData: IFormData & { translateProvider?: string },
): Promise<void> {
  const dub = formData.dub!;
  const isMediaInput = ![
    '.srt',
    '.vtt',
    '.ass',
    '.ssa',
    '.lrc',
    '.txt',
  ].includes(file.fileExtension);

  emitStatus(event, file, 'loading');
  event.sender.send('taskProgressChange', file, STAGE_KEY, 0);

  const signal = getTaskSignal();
  let release: (() => void) | null = null;
  let session: DubbingSession | null = null;
  let batchAbort: AbortController | null = null;
  const reservations: Array<() => void> = [];
  const onAbort = () => {
    // Never cancel a later workbench operation after this batch has finished.
    if (session && batchAbort && session.abort === batchAbort)
      cancelDubbing(session);
  };

  try {
    throwIfTaskCancelled();
    const subtitlePath = await materializeDubSubtitle(file, formData);

    // Global mutex: keep stage at loading + 0% while waiting (queue reason logged)
    logMessage(`dub stage: waiting for slot (${file.fileName})`, 'info');
    release = await dubStageMutex.acquire(signal);
    throwIfTaskCancelled();

    if (file.dubbingSessionId)
      reservations.push(reserveSession(file.dubbingSessionId));
    session = await ensureDubSession(
      file,
      subtitlePath,
      isMediaInput,
      pipelineDubLanguage(formData),
    );
    if (session.id !== file.dubbingSessionId)
      reservations.push(reserveSession(session.id));
    const previousSessionId = file.dubbingSessionId;
    file.dubbingSessionId = session.id;
    try {
      event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: 'loading' });
      session.pendingTaskLink = false;
    } catch (error) {
      file.dubbingSessionId = previousSessionId;
      if (session.id !== previousSessionId)
        deleteDubbingSessionData(session.id);
      throw error;
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    const config = resolvePipelineConfig(session, dub);
    applyHeadlessSpeakerVoiceFallback(session);
    const batch = runDubbingBatch(session, config, (e) => {
      event.sender.send('taskProgressChange', file, STAGE_KEY, e.percent);
    });
    batchAbort = session.abort;
    const result = await batch;
    batchAbort = null;

    if (result.cancelled || signal?.aborted) {
      throw new TaskCancelledError();
    }
    if (result.failedIndexes.length > 0) {
      throw new Error(
        `Dubbing synthesis failed for ${result.failedIndexes.length} line(s); you can retry (completed lines will be skipped)`,
      );
    }

    // Managed runs commit automatic cue audio before the independently resumable track stage.
    if ((formData as any).__deferDubTrack === true) {
      flushDubbingSession(session);
      emitStatus(event, file, 'done');
      return;
    }

    // Snapshot reviewed audio and display text for the downstream compose job.
    const track = await buildDubTrack(session, {
      config,
      overflow: config.overflow,
      overlapMode: config.overlapMode,
      allowOverlong:
        config.overflow === 'shift' || config.overflow === 'truncate',
      signal,
      shiftedSubtitle: resolveDubSubtitle(file, session),
    });
    flushDubbingSession(session);

    file.dubbedTrackPath = track.trackPath;
    file.shiftedSubtitlePath = track.shiftedSubtitlePath;
    if (!formData.compose) {
      await exportDubbedAudioDeliverable(file, track.trackPath, signal);
    }
    event.sender.send('taskProgressChange', file, STAGE_KEY, 100);
    emitStatus(event, file, 'done');
    logMessage(
      `dub stage done: ${file.fileName} (track=${track.trackPath}, shifted=${track.shiftedSubtitlePath ?? 'none'})`,
      'info',
    );
  } catch (error) {
    if (error instanceof TaskCancelledError || signal?.aborted) {
      // Cancelled: revert stage to pending (consistent with cancel semantics of other stages)
      event.sender.send('taskFileChange', {
        ...file,
        [STAGE_KEY]: '',
      });
      throw new TaskCancelledError();
    }
    const message = error instanceof Error ? error.message : String(error);
    logMessage(`dub stage error (${file.fileName}): ${message}`, 'error');
    emitError(event, file, message);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reservations.reverse().forEach((release) => release());
    release?.();
  }
}
