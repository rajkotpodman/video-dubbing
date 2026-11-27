import { clearInactiveTaskStages } from '../../types/taskStages';
import { TaskActivityReporter } from './taskActivity';
import { runWithTaskContext } from './taskContext';
import path from 'path';
import fs from 'fs';
import { logMessage } from './storeManager';
import { createMessageSender } from './messageHandler';
import { getSrtFileName } from './utils';
import {
  extractAudioFromVideo,
  probeEmbeddedSubtitles,
  extractEmbeddedSubtitle,
} from './audioProcessor';
import {
  canHaveEmbeddedSubtitle,
  shouldInvalidateEmbeddedSubtitleResult,
  shouldUseEmbeddedSubtitles,
  srtHasCues,
} from './embeddedSubtitleParser';
import { routeTranscription } from './transcriptionRouter';
import {
  getDesiredChineseScript,
  convertChineseText,
  removeChineseSubtitlePunctuation,
} from './chineseConvert';
import translate from '../translate';
import {
  IFiles,
  TRANSLATION_INCOMPLETE_PIPELINE_PAUSED,
  TRANSLATION_INCOMPLETE_FOR_DUBBING,
  TRANSLATION_INCOMPLETE_FOR_COMPOSE,
} from '../../types';
import { resolveSubtitleOutputFormats } from '../../types/subtitleOutput';
import { runSubtitleExportStage } from './subtitleExportStage';
import {
  readProofreadDataFile,
  writeProofreadDataFromFiles,
} from './proofreadData';
import {
  runSubtitleRefineStage,
  settleSkippedRefineStage,
} from './subtitleRefineStage';
import {
  runManuscriptMatchingStage,
  settleSkippedManuscriptMatchStage,
} from './manuscriptMatchingStage';
import {
  currentSummaryFingerprint,
  runEpisodeSummaryStage,
} from './episodeSummary';
import {
  disabledSummaryPatch,
  isSummaryStageActive,
  resolveResumeSummaryState,
  shouldUseEpisodeSummary,
} from './episodeSummaryCore';
import { runDubStage, rebuildDubTrackForFile } from './pipeline/dubStage';
import { runComposeStage } from './pipeline/composeStage';
import {
  shouldDockAtSubtitleGate,
  shouldDockAtDubbingGate,
} from './pipeline/gateLogic';
import { notifyGateReview } from './pipeline/gateManager';
import {
  throwIfTaskCancelled,
  isTaskCancelled,
  isTaskCancelledError,
  isWhisperAbortError,
  TaskCancelledError,
  getTaskContext,
} from './taskContext';
import { runSpeakerDiarizationStage } from './speakerDiarization/stage';
import type { SpeakerDiarizationSegment } from './speakerDiarization/alignment';
import {
  supportsSpeakerDiarizationTask,
  shouldExtractAudioForEmbeddedSubtitle,
  getSpeakerDiarizationMetadataWarning,
} from '../../types/speakerDiarization';

/**
 * Handle task error
 */
function onError(event, file, key, error) {
  const errorMsg = error?.message || error?.toString() || 'Unknown error';
  logMessage(`${key} error: ${errorMsg}`, 'error');
  event.sender.send('taskStatusChange', file, key, 'error');
  event.sender.send('taskErrorChange', file, key, errorMsg);

  // Send error notification message
  createMessageSender(event.sender).send('message', {
    type: 'error',
    message: errorMsg,
  });
}

/**
 * Generate subtitles
 */
async function generateSubtitle(event, file: IFiles, formData) {
  try {
    return await routeTranscription({
      event,
      file,
      formData,
    });
  } catch (error) {
    if (isTaskCancelledError(error) || isWhisperAbortError(error)) {
      throw error instanceof TaskCancelledError
        ? error
        : new TaskCancelledError();
    }
    onError(event, file, 'extractSubtitle', error);
    throw error; // Re-throw error so caller knows an error occurred
  }
}

/**
 * Remove Chinese punctuation from source subtitles (issue #330): replace Chinese punctuation with spaces,
 * clean up whitespace, and write back in place. Only cleans text; SRT indices and timestamps are ASCII
 * and unaffected by the CJK punctuation regex. Logs a warning on failure without blocking the main flow.
 */
async function stripSourceSubtitlePunctuation(
  srtFile: string,
  fileName: string,
): Promise<void> {
  try {
    throwIfTaskCancelled();
    const original = await fs.promises.readFile(srtFile, 'utf-8');
    const cleaned = removeChineseSubtitlePunctuation(original);
    if (cleaned !== original) {
      await fs.promises.writeFile(srtFile, cleaned, 'utf-8');
      logMessage(
        `removed Chinese punctuation from source subtitle: ${fileName}`,
        'info',
      );
    }
  } catch (error) {
    if (isTaskCancelledError(error) || isTaskCancelled()) throw error;
    logMessage(`source punctuation removal failed: ${error}`, 'warning');
  }
}

/**
 * Translate subtitles
 */
async function translateSubtitle(
  event,
  file: IFiles,
  formData,
  provider,
  fallbackProviders = [],
): Promise<boolean> {
  const activity = getTaskContext()?.activity?.start(
    'translateSubtitle',
    'preparing',
  );
  // Force-send translation start status
  event.sender.send('taskFileChange', {
    ...file,
    translateSubtitle: 'loading',
    translateSubtitleProgress: 0,
  });

  // Force-send initial progress
  event.sender.send('taskProgressChange', file, 'translateSubtitle', 0);

  const onProgress = (progress) => {
    const normalizedProgress = Math.min(Math.max(progress, 0), 99);
    event.sender.send(
      'taskProgressChange',
      file,
      'translateSubtitle',
      normalizedProgress,
    );
  };

  try {
    await translate(
      event,
      file,
      formData,
      provider,
      onProgress,
      undefined,
      fallbackProviders,
      activity?.update,
    );
    throwIfTaskCancelled();
    activity?.finish();

    // Ensure final status is sent properly (translation artifacts are generated and saved even if some lines failed)
    event.sender.send('taskProgressChange', file, 'translateSubtitle', 100);
    event.sender.send('taskFileChange', {
      ...file,
      translateSubtitle: 'done',
      translateSubtitleProgress: 100,
    });

    const hasFailures = Boolean(
      file.translationFailures && file.translationFailures.length > 0,
    );
    if (hasFailures) {
      logMessage(
        `Translation finished with ${file.translationFailures.length} failed line(s) for ${file.fileName}`,
        'warning',
      );
    } else {
      logMessage(
        `Translation completed successfully for ${file.fileName}`,
        'info',
      );
    }
    return !hasFailures;
  } catch (error) {
    activity?.finish(
      isTaskCancelledError(error) || isTaskCancelled() ? 'cancelled' : 'error',
    );
    if (isTaskCancelledError(error) || isTaskCancelled()) {
      // User cancelled: revert translation stage to pending, do not count as error, and abort downstream flow
      event.sender.send('taskFileChange', {
        ...file,
        translateSubtitle: '',
        translateSubtitleProgress: 0,
      });
      throw new TaskCancelledError();
    }
    // Ensure current progress is also sent in error state (from file status)
    onError(event, file, 'translateSubtitle', error);
    return false;
  }
}

/**
 * Process file
 */
async function processFileImpl(
  event,
  file: IFiles,
  formData,
  provider,
  fallbackProviders = [],
) {
  const {
    sourceLanguage,
    targetLanguage,
    sourceSrtSaveOption,
    customSourceSrtFileName,
    model,
    translateProvider,
    saveAudio,
    taskType,
  } = formData || {};

  // If proofread intermediate state exists, sync current failed lines from its actual cue state (absorbing user re-translations or manual fixes in proofreading)
  if (file.proofreadDataFile && fs.existsSync(file.proofreadDataFile)) {
    try {
      const proofreadData = await readProofreadDataFile(file.proofreadDataFile);
      const remainingFailures = (proofreadData?.cues || []).filter(
        (cue) =>
          cue.translationStatus === 'failed' ||
          Boolean(cue.target && /^\[\u7ffb\u8bd1\u5931\u8d25:/.test(cue.target.trim())),
      );
      file.translationFailures = remainingFailures.map((cue) => ({
        subtitleId: cue.id,
        error: cue.translationError,
      }));
    } catch {
      // Ignore intermediate state read failures and keep existing in-memory records
    }
  }

  // Tasks with downstream pipeline stages (dubbing/composing): on retry, reuse artifacts from
  // completed upstream stages and resume directly (avoiding re-transcribing the whole video just to
  // re-run dubbing/composing). Must be evaluated before clearing residual state; tasks without
  // downstream stages do not participate (preserving existing full re-run semantics).
  const hasPipelineStages = Boolean(formData?.dub || formData?.compose);
  const srtExists = Boolean(file.srtFile && fs.existsSync(file.srtFile));
  const tempSrtExists = Boolean(
    file.tempSrtFile && fs.existsSync(file.tempSrtFile),
  );
  const invalidateEmbeddedResult = shouldInvalidateEmbeddedSubtitleResult(
    file.embeddedSubtitle,
    formData,
  );
  const resume = hasPipelineStages
    ? {
        /** Subtitle has been produced (any delivery format; sufficient for skip-all or burn-in composing only) */
        subtitleProduced:
          !invalidateEmbeddedResult &&
          (file as any).extractSubtitle === 'done' &&
          (srtExists || tempSrtExists),
        /** Subtitle is in .srt form ready for translation (not satisfied if output was converted to vtt, etc.) */
        srtForTranslate:
          !invalidateEmbeddedResult &&
          (file as any).extractSubtitle === 'done' &&
          srtExists &&
          /\.srt$/i.test(file.srtFile!),
        translateDone:
          (file as any).translateSubtitle === 'done' &&
          !file.translationFailures?.length &&
          Boolean(
            (file.tempTranslatedSrtFile &&
              fs.existsSync(file.tempTranslatedSrtFile)) ||
              file.proofreadDataFile ||
              (file.translatedSrtFile && fs.existsSync(file.translatedSrtFile)),
          ),
        dubbingDone:
          !invalidateEmbeddedResult &&
          (file as any).dubbing === 'done' &&
          Boolean(file.dubbedTrackPath && fs.existsSync(file.dubbedTrackPath)),
      }
    : null;

  const previousProofreadDataReady = file.proofreadDataReady;
  const previousExportSubtitle = file.exportSubtitle;
  const previousSpeakerDiarization = file.speakerDiarization;
  const previousSpeakerDiarizationError = file.speakerDiarizationError;
  const retryExport =
    previousExportSubtitle === 'error' ||
    Boolean(file.subtitleExportCheckpoint && previousExportSubtitle !== 'done');
  // Clear residual stage status/progress/errors from the previous run before processing.
  // Subsequent taskFileChange events spread the whole file (`{ ...file, extractSubtitle: 'loading' }`);
  // if stale values remain—especially empty strings written back on cancel—renderer `{ ...prev, ...res }`
  // merges would overwrite the newly set status, causing the extract cell to revert to gray and progress
  // to stay stuck at 50% on cancel->restart. Deleting these keys prevents spreading stale stage states.
  for (const k of [
    'extractAudio',
    'extractSubtitle',
    'prepareSubtitle',
    'refineSubtitle',
    'manuscriptMatch',
    'summarizeEpisode',
    'translateSubtitle',
    'speakerDiarization',
    'dubbing',
    'composeVideo',
    'extractAudioProgress',
    'extractSubtitleProgress',
    'refineSubtitleProgress',
    'manuscriptMatchProgress',
    'translateSubtitleProgress',
    'speakerDiarizationProgress',
    'dubbingProgress',
    'composeVideoProgress',
    'extractAudioError',
    'extractSubtitleError',
    'refineSubtitleError',
    'manuscriptMatchError',
    'manuscriptMatchErrorDetail',
    'summarizeEpisodeError',
    'translateSubtitleError',
    'speakerDiarizationError',
    'dubbingError',
    'composeVideoError',
    'proofreadDataReady',
    'exportSubtitle',
    'exportSubtitleError',
    'exportSubtitleProgress',
  ]) {
    if (retryExport && !k.startsWith('exportSubtitle')) continue;
    // IPC and saved task records merge patches: deleting a local error key
    // leaves the previous value in those copies. Send an explicit reset.
    if (k.endsWith('Error') || k.endsWith('ErrorDetail')) {
      (file as any)[k] = undefined;
    } else {
      delete (file as any)[k];
    }
  }
  if (!retryExport) clearInactiveTaskStages(file, formData || {});
  file.exportSubtitle = '';
  file.exportSubtitleError = undefined;
  // Clear old summary body, stage status, and error code when summary stage will not run.
  // Set to undefined so subsequent {...file} spreads clear old values in the renderer.
  // These keys cannot be included in the delete loop above, since missing keys won't overwrite {...prev, ...res}.
  if (
    !isSummaryStageActive({
      generateSummary: formData?.generateSummary,
      taskType,
      translateProvider,
    })
  ) {
    Object.assign(file, disabledSummaryPatch());
  }

  try {
    const { filePath, fileName, fileExtension, directory } = file;
    console.log('filePath', file);

    const isSubtitleFile = [
      '.srt',
      '.vtt',
      '.ass',
      '.ssa',
      '.lrc',
      '.txt',
    ].includes(fileExtension);
    // Paired mode: media file carries an existing subtitle -> skip extraction/transcription;
    // subtitle semantics match user-imported subtitles (never overwrite/convert/delete user subtitle files)
    const hasProvidedSubtitle = Boolean(
      !isSubtitleFile &&
        file.providedSubtitlePath &&
        fs.existsSync(file.providedSubtitlePath),
    );
    // Sidecar is regenerated after transcription/diagnostics. Clear the old
    // pointer on a fresh run so the proofread page cannot open stale cues
    // while the current run is still finishing its metadata stage.
    const reusingSubtitle = Boolean(
      retryExport || resume?.subtitleProduced || resume?.srtForTranslate,
    );
    if (!reusingSubtitle) delete file.proofreadDataFile;
    if (!retryExport)
      file.proofreadDataReady =
        reusingSubtitle &&
        file.proofreadDataFile &&
        previousProofreadDataReady !== 'error'
          ? 'done'
          : 'loading';
    event.sender.send('taskFileChange', { ...file });
    if (
      !retryExport &&
      (isSubtitleFile ||
        hasProvidedSubtitle ||
        !(resume?.subtitleProduced || resume?.srtForTranslate))
    ) {
      file.missedSpeechWarnings = [];
      file.missedSpeechSummary = undefined;
    }
    logMessage(`begin process ${fileName} with task type: ${taskType}`, 'info');

    // Determine whether subtitle generation is needed
    const shouldGenerateSubtitle =
      taskType === 'generateAndTranslate' || taskType === 'generateOnly';

    // Determine whether subtitle translation is needed
    const shouldTranslateSubtitle =
      taskType === 'generateAndTranslate' || taskType === 'translateOnly';

    const translationActive =
      shouldTranslateSubtitle && translateProvider !== '-1';

    const speakerDiarizationStageActive =
      !isSubtitleFile &&
      shouldGenerateSubtitle &&
      formData?.speakerDiarization === true &&
      supportsSpeakerDiarizationTask(formData);

    /** Dock file at manual review gate: set pending review, send aggregated notification, end this run (without holding a concurrency slot) */
    const dockAtGate = (gate: 'subtitle' | 'dubbing') => {
      const field = gate === 'subtitle' ? 'subtitleGate' : 'dubbingGate';
      (file as any)[field] = 'review';
      event.sender.send('taskFileChange', { ...file, [field]: 'review' });
      const projectId = getTaskContext()?.projectId;
      if (projectId) notifyGateReview(projectId, gate);
      logMessage(`file docked at ${gate} gate: ${fileName}`, 'info');
    };

    /**
     * Pipeline stages (dubbing -> composing): run sequentially after subtitle segment; skip completed dubbing on retry.
     * Pause at manual review gates (gates=manual) and resume from here once approved and re-dispatched.
     * Returns false when docked in this run (caller finishes directly without marking done or failed).
     */
    const runPipelineStages = async (
      translateOk: boolean,
    ): Promise<boolean> => {
      const hasDownstreamStages = Boolean(
        formData?.dub ||
          formData?.compose ||
          shouldDockAtSubtitleGate(formData, file as any),
      );

      if (translationActive && !translateOk) {
        if (!hasDownstreamStages) {
          // Subtitle-only task: no downstream dubbing/composing stages, do not block task completion
          return true;
        }

        // Subtitle proofreading gate: dock for review if a manual gate is configured
        if (shouldDockAtSubtitleGate(formData, file as any)) {
          dockAtGate('subtitle');
          return false;
        }

        const targetStage = formData?.dub ? 'dubbing' : 'composeVideo';
        const msg = formData?.dub
          ? TRANSLATION_INCOMPLETE_FOR_DUBBING
          : formData?.compose
            ? TRANSLATION_INCOMPLETE_FOR_COMPOSE
            : TRANSLATION_INCOMPLETE_PIPELINE_PAUSED;
        event.sender.send('taskStatusChange', file, targetStage, 'error');
        event.sender.send('taskErrorChange', file, targetStage, msg);
        logMessage(
          `pipeline paused for ${fileName} due to translation failure: ${msg}`,
          'warning',
        );
        return false;
      }
      // Subtitle proofreading gate: after subtitle segment succeeds and before dubbing/composing (translation failures are handled below)
      if (translateOk && shouldDockAtSubtitleGate(formData, file as any)) {
        dockAtGate('subtitle');
        return false;
      }
      if (formData?.dub) {
        throwIfTaskCancelled();
        if (resume?.dubbingDone) {
          // Resume: skip batch synthesis but always rebuild the dubbing track (absorbing line-level edits from the gate)
          await rebuildDubTrackForFile(event, file, formData);
        } else {
          await runDubStage(event, file, formData);
        }
        // Dubbing confirmation gate: after dubbing succeeds and before composing
        if (shouldDockAtDubbingGate(formData, file as any)) {
          dockAtGate('dubbing');
          return false;
        }
      }
      if (formData?.compose) {
        throwIfTaskCancelled();
        await runComposeStage(event, file, formData);
      }
      return true;
    };

    if (retryExport) {
      // Older failed tasks may predate the explicit checkpoint. Never fall back to paid work.
      file.subtitleExportCheckpoint ??= {
        sourceSrtPath: file.srtFile,
        translatedSrtPath: file.translatedSrtFile,
        sourceOwned:
          !isSubtitleFile && shouldGenerateSubtitle && !hasProvidedSubtitle,
        translationActive,
        translateOk:
          !translationActive ||
          ((file as any).translateSubtitle === 'done' &&
            !file.translationFailures?.length),
      };
      // Always refresh translateOk from the latest translationFailures (absorbing proofreading edits)
      file.subtitleExportCheckpoint.translateOk =
        !translationActive ||
        Boolean(
          (file as any).translateSubtitle === 'done' &&
            !file.translationFailures?.length,
        );
      const { translateOk } = file.subtitleExportCheckpoint;
      await runSubtitleExportStage(
        event,
        file,
        formData,
        getTaskContext()?.signal,
      );
      await runPipelineStages(translateOk);
      return;
    }

    file.subtitleExportCheckpoint = undefined;
    // Retry resume: subtitle segment (including translation) artifacts are intact -> reuse directly and skip to pipeline stages.
    // Applies only to tasks with pipeline stages (resume check already verifies artifact existence).
    const skipSubtitleSegment = Boolean(
      resume &&
        (previousExportSubtitle === undefined ||
          previousExportSubtitle === 'done') &&
        (isSubtitleFile ? true : resume.subtitleProduced) &&
        (!translationActive || resume.translateDone) &&
        (!speakerDiarizationStageActive ||
          (previousSpeakerDiarization === 'done' &&
            previousProofreadDataReady === 'done' &&
            file.proofreadDataFile &&
            fs.existsSync(file.proofreadDataFile))),
    );
    if (skipSubtitleSegment) {
      file.exportSubtitle = 'done';
      if (speakerDiarizationStageActive) {
        file.speakerDiarization = 'done';
        file.speakerDiarizationProgress = 100;
        file.speakerDiarizationError = previousSpeakerDiarizationError;
      }
      logMessage(`resume: reuse subtitle segment for ${fileName}`, 'info');
      if (isSubtitleFile) {
        file.srtFile = filePath;
        (file as any).prepareSubtitle = 'done';
        event.sender.send('taskFileChange', {
          ...file,
          prepareSubtitle: 'done',
        });
      } else {
        (file as any).extractAudio = 'done';
        (file as any).extractSubtitle = 'done';
        event.sender.send('taskFileChange', { ...file, extractAudio: 'done' });
        event.sender.send('taskFileChange', {
          ...file,
          extractSubtitle: 'done',
        });
        // First-pass refinement already wrote to SRT; settle stage state so the refine cell isn't stuck pending.
        settleSkippedRefineStage(event, file, formData);
        // First-pass manuscript matching also already wrote to SRT; do not re-read external manuscripts that may have changed on resume.
        settleSkippedManuscriptMatchStage(event, file, formData);
      }
      // Translation reused; skip summary re-generation. Mark done if fingerprint matches, otherwise skipped-resume and clear old summary.
      if (
        isSummaryStageActive({
          generateSummary: formData?.generateSummary,
          taskType,
          translateProvider,
        })
      ) {
        const summaryActivity = getTaskContext()?.activity?.start(
          'summarizeEpisode',
          'organizing',
        );
        try {
          const fingerprint = await currentSummaryFingerprint({
            file,
            formData,
            sourceLanguage,
            targetLanguage,
          });
          const patch = resolveResumeSummaryState({
            stageActive: true,
            existing: file.episodeSummary,
            storedHash: file.summarySourceHash,
            fingerprint,
          });
          if (patch) {
            Object.assign(file, patch);
            event.sender.send('taskFileChange', { ...file });
          }
        } finally {
          summaryActivity?.finish();
        }
      }
      if (translationActive) {
        (file as any).translateSubtitle = 'done';
        event.sender.send('taskFileChange', {
          ...file,
          translateSubtitle: 'done',
        });
      }
      const translateOk =
        !translationActive ||
        Boolean(
          (file as any).translateSubtitle === 'done' &&
            !file.translationFailures?.length,
        );
      await runPipelineStages(translateOk);
      logMessage(`process file done ${fileName}`, 'info');
      return;
    }

    file.sourceSubtitleFiles = [];
    file.translatedSubtitleFiles = [];
    file.tempFinalSubtitleFile = undefined;
    if (!reusingSubtitle) file.tempSrtFile = undefined;

    // Handle non-subtitle files when subtitle generation is required
    if (!isSubtitleFile && shouldGenerateSubtitle && hasProvidedSubtitle) {
      // Paired mode: existing subtitle is the source subtitle; extract/transcribe nodes are immediately ready
      logMessage(
        `use provided subtitle for ${fileName}: ${file.providedSubtitlePath}`,
        'info',
      );
      file.srtFile = file.providedSubtitlePath;
      if (speakerDiarizationStageActive) {
        event.sender.send('taskFileChange', {
          ...file,
          extractAudio: 'loading',
        });
        try {
          await extractAudioFromVideo(event, file);
        } catch (error) {
          if (!isTaskCancelledError(error) && !isTaskCancelled()) {
            (file as any).extractAudio = 'error';
            onError(event, file, 'extractAudio', error);
          }
          throw error;
        }
      }
      event.sender.send('taskFileChange', { ...file, extractAudio: 'done' });
      event.sender.send('taskFileChange', {
        ...file,
        extractSubtitle: 'done',
      });
    } else if (
      !isSubtitleFile &&
      shouldGenerateSubtitle &&
      resume?.srtForTranslate
    ) {
      // Retry resume: transcription artifacts are intact; replay completion state only (translation/pipeline stages continue normally)
      logMessage(`resume: reuse transcription for ${fileName}`, 'info');
      event.sender.send('taskFileChange', { ...file, extractAudio: 'done' });
      event.sender.send('taskFileChange', {
        ...file,
        extractSubtitle: 'done',
      });
      // Reusing transcription means first-pass refinement (if enabled) already wrote to srtForTranslate; settle stage state.
      settleSkippedRefineStage(event, file, formData);
      settleSkippedManuscriptMatchStage(event, file, formData);
    } else if (!isSubtitleFile && shouldGenerateSubtitle) {
      const templateData = {
        fileName,
        sourceLanguage,
        targetLanguage,
        model,
        translateProvider: provider?.name || '',
      };

      const sourceSrtFileName = getSrtFileName(
        sourceSrtSaveOption,
        fileName,
        sourceLanguage,
        customSourceSrtFileName,
        templateData,
      );

      file.srtFile = path.join(directory, `${sourceSrtFileName}.srt`);

      // Prefer extracting embedded text soft subtitles by default; users can explicitly disable this to force ASR (issue #419).
      let usedEmbedded = false;
      if (
        shouldUseEmbeddedSubtitles(formData) &&
        canHaveEmbeddedSubtitle(fileExtension)
      ) {
        try {
          throwIfTaskCancelled();
          const textTracks = (await probeEmbeddedSubtitles(filePath)).filter(
            (t) => t.isText,
          );
          if (textTracks.length > 0) {
            const picked = textTracks[0];
            logMessage(
              `found ${textTracks.length} embedded text subtitle(s) in ${fileName}, extracting track s:${picked.subIndex} (${picked.codec})`,
              'info',
            );
            // Extract node: extract the first text track
            event.sender.send('taskFileChange', {
              ...file,
              extractAudio: 'loading',
            });
            await extractEmbeddedSubtitle(
              filePath,
              picked.subIndex,
              file.srtFile,
              event,
              file,
            );
            const srtContent = fs.readFileSync(file.srtFile, 'utf-8');
            if (!srtHasCues(srtContent)) {
              throw new Error('extracted embedded subtitle has no cues');
            }
            // Embedded subtitles only replace ASR, not the full audio track needed for speaker diarization.
            // When speaker diarization is enabled, still extract and record tempAudioFile for post-processing.
            if (shouldExtractAudioForEmbeddedSubtitle(formData)) {
              logMessage(
                `extract audio for speaker diarization: ${fileName}`,
                'info',
              );
              throwIfTaskCancelled();
              const tempAudioFile = await extractAudioFromVideo(event, file);
              if (saveAudio) {
                const audioFileName = `${fileName}.wav`;
                const targetAudioPath = path.join(directory, audioFileName);
                file.audioFile = targetAudioPath;
                fs.copyFileSync(tempAudioFile, targetAudioPath);
              }
            }
            event.sender.send('taskFileChange', {
              ...file,
              extractAudio: 'done',
            });
            // Transcribe node: subtitle file is ready
            event.sender.send('taskFileChange', {
              ...file,
              extractSubtitle: 'loading',
            });
            event.sender.send('taskFileChange', {
              ...file,
              extractSubtitle: 'done',
              embeddedSubtitle: true,
            });
            // Refinement and manuscript matching only apply to ASR cues; keep embedded subtitles verbatim and settle visible stages.
            settleSkippedRefineStage(event, file, formData);
            settleSkippedManuscriptMatchStage(event, file, formData);
            usedEmbedded = true;
          }
        } catch (error) {
          if (isTaskCancelledError(error) || isTaskCancelled()) {
            event.sender.send('taskFileChange', {
              ...file,
              extractAudio: '',
              extractSubtitle: '',
            });
            throw new TaskCancelledError();
          }
          logMessage(
            `embedded subtitle extraction failed for ${fileName}, fallback to ASR: ${error}`,
            'warning',
          );
        }
      }

      if (!usedEmbedded) {
        try {
          // When retrying from direct embedded extraction to forced ASR, clear the file state synchronously;
          // otherwise subsequent `{ ...file }` stage events would carry the stale embeddedSubtitle:true back to the renderer.
          file.embeddedSubtitle = false;
          // Extract audio
          logMessage(`extract audio for ${fileName}`, 'info');
          event.sender.send('taskFileChange', {
            ...file,
            extractAudio: 'loading',
            embeddedSubtitle: false,
          });
          throwIfTaskCancelled();
          const tempAudioFile = await extractAudioFromVideo(event, file);
          event.sender.send('taskFileChange', {
            ...file,
            extractAudio: 'done',
          });

          // If saveAudio is enabled, copy a copy to the video's directory
          if (saveAudio) {
            const audioFileName = `${fileName}.wav`;
            const targetAudioPath = path.join(directory, audioFileName);
            file.audioFile = targetAudioPath;
            logMessage(`Saving audio file to: ${targetAudioPath}`, 'info');
            fs.copyFileSync(tempAudioFile, targetAudioPath);
          }

          // Generate subtitles
          logMessage(`generate subtitle ${file.srtFile}`, 'info');
          throwIfTaskCancelled();
          await generateSubtitle(event, file, formData);

          // AI subtitle refinement (openspec: add-ai-subtitle-refine): semantic segmentation + text correction.
          // Runs only on ASR transcription output from this run (embedded/paired/imported subtitles are not re-segmented),
          // before Chinese script normalization / punctuation removal and translation; keeps subtitles unchanged if disabled or degraded.
          throwIfTaskCancelled();
          await runSubtitleRefineStage(event, file, formData);

          // Reference manuscript matching: runs after AI refinement and before script normalization and translation.
          // Rewrites only high-confidence cue text while preserving timelines; read/alignment failures degrade non-fatally and keep original ASR.
          throwIfTaskCancelled();
          await runManuscriptMatchingStage(event, file, formData);
        } catch (error) {
          if (isTaskCancelledError(error) || isTaskCancelled()) {
            // User cancelled: revert loading stages from this run back to pending
            event.sender.send('taskFileChange', {
              ...file,
              extractAudio: '',
              extractSubtitle: '',
              refineSubtitle: '',
              manuscriptMatch: '',
            });
            throw new TaskCancelledError();
          }
          // If an error occurred during audio extraction or subtitle generation, error status was already handled in those functions
          // Just re-throw the error here to abort subsequent steps
          throw error;
        }
      }
    } else if (isSubtitleFile) {
      // Handle subtitle file
      file.srtFile = filePath;
      try {
        event.sender.send('taskFileChange', {
          ...file,
          prepareSubtitle: 'loading',
        });
        // Subtitle format conversion logic can be added here if needed
        event.sender.send('taskFileChange', {
          ...file,
          prepareSubtitle: 'done',
        });
      } catch (error) {
        onError(event, file, 'prepareSubtitle', error);
        throw error;
      }
    } else if (!isSubtitleFile && !shouldGenerateSubtitle) {
      // Non-subtitle file when subtitle generation is not needed (video file passed in translate-only mode)
      const errorMsg =
        'Video files cannot be processed in translate-only mode; please provide a subtitle file';
      onError(event, file, 'processFile', new Error(errorMsg));
      throw new Error(errorMsg);
    }

    // Chinese script normalization (Simplified/Traditional): applies only to generated source subtitles
    // (transcribed or embedded-extracted; never touches user-imported or paired subtitles).
    // When source language is Chinese, unify glyph variants toward its target script; rewrites only when opposite variants are detected.
    if (
      !isSubtitleFile &&
      shouldGenerateSubtitle &&
      !hasProvidedSubtitle &&
      file.srtFile
    ) {
      const desiredScript = getDesiredChineseScript(sourceLanguage);
      if (desiredScript) {
        try {
          throwIfTaskCancelled();
          const original = await fs.promises.readFile(file.srtFile, 'utf-8');
          const { text, converted } = convertChineseText(
            original,
            desiredScript,
          );
          if (converted) {
            await fs.promises.writeFile(file.srtFile, text, 'utf-8');
            logMessage(
              `normalized source subtitle to ${desiredScript} Chinese: ${fileName}`,
              'info',
            );
          }
        } catch (error) {
          if (isTaskCancelledError(error) || isTaskCancelled()) throw error;
          // Conversion failure should not block the main flow: log warning and keep original subtitles
          logMessage(
            `chinese script normalization failed: ${error}`,
            'warning',
          );
        }
      }
    }

    // Source subtitle Chinese punctuation removal (generateOnly): strip immediately after transcription (no translation downstream, zero risk)
    if (
      !isSubtitleFile &&
      shouldGenerateSubtitle &&
      !hasProvidedSubtitle &&
      taskType === 'generateOnly' &&
      file.srtFile &&
      formData?.removeChinesePunctuation === true &&
      getDesiredChineseScript(sourceLanguage)
    ) {
      await stripSourceSubtitlePunctuation(file.srtFile, fileName);
    }

    // Episode read-through summary: before translation and after refinement/manuscript matching. Degrades on failure without blocking.
    if (
      isSummaryStageActive({
        generateSummary: formData?.generateSummary,
        taskType,
        translateProvider,
      })
    ) {
      throwIfTaskCancelled();
      await runEpisodeSummaryStage({
        event,
        file,
        formData,
        sourceLanguage,
        targetLanguage,
        translationProvider: provider,
      });
    }

    // Translate subtitles (skip if cancelled)
    throwIfTaskCancelled();
    let translateOk = !translationActive;
    if (shouldTranslateSubtitle && translateProvider !== '-1') {
      if (!provider) {
        // Residual '-1' or deleted provider: fail explicitly instead of crashing deep inside
        const errorMsg = `translate provider not found: ${translateProvider}`;
        onError(event, file, 'translateSubtitle', new Error(errorMsg));
        throw new Error(errorMsg);
      }
      logMessage(`translate subtitle ${file.srtFile}`, 'info');
      translateOk = await translateSubtitle(
        event,
        file,
        formData,
        provider,
        fallbackProviders,
      );
    }

    // Source subtitle Chinese punctuation removal (generateAndTranslate): strip source artifact after translation finishes
    // to preserve punctuation for translation segmentation; when noSave is set, source subtitle is cleaned up afterwards so skip.
    if (
      !isSubtitleFile &&
      shouldGenerateSubtitle &&
      !hasProvidedSubtitle &&
      taskType === 'generateAndTranslate' &&
      sourceSrtSaveOption !== 'noSave' &&
      file.srtFile &&
      fs.existsSync(file.srtFile) &&
      formData?.removeChinesePunctuation === true &&
      getDesiredChineseScript(sourceLanguage)
    ) {
      await stripSourceSubtitlePunctuation(file.srtFile, fileName);
    }

    // Media tasks, including supplied/embedded subtitles, share local role analysis.
    // Run after translation
    // so speaker info doesn't pollute translation prompts; keep this independent stage in loading until
    // the sidecar write completes, ensuring proofreading doesn't prematurely read stale content.
    let speakerSegments: SpeakerDiarizationSegment[] | undefined;
    let speakerDiarizationWarning: string | undefined;
    if (speakerDiarizationStageActive) {
      throwIfTaskCancelled();
      file.speakerDiarization = 'loading';
      file.speakerDiarizationProgress = 0;
      delete file.speakerDiarizationError;
      event.sender.send('taskFileChange', { ...file });
      logMessage(`speaker diarization stage started: ${fileName}`, 'info');
      try {
        if (!file.tempAudioFile || !fs.existsSync(file.tempAudioFile)) {
          await extractAudioFromVideo(event, file);
        }
        const result = await runSpeakerDiarizationStage({
          file,
          formData,
          signal: getTaskContext()?.signal,
        });
        speakerSegments = result.segments;
        speakerDiarizationWarning = result.reason;
        if (result.reason)
          file.speakerDiarizationError = `SPEAKER_DIARIZATION_${result.reason.replace(/-/g, '_').toUpperCase()}`;
      } catch (error) {
        if (!isTaskCancelledError(error) && !isTaskCancelled()) {
          file.speakerDiarization = 'error';
          onError(event, file, 'speakerDiarization', error);
        }
        throw error;
      }
    }

    throwIfTaskCancelled();
    let speakerMetadataPersisted = false;
    let proofreadDataFailure: string | undefined;
    if (file.srtFile && fs.existsSync(file.srtFile)) {
      const proofreadDataResult = await writeProofreadDataFromFiles({
        file,
        sourceFile: file.srtFile,
        targetFile:
          shouldTranslateSubtitle && translateProvider !== '-1'
            ? file.tempTranslatedSrtFile || file.translatedSrtFile
            : undefined,
        finalTargetFile:
          shouldTranslateSubtitle && translateProvider !== '-1'
            ? file.translatedSrtFile
            : undefined,
        sourceLanguage,
        targetLanguage,
        translateContent: formData?.translateContent,
        outputFormat: resolveSubtitleOutputFormats(formData)[0],
        subtitleLayout: formData.subtitleLayout,
        subtitleLineWidth: formData.subtitleLineWidth,
        speakerSegments,
        translationFailures: file.translationFailures,
        missedSpeechWarnings: file.missedSpeechWarnings,
        missedSpeechSummary: file.missedSpeechSummary,
        glossaryIds: formData?.glossaryIds,
        ...(shouldUseEpisodeSummary(formData, file)
          ? { episodeSummary: file.episodeSummary }
          : {}),
      });
      if ('filePath' in proofreadDataResult) {
        file.proofreadDataFile = proofreadDataResult.filePath;
        file.proofreadDataReady = 'done';
        speakerMetadataPersisted = true;
        event.sender.send('taskFileChange', file);
      } else {
        file.proofreadDataReady = 'error';
        proofreadDataFailure = `${proofreadDataResult.reason}${proofreadDataResult.error ? `: ${proofreadDataResult.error}` : ''}`;
      }
    }

    const metadataWarning = getSpeakerDiarizationMetadataWarning(
      Boolean(speakerSegments?.length),
      speakerMetadataPersisted,
    );
    if (speakerDiarizationStageActive && metadataWarning) {
      file.speakerDiarizationError = metadataWarning;
      speakerDiarizationWarning = 'metadata-save-failed';
      logMessage(
        `speaker diarization metadata could not be saved${proofreadDataFailure ? ` (${proofreadDataFailure})` : ''}: ${fileName}`,
        'warning',
      );
    }

    if (speakerDiarizationStageActive) {
      throwIfTaskCancelled();
      file.speakerDiarization = 'done';
      file.speakerDiarizationProgress = 100;
      event.sender.send('taskFileChange', { ...file });
      logMessage(
        speakerDiarizationWarning
          ? `speaker diarization stage done with warning (${speakerDiarizationWarning}): ${fileName}`
          : `speaker diarization stage done: ${fileName}`,
        speakerDiarizationWarning ? 'warning' : 'info',
      );
    }

    file.subtitleExportCheckpoint = {
      sourceSrtPath: file.srtFile,
      translatedSrtPath: file.translatedSrtFile,
      sourceOwned:
        !isSubtitleFile && shouldGenerateSubtitle && !hasProvidedSubtitle,
      translationActive,
      translateOk,
    };
    await runSubtitleExportStage(
      event,
      file,
      formData,
      getTaskContext()?.signal,
    );

    // Pipeline stages: dubbing -> composing (any failure aborts subsequent stages for this file)
    await runPipelineStages(translateOk);

    logMessage(`process file done ${fileName}`, 'info');
  } catch (error) {
    if (isTaskCancelledError(error) || isTaskCancelled()) {
      logMessage(`processing cancelled: ${file.fileName}`, 'warning');
      event.sender.send('taskFileChange', {
        ...file,
        ...(file.subtitleExportCheckpoint
          ? {}
          : {
              extractAudio: '',
              extractSubtitle: '',
              translateSubtitle: '',
              speakerDiarization: '',
            }),
        exportSubtitle: '',
      });
      return;
    }
    if ((file as any).exportSubtitle === 'loading') {
      file.exportSubtitle = 'error';
      onError(event, file, 'exportSubtitle', error);
      return;
    }
    // Use common error handling
    createMessageSender(event.sender).send('message', {
      type: 'error',
      message: error,
    });
  }
}

/** Keep activity ownership alive even when the task page is closed. */
export async function processFile(...args: Parameters<typeof processFileImpl>) {
  const [event, file] = args;
  const context = getTaskContext();
  return runWithTaskContext({ ...context }, async () => {
    const reporter = new TaskActivityReporter(
      Math.max(Date.now(), (file.taskActivity?.run ?? 0) + 1),
      (activity) => {
        file.taskActivity = activity;
        event.sender.send(
          'taskActivityChange',
          { uuid: file.uuid, taskProjectId: context?.projectId },
          activity,
        );
      },
      context?.signal,
    );
    getTaskContext()!.activity = reporter;
    try {
      return await processFileImpl(...args);
    } finally {
      reporter.close();
    }
  });
}
