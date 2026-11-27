import type { ActivityDetail } from '../../types/taskActivity';
/**
 * AI subtitle refine stage orchestration (openspec: add-ai-subtitle-refine D1/D9/D10).
 *
 * Placement: after transcription and before Simplified/Traditional normalization, Chinese punctuation stripping,
 * and translation (within fileProcessor's ASR path). Runs only on ASR output from the current run—embedded
 * tracks, paired subtitles, and user-imported subtitles are not re-segmented.
 *
 * Two-pass serial pipeline: Pass A semantic segmentation (segmentationRunner) -> Pass B text correction (correctionRunner).
 * Stage-level fallback: unresolvable provider or any exception -> subtitles keep their pre-stage form and the task does not fail;
 * cancellation reverts stage state and rethrows with task cancellation semantics.
 */

import fs from 'fs';
import { atomicReplaceTextFile } from './atomicFile';
import { logMessage, store } from './storeManager';
import { formatSrtContent } from './fileUtils';
import { parseSubtitleCues } from './subtitleFormats';
import { formatTime, type TokenTriple } from './subtitleSegmentation';
import {
  TaskCancelledError,
  getTaskContext,
  isTaskCancelledError,
} from './taskContext';
import { readWordTimelineSidecar } from './wordTimelineSidecar';
import { collectSuspectWords } from './subtitleRefine/wordSources';
import { runAiSegmentation } from './subtitleRefine/segmentationRunner';
import { runAiCorrection } from './subtitleRefine/correctionRunner';
import { isProviderConfigured } from '../../types/provider';
import type { Provider } from '../translate/types';
import type { IFiles } from '../../types';

/** Sentinel value for the refine provider field meaning "follow translation provider" (D9 default). */
export const FOLLOW_TRANSLATION_PROVIDER = 'follow-translation';

export interface RefineStageConfig {
  segmentation: boolean;
  correction: boolean;
}

/**
 * Task-level refine toggles (D9): independent boolean fields `aiSegmentation` / `aiCorrection`,
 * disabled by default—legacy config snapshots and legacy Recipes lack these keys and behave identically to before.
 * (The 4th option in the UI's "Subtitle Segmentation Mode" sets aiSegmentation=true and reuses maxSubtitleChars for width.)
 */
export function getRefineStageConfig(
  formData?: Record<string, unknown>,
): RefineStageConfig {
  return {
    segmentation: formData?.aiSegmentation === true,
    correction: formData?.aiCorrection === true,
  };
}

export interface RefineProviderResolution {
  provider: Provider | null;
  source: 'follow' | 'explicit';
  reason?: string;
}

/**
 * Refine provider resolution (D9):
 *  - Default / 'follow-translation' -> follows the task's translation provider (must be AI type, resolved at runtime);
 *  - Explicit id -> corresponding configured AI provider;
 *  - Unresolvable (translation is non-AI / none selected / id not found) -> null; stage settles as done (degraded) and writes
 *    refineSubtitleError; wizard and legacy task pre-start validation guards the normal path.
 */
export function resolveRefineProvider(
  formData?: Record<string, unknown>,
): RefineProviderResolution {
  const providers: Provider[] = store.get('translationProviders') || [];
  const setting = String(
    formData?.refineProvider || FOLLOW_TRANSLATION_PROVIDER,
  );
  if (setting === FOLLOW_TRANSLATION_PROVIDER) {
    const translateId = String(formData?.translateProvider ?? '-1');
    const provider = providers.find((p) => p.id === translateId);
    if (!provider) {
      return {
        provider: null,
        source: 'follow',
        reason: 'No translation provider selected for task; cannot resolve "follow translation"',
      };
    }
    if (!provider.isAi) {
      return {
        provider: null,
        source: 'follow',
        reason: `Translation provider ${provider.name} is not an AI provider; cannot resolve "follow translation"`,
      };
    }
    if (!isProviderConfigured(provider as any)) {
      return {
        provider: null,
        source: 'follow',
        reason: `Translation provider ${provider.name} is not fully configured; cannot resolve "follow translation"`,
      };
    }
    return { provider, source: 'follow' };
  }
  const provider = providers.find((p) => p.id === setting);
  if (!provider) {
    return {
      provider: null,
      source: 'explicit',
      reason: `Refine provider ${setting} does not exist (may have been deleted)`,
    };
  }
  if (!provider.isAi) {
    return {
      provider: null,
      source: 'explicit',
      reason: `Refine provider ${provider.name} is not an AI provider`,
    };
  }
  if (!isProviderConfigured(provider as any)) {
    return {
      provider: null,
      source: 'explicit',
      reason: `Refine provider ${provider.name} is not fully configured`,
    };
  }
  return { provider, source: 'explicit' };
}

/**
 * Settle the refine stage status on resume / skipped subtitle stages: the SRT already contains the first-run refine output
 * (or this path never runs refine), yet processFile clears refineSubtitle at the start; without writing back done,
 * the stage cell stays pending forever and isFileDone remains false.
 */
export function settleSkippedRefineStage(
  event: { sender: { send: (channel: string, ...args: unknown[]) => void } },
  file: IFiles,
  formData?: Record<string, unknown>,
): void {
  const cfg = getRefineStageConfig(formData);
  if (!cfg.segmentation && !cfg.correction) return;
  (file as any).refineSubtitle = 'done';
  event.sender.send('taskFileChange', { ...file, refineSubtitle: 'done' });
  event.sender.send('taskProgressChange', file, 'refineSubtitle', 100);
}

export async function runSubtitleRefineStage(
  event: { sender: { send: (channel: string, ...args: unknown[]) => void } },
  file: IFiles,
  formData?: Record<string, unknown>,
): Promise<void> {
  const cfg = getRefineStageConfig(formData);
  if (!cfg.segmentation && !cfg.correction) return;
  if (!file.srtFile || !fs.existsSync(file.srtFile)) return;
  const signal = getTaskContext()?.signal;
  const activity = getTaskContext()?.activity?.start(
    'refineSubtitle',
    'preparing',
  );
  const summary: NonNullable<ActivityDetail['summary']> = {};
  let acceptingProgress = true;
  let saving = false;

  const sendState = (state: string) => {
    (file as any).refineSubtitle = state;
    event.sender.send('taskFileChange', { ...file, refineSubtitle: state });
  };
  const sendProgress = (pct: number, settled = false) => {
    if (!acceptingProgress || signal?.aborted) return;
    event.sender.send(
      'taskProgressChange',
      file,
      'refineSubtitle',
      Math.max(0, Math.min(settled ? 100 : 99, Math.round(pct))),
    );
  };
  const sendDegradedDone = (reason: string) => {
    (file as any).refineSubtitleError = reason;
    sendProgress(100, true);
    activity?.update({ phase: 'organizing', units: [], summary });
    activity?.finish();
    acceptingProgress = false;
    // Non-fatal degradation: task continues; mark done + error text so UI stays visible without blocking isFileDone.
    sendState('done');
  };

  const resolution = resolveRefineProvider(formData);
  if (!resolution.provider) {
    logMessage(
      `refine stage skipped (degraded): ${resolution.reason}`,
      'warning',
    );
    sendDegradedDone(resolution.reason || 'refine provider unresolved');
    return;
  }
  const provider = resolution.provider;
  logMessage(
    `refine provider resolved: ${provider.name} (${
      resolution.source === 'follow' ? 'follow translation' : 'explicit'
    })`,
    'info',
  );

  try {
    delete (file as any).refineSubtitleError;
    sendState('loading');
    sendProgress(0);

    const content = await fs.promises.readFile(file.srtFile, 'utf-8');
    // Internal format is always SRT (delivery format conversion happens at the end of the pipeline); collapse multiline cues into a single line.
    let cues: TokenTriple[] = parseSubtitleCues(content, 'srt').map(
      (cue): TokenTriple => [
        formatTime(cue.startMs / 1000),
        formatTime(cue.endMs / 1000),
        cue.text.replace(/\s*\n+\s*/g, ' ').trim(),
      ],
    );
    if (cues.length === 0) {
      sendProgress(100, true);
      activity?.finish();
      acceptingProgress = false;
      sendState('done');
      return;
    }
    activity?.update({ phase: 'preparing', sourceSaved: true });
    const inputCount = cues.length;

    const sidecar = readWordTimelineSidecar(file.wordTimelineFile);
    const words = sidecar?.words ?? null;
    const segShare = cfg.segmentation && cfg.correction ? 70 : 100;

    if (cfg.segmentation) {
      const outcome = await runAiSegmentation({
        cues,
        words,
        formData: formData ?? {},
        provider,
        signal,
        onActivity: (detail) => activity?.update(detail),
        onProgress: (done, total) =>
          sendProgress((done / Math.max(1, total)) * segShare),
      });
      cues = outcome.cues;
      summary.segmentation = {
        total: outcome.totalWindows,
        accepted: outcome.degraded
          ? 0
          : outcome.totalWindows - outcome.degradedWindows,
        fallback: outcome.degraded
          ? outcome.totalWindows
          : outcome.degradedWindows,
      };
      if (outcome.degraded || outcome.degradedWindows) {
        file.refineSubtitleError = 'AI_SEGMENTATION_FALLBACK';
      }
      activity?.update({ phase: 'aligning', summary, units: [] });
      sendProgress(segShare);
    }

    if (cfg.correction) {
      const base = cfg.segmentation ? segShare : 0;
      const beforeCount = cues.length;
      const outcome = await runAiCorrection({
        cues,
        formData: formData ?? {},
        provider,
        signal,
        suspectWords: collectSuspectWords(words ?? undefined),
        onActivity: (detail) => activity?.update(detail),
        onProgress: (done, total) =>
          sendProgress(base + (done / Math.max(1, total)) * (100 - base)),
      });
      if (outcome.degraded || outcome.failedCount) {
        summary.correctionFailed = outcome.failedCount || beforeCount;
        file.refineSubtitleError = `AI_CORRECTION_VALIDATION_FAILED:${outcome.failedCount || beforeCount}`;
      }
      // Invariant assertion (spec: ai-subtitle-correction): correction must not change cue count or timestamps.
      const timesOk = outcome.cues.every(
        (cue, i) => cue?.[0] === cues[i]?.[0] && cue?.[1] === cues[i]?.[1],
      );
      if (outcome.cues.length === beforeCount && timesOk) {
        cues = outcome.cues;
      } else {
        logMessage(
          `AI correction invariant violated (count ${beforeCount} -> ${outcome.cues.length}, timesOk=${timesOk}), keeping uncorrected cues`,
          'error',
        );
      }
    }

    saving = true;
    activity?.update({ phase: 'saving', summary, units: [] });
    await atomicReplaceTextFile(file.srtFile, formatSrtContent(cues), {
      signal,
    });
    sendProgress(100, true);
    sendState('done');
    activity?.finish();
    acceptingProgress = false;
    logMessage(
      `refine stage done: ${inputCount} -> ${cues.length} cues (${file.fileName})`,
      'info',
    );
  } catch (error) {
    if (isTaskCancelledError(error) || signal?.aborted) {
      acceptingProgress = false;
      activity?.finish('cancelled');
      sendState('');
      throw error instanceof TaskCancelledError
        ? error
        : new TaskCancelledError();
    }
    // Stage-level fallback (spec: overall degradation and cancellation semantics): any exception behaves as if this stage were disabled;
    // subtitles keep their pre-stage form and the task continues without failing.
    const message = error instanceof Error ? error.message : String(error);
    logMessage(
      `refine stage failed (degraded, non-fatal): ${message}`,
      'warning',
    );
    if (saving) summary.saveFailed = true;
    else {
      // The atomic replacement was never reached; accepted intermediate work was discarded.
      delete summary.segmentation;
      delete summary.correctionFailed;
    }
    sendDegradedDone(message);
  }
}
