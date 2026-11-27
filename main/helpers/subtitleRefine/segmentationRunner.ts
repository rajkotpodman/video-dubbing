import type {
  ActivityObserver,
  ActivityUnit,
} from '../../../types/taskActivity';
/**
 * Segmentation pass orchestration (Pass A, design D1/D3/D5/D8): windowing → LLM tag insertion →
 * validation feedback loop → timeline alignment → physical guards. **Non-pure logic layer**
 * (depends on the translation service client and task context); not exported via index.ts,
 * imported directly by the pipeline (fileProcessor).
 *
 * Degradation matrix (spec: ai-subtitle-segmentation):
 *  - Single window exhausts validation retries with modified content / alignment failure / request failure → keep rule-based segmentation for that window;
 *  - Configuration error (missing key, etc.) or all window requests fail → degrade the entire stage to rule-based segmentation;
 *  - Task never fails under any condition; cancellation is handled via AbortSignal at window boundaries and inside requests.
 *
 * Generation parameters such as temperature use service-layer defaults (openai service 0.3 + overridable by provider custom params);
 * thinking mode control takes effect automatically at the service layer per provider config (ai-thinking-mode-control).
 */

import {
  composeWordCues,
  getMergeShortCueOptions,
  getSubtitleCueOptions,
  tokensToTriples,
  type TokenTriple,
} from '../subtitleSegmentation';
import { logMessage } from '../storeManager';
import { isTaskCancelledError, throwIfSignalCancelled } from '../taskContext';
import { TRANSLATOR_MAP } from '../../translate/services/translationProvider';
import {
  resolveBatchConcurrency,
  runWithBatchConcurrency,
} from '../../translate/utils/batchConcurrency';
import { isConfigurationError } from '../../translate/utils/error';
import type { Provider } from '../../translate/types';
import {
  limitsFromCueOptions,
  type AlignedCue,
  type RefineTier,
  type RefineWord,
} from './types';
import {
  buildCueWindowText,
  buildWindowText,
  parseBrSegments,
} from './protocol';
import {
  compareValidations,
  formatSimilarity,
  validateSegmentation,
  type SegmentationValidation,
} from './validator';
import { alignSegmentsToCues, alignSegmentsToWords } from './alignment';
import { splitCuesIntoWindows, splitWordsIntoWindows } from './windowing';
import { applySegmentationGuards } from './guards';
import {
  buildSegmentationFeedbackPrompt,
  buildSegmentationSystemPrompt,
  buildSegmentationUserPrompt,
} from './prompts';

/** Maximum validation-failure feedback retry rounds (excluding the initial round, spec: ≤2). */
const MAX_FEEDBACK_ROUNDS = 2;

/**
 * Timeout limit per request (ms). By default, the OpenAI SDK waits 10 minutes per
 * attempt and retries timeouts twice, causing a stuck window to hang for 30 minutes
 * (the two windows in #507 logs). Healthy requests usually finish in 1–2 minutes;
 * 300s matches Ollama's limit and leaves plenty of headroom for slow local models.
 */
const REQUEST_TIMEOUT_MS = 300_000;
/**
 * When a usable answer is already in hand, retrying is only to split over-long segments
 * slightly better and is not worth a long wait: timeout is set to "2x the slowest
 * previous request", clamped between this floor and REQUEST_TIMEOUT_MS.
 */
const MIN_IMPROVEMENT_TIMEOUT_MS = 60_000;

/** Artifact of a single request round: raw model output and validation result (segments for alignment are in validation.alignSegments). */
interface SegmentationAttempt {
  response: string;
  validation: SegmentationValidation;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AiSegmentationParams {
  onActivity?: ActivityObserver;
  /** Rule-based segmentation result (fallback + Tier 'segment' input). */
  cues: TokenTriple[];
  /** Word-level sequence (read from sidecar); null = approximate mode. */
  words: RefineWord[] | null;
  formData: Record<string, unknown>;
  provider: Provider;
  signal?: AbortSignal;
  onProgress?: (completedWindows: number, totalWindows: number) => void;
}

export interface AiSegmentationOutcome {
  cues: TokenTriple[];
  tier: RefineTier;
  totalWindows: number;
  degradedWindows: number;
  /** Whole-stage degradation: cues are the original rule-based cues (see logs for reason). */
  degraded: boolean;
}

/** RefineWord → TokenTriple, for single-window rule-based cue fallback. */
function wordsToTriples(words: RefineWord[]): TokenTriple[] {
  return tokensToTriples(
    words.map((w) => ({
      text: w.text ?? '',
      t0: w.start === null ? Number.NaN : w.start,
      t1: w.end === null ? Number.NaN : w.end,
    })),
  );
}

export async function runAiSegmentation(
  params: AiSegmentationParams,
): Promise<AiSegmentationOutcome> {
  const { cues, words, formData, provider, signal, onProgress, onActivity } =
    params;
  const tier: RefineTier = words && words.length > 0 ? 'word' : 'segment';
  const cueOptions = getSubtitleCueOptions(formData);
  const mergeOptions = getMergeShortCueOptions(formData);
  const limits = limitsFromCueOptions(cueOptions);

  let plannedWindows = 0;
  const fallbackOutcome = (reason: string): AiSegmentationOutcome => {
    logMessage(`AI segmentation degraded to rule cues: ${reason}`, 'warning');
    return {
      cues,
      tier,
      totalWindows: plannedWindows,
      degradedWindows: plannedWindows,
      degraded: true,
    };
  };

  if (cues.length === 0) {
    return { cues, tier, totalWindows: 0, degradedWindows: 0, degraded: false };
  }

  const translator =
    TRANSLATOR_MAP[provider?.type as keyof typeof TRANSLATOR_MAP];
  if (!provider?.isAi || !translator) {
    return fallbackOutcome(
      `provider ${provider?.name ?? '(none)'} is not an AI provider`,
    );
  }

  // Refine-specific provider overrides: segmentation output is tag-inserted plain text, so disable JSON/structured mode.
  const segProvider = {
    ...provider,
    systemPrompt: buildSegmentationSystemPrompt(limits),
    useJsonMode: false,
    structuredOutput: 'disabled' as const,
  };
  const sourceLanguage = String(formData?.sourceLanguage ?? 'auto');
  const targetLanguage = String(formData?.targetLanguage ?? 'auto');

  // Windowing (Tier 'word' by words, Tier 'segment' by cue boundaries).
  const wordWindows = tier === 'word' ? splitWordsIntoWindows(words!) : [];
  const cueRanges =
    tier === 'segment'
      ? splitCuesIntoWindows(cues, {
          preserveGapMs:
            formData.preserveSpeechPauses === true
              ? (cueOptions?.maxGapSeconds ?? 0.5) * 1000
              : Number.POSITIVE_INFINITY,
        })
      : [];
  const totalWindows = tier === 'word' ? wordWindows.length : cueRanges.length;
  plannedWindows = totalWindows;
  if (totalWindows === 0) {
    return { cues, tier, totalWindows: 0, degradedWindows: 0, degraded: false };
  }

  let degradedWindows = 0;
  let requestFailures = 0;
  let completed = 0;
  /** Configuration errors (missing key, etc.): no point retrying remaining windows, degrade the whole stage. */
  let fatalError: Error | null = null;
  let acceptingActivity = true;
  const active = new Map<number, ActivityUnit>();
  const publish = () => {
    if (!acceptingActivity || signal?.aborted) return;
    onActivity?.({
      phase: 'segmenting',
      completed,
      total: totalWindows,
      unit: 'batches',
      units: [...active.values()],
    });
  };
  const unitState = (
    index: number,
    phase: ActivityUnit['phase'],
    extra: Partial<ActivityUnit> = {},
  ) => {
    const id = index + 1;
    active.set(id, { id, phase, startedAt: Date.now(), ...extra });
    publish();
  };
  publish();

  /** Single window: LLM tag insertion → validation (≤2 feedback rounds) → alignment. null = window degraded. */
  const processWindow = async (index: number): Promise<AlignedCue[] | null> => {
    const windowWords = tier === 'word' ? wordWindows[index] : undefined;
    const range = tier === 'segment' ? cueRanges[index] : undefined;
    const text =
      tier === 'word'
        ? buildWindowText(windowWords!)
        : buildCueWindowText(cues, range);
    if (!text.trim()) return [];

    const label = `AI segmentation window ${index + 1}/${totalWindows}`;
    const totalRounds = MAX_FEEDBACK_ROUNDS + 1;
    /**
     * Best attempt so far (see compareValidations for ranking rules). Retry round outputs
     * may be worse than the initial round (corrupted text, truncation, request failure),
     * so keep the "best" rather than the "last"—one regression should not discard an
     * already usable answer (#507).
     */
    let best: SegmentationAttempt | null = null;
    const seenResponses = new Set<string>();
    let rounds = 0;
    let slowestRequestMs = 0;
    let userPrompt = buildSegmentationUserPrompt(text);

    for (let round = 0; round < totalRounds; round += 1) {
      throwIfSignalCancelled(signal);
      // When a usable answer is already in hand, this round is only a refinement:
      // tighter timeout and no transport-level retries (keep the existing answer on failure).
      // Initial rounds and rounds rescuing damaged text use the relaxed timeout, and
      // transient errors (429/5xx) still benefit from SDK backoff retries.
      const improving = best?.validation.contentOk === true;
      const requestLimits = improving
        ? {
            timeoutMs: Math.min(
              REQUEST_TIMEOUT_MS,
              Math.max(MIN_IMPROVEMENT_TIMEOUT_MS, 2 * slowestRequestMs),
            ),
            maxRetries: 0,
          }
        : { timeoutMs: REQUEST_TIMEOUT_MS };
      const requestStartedAt = Date.now();
      unitState(index, round ? 'retrying' : 'requesting', {
        requestStartedAt,
        ...(round
          ? {
              retry: round,
              maxRetries: MAX_FEEDBACK_ROUNDS,
              reason: 'validation' as const,
            }
          : {}),
      });
      let response: string;
      try {
        const responseOrigin = await translator(
          userPrompt,
          segProvider,
          sourceLanguage,
          targetLanguage,
          { signal, ...requestLimits },
        );
        response = Array.isArray(responseOrigin)
          ? responseOrigin.join('\n')
          : String(responseOrigin ?? '');
        slowestRequestMs = Math.max(
          slowestRequestMs,
          Date.now() - requestStartedAt,
        );
      } catch (error) {
        // Retry request failed (timeout / network jitter) while a usable answer exists:
        // keep it instead of discarding the whole window or counting it as "service unreachable".
        // Initial-round failures, cancellations, and config errors still propagate to the caller as before.
        const canKeepEarlierAnswer =
          round > 0 &&
          best?.validation.contentOk === true &&
          !signal?.aborted &&
          !isTaskCancelledError(error) &&
          !isConfigurationError(error);
        if (!canKeepEarlierAnswer) throw error;
        logMessage(
          `${label} retry request failed (round ${round + 1}/${totalRounds}), keeping the best earlier answer: ${describeError(error)}`,
          'warning',
        );
        break;
      }
      throwIfSignalCancelled(signal);
      rounds = round + 1;
      unitState(index, 'validating');
      const segments = parseBrSegments(response);
      const validation = validateSegmentation(text, segments, limits);
      if (!best || compareValidations(validation, best.validation) > 0) {
        best = { response, validation };
      }
      if (validation.ok) break;
      logMessage(
        `${label} validation failed (round ${round + 1}/${totalRounds}, contentOk=${validation.contentOk}, similarity ${formatSimilarity(validation)}, lengthViolations ${validation.lengthViolations.length})`,
        'warning',
      );
      // Model repeated the exact same answer: retrying changed nothing (deterministic backend), skip further requests.
      const fingerprint = response.trim();
      if (seenResponses.has(fingerprint)) {
        logMessage(`${label} repeated an earlier answer, no further retries`);
        break;
      }
      seenResponses.add(fingerprint);
      if (round + 1 < totalRounds) {
        // Base feedback on the best attempt rather than the latest one, which may be a regressed garbage output.
        userPrompt = buildSegmentationFeedbackPrompt(
          text,
          best.response,
          best.validation.feedback,
        );
      }
    }

    // Retries exhausted: content still modified → degrade this window; only length exceeded (contentOk) → accept
    // and let physical guards re-split on real word timestamps (design D8 "lenient in, strict out").
    if (!best || !best.validation.contentOk) {
      const detail = best?.validation.feedback.split('\n')[0] ?? 'no answer';
      logMessage(
        `${label} degraded to rule cues: content differs from the original after ${rounds} round(s). ${detail}`,
        'warning',
      );
      return null;
    }
    if (best.validation.tolerated) {
      logMessage(
        `${label} copy drifted from the transcript (similarity ${(best.validation.similarity * 100).toFixed(1)}%, within tolerance); breaks were re-anchored to the original text`,
      );
    }
    if (!best.validation.ok) {
      logMessage(
        `${label} accepted with ${best.validation.lengthViolations.length} over-long segment(s) after ${rounds} round(s); the length guard will re-split them`,
      );
    }

    unitState(index, 'aligning');
    // Align using segments from the validator: model segments on exact match, or original text
    // split at model breakpoints when within tolerance, so subtitle text always comes from the transcript itself.
    const alignSegments = best.validation.alignSegments;
    let aligned: AlignedCue[] | null;
    if (tier === 'word') {
      aligned = alignSegmentsToWords(windowWords!, alignSegments);
    } else {
      const alignedCues = alignSegmentsToCues(cues, alignSegments, range);
      aligned = alignedCues ? alignedCues.map((cue) => ({ cue })) : null;
    }
    if (!aligned) {
      logMessage(
        `${label} degraded to rule cues: the answer could not be aligned to the window`,
        'warning',
      );
    }
    return aligned;
  };

  /** Single-window fallback: for word tier, run rule-based cueing on that window's word indices (same timeline as successful windows, no midpoint splicing); for segment tier, slice cues. */
  const fallbackForWindow = (index: number): AlignedCue[] => {
    if (tier === 'segment') {
      const [from, to] = cueRanges[index];
      return cues.slice(from, to).map((cue) => ({ cue }));
    }
    const windowWords = wordWindows[index];
    if (!windowWords?.length) return [];
    const ruleCues = composeWordCues(wordsToTriples(windowWords), formData);
    // Already composed from real word times; don't attach the entire window to
    // every fallback cue or the guard can duplicate that window on a later cut.
    return ruleCues.map((cue) => ({ cue }));
  };

  const results: AlignedCue[][] = new Array(totalWindows);
  const concurrency = resolveBatchConcurrency(
    provider.batchConcurrency,
    totalWindows,
  );
  const requestIntervalMs =
    Math.max(0, +(provider.requestInterval || 0)) * 1000;

  const startedAt = Date.now();
  logMessage(
    `AI segmentation windows=${totalWindows}, concurrency=${concurrency}, requestInterval=${requestIntervalMs}ms`,
    'info',
  );
  const runWindow = async (index: number) => {
    try {
      const aligned = await processWindow(index);
      if (aligned === null) {
        degradedWindows += 1;
        results[index] = fallbackForWindow(index);
      } else {
        results[index] = aligned;
      }
    } catch (error) {
      if (isTaskCancelledError(error)) throw error;
      throwIfSignalCancelled(signal);
      if (isConfigurationError(error)) {
        fatalError = error instanceof Error ? error : new Error(String(error));
        return;
      }
      requestFailures += 1;
      degradedWindows += 1;
      results[index] = fallbackForWindow(index);
      logMessage(
        `AI segmentation window ${index + 1}/${totalWindows} request failed, degraded to rule cues: ${describeError(error)}`,
        'warning',
      );
    }
    completed += 1;
    active.delete(index + 1);
    publish();
    if (acceptingActivity && !signal?.aborted)
      onProgress?.(completed, totalWindows);
  };
  try {
    // Concurrency and request interval come from provider config, sharing the same scheduler as translation and AI correction.
    await runWithBatchConcurrency({
      total: totalWindows,
      concurrency,
      requestIntervalMs,
      signal,
      shouldStop: () => fatalError !== null,
      onWait: (index, waitUntil) => unitState(index, 'interval', { waitUntil }),
      run: runWindow,
    });
  } finally {
    acceptingActivity = false;
  }
  throwIfSignalCancelled(signal);

  if (fatalError) {
    return fallbackOutcome(
      `configuration error: ${(fatalError as Error).message}`,
    );
  }
  if (requestFailures >= totalWindows) {
    return fallbackOutcome('all windows failed (service unreachable?)');
  }

  onActivity?.({ phase: 'aligning', units: [] });
  const aligned = results.flat().filter(Boolean);
  const guarded = applySegmentationGuards(aligned, {
    cueOptions,
    mergeOptions,
    preserveSpeechPauses: formData.preserveSpeechPauses === true,
  });
  const approxNote = tier === 'segment' ? ', timeline=approximate' : '';
  logMessage(
    `AI segmentation done: tier=${tier}${approxNote}, windows=${totalWindows}, concurrency=${concurrency}, elapsed=${Date.now() - startedAt}ms, degradedWindows=${degradedWindows}, cues ${cues.length} -> ${guarded.length}`,
    'info',
  );
  return {
    cues: guarded,
    tier,
    totalWindows,
    degradedWindows,
    degraded: false,
  };
}
