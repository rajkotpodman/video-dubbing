import type { ActivityObserver, ActivityUnit } from '../../types/taskActivity';
/**
 * Shared batch subtitle correction service (openspec: add-ai-subtitle-refine D7).
 *
 * A single "batch -> LLM -> parse & validate -> retry -> preserve original on partial failure" implementation serves two entry points:
 *  - Proofread workbench "AI Optimize" (ipcProofreadHandlers.batchOptimizeSubtitles) -- protocol
 *    'legacyMap': request/response format, default prompt, and per-item extraction rules match the pre-extraction behavior verbatim
 *    to preserve existing interactions and user-cached custom prompts;
 *  - Pipeline "AI Subtitle Correction" (Pass B, subtitleRefine/correctionRunner) -- protocol
 *    'anchored': echo anchoring ({src,tr}, reusing the translation framework's parse/validation) + batch schema +
 *    single full-batch retry on misalignment + glossary & low-confidence word injection; failed/misaligned entries preserve original text.
 *
 * The service itself does not touch UI/IPC: progress goes via onBatchProgress callback, cancellation via AbortSignal,
 * and it returns { results, cancelled, processedCount } for callers to map to their respective response shapes.
 *
 * Batch concurrency (batchConcurrency) and request interval (requestInterval) come from provider,
 * sharing runWithBatchConcurrency with translation and AI segmentation; defaults to sequential when unconfigured.
 */

import { logMessage } from './storeManager';
import {
  isTaskCancelledError,
  throwIfSignalCancelled,
  waitForTaskDelay,
} from './taskContext';
import type {
  Provider,
  Subtitle,
  TranslatorFunction,
} from '../translate/types';
import { parseAIAnchoredTranslationResponse } from '../translate/utils/aiResponseParser';
import { validateAnchoredBatch } from '../translate/utils/alignment';
import { BATCH_SCHEMA_MAX_PROPERTIES } from '../translate/constants/schema';
import {
  resolveBatchConcurrency,
  runWithBatchConcurrency,
} from '../translate/utils/batchConcurrency';
import {
  buildGlossaryPromptBlock,
  describeGlossaryContext,
  injectGlossaryPromptBlock,
  matchGlossaryEntries,
  selectGlossaryPromptEntries,
} from '../glossary/core';
import {
  getTaskGlossaryResolution,
  logGlossaryConflicts,
  logGlossaryMatches,
} from './glossaryManager';
import { filterSuspectWordsForBatch } from './subtitleRefine/wordSources';

export interface CorrectionItem {
  id: string;
  /** Caller-defined sequence number (proofread UI positioning), passed back as-is by the service. */
  index?: number;
  source: string;
  /** Pre-optimization text (translation mode = current translation; transcript mode = source text itself). */
  target?: string;
}

export type CorrectionProtocol = 'legacyMap' | 'anchored';

export interface CorrectionItemOutcome {
  id: string;
  index?: number;
  source: string;
  originalTarget: string;
  /** Final text: success = corrected result; skipped/error = original text (preserves original semantics). */
  corrected: string;
  status: 'success' | 'error' | 'skipped';
  error?: string;
}

export interface CorrectionParams {
  onActivity?: ActivityObserver;
  projectId?: string;
  items: CorrectionItem[];
  provider: Provider;
  translator: TranslatorFunction;
  mode: 'transcript' | 'translation';
  protocol: CorrectionProtocol;
  sourceLanguage: string;
  targetLanguage: string;
  /** legacyMap: user custom prompt template ({{sourceLanguage}}/{{targetLanguage}} variables). */
  customPrompt?: string;
  batchSize?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  useGlossary?: boolean;
  /** Glossaries selected for this task; undefined = fall back to all enabled glossaries. */
  glossaryIds?: string[];
  /** Scene label for glossary conflict/match logs (e.g., "Proofread Batch AI Optimization" / "AI Subtitle Correction"). */
  glossaryLabel?: string;
  /** anchored: low-confidence word annotations (words with Whisper token p below threshold, to assist targeted fixes). */
  suspectWords?: string[];
  fillerPolicy?: 'remove-hesitations' | 'preserve';
  onResult?: (result: CorrectionItemOutcome) => void;
  /**
   * Invoked before each batch starts and after it completes; processedCount is the completed count (monotonically non-decreasing even under concurrency),
   * and equals totalCount on the final callback after completion.
   */
  onBatchProgress?: (info: {
    processedCount: number;
    totalCount: number;
    currentBatch: number;
    totalBatches: number;
  }) => void;
}

export interface CorrectionRunResult {
  results: CorrectionItemOutcome[];
  cancelled: boolean;
  processedCount: number;
}

/** Default prompt for proofread batch optimization (migrated verbatim from ipcProofreadHandlers, behavior unchanged). */
const LEGACY_DEFAULT_BATCH_PROMPT = `You are a professional subtitle translator and proofreader. Optimize the following subtitle translations.

For each subtitle, improve the translation to:
1. More accurately convey the original meaning
2. Use natural and fluent expressions
3. Be appropriate for subtitle display (concise but complete)
4. Maintain the original tone and style

Input format: JSON object with subtitle IDs as keys and {source, target} as values
Output format: JSON object with the same IDs and optimized translations as values

IMPORTANT: You MUST return a valid JSON object. Do NOT include any text before or after the JSON. Only output the JSON object.`;

/** System prompt for anchored correction (constraints inspired by VideoCaptioner optimize prompt: fix errors while preserving meaning). */
const ANCHORED_CORRECTION_SYSTEM_PROMPT = `You are a professional subtitle proofreader for speech-recognition transcripts.

<rules>
1. Fix misrecognized words and homophones based on context
2. Remove hesitation filler words (um, uh, \u5443, \u55ef, \u554a) and non-verbal markers
3. Normalize punctuation and capitalization; write math formulas and code snippets properly
4. Preserve the original wording, structure and language; do NOT paraphrase, translate, merge or split entries
5. If an entry needs no fix, return it unchanged
</rules>

Output format: return ONLY a valid JSON object. Keys must be exactly the input subtitle IDs. Each value is an object {"src": <exact copy of the input text>, "tr": <the corrected text>}. No markdown, no explanations.`;

function anchoredCorrectionPrompt(
  policy: CorrectionParams['fillerPolicy'],
): string {
  if (!policy) return ANCHORED_CORRECTION_SYSTEM_PROMPT;
  const instruction =
    policy === 'preserve'
      ? 'Preserve all interjections, hesitation words, repetitions and non-verbal markers that express emotion, hesitation, emphasis or character voice; do not remove them for concision'
      : 'Remove only semantically empty hesitation fillers (um, uh, \u5443, \u55ef, \u554a, \u5c31\u662f) when context confirms they are speech disfluencies. Preserve meaningful agreement, answers, emotional interjections, emphasis and technical terminology; do not delete words by a simple word list';
  return ANCHORED_CORRECTION_SYSTEM_PROMPT.replace(
    'Remove hesitation filler words (um, uh, \u5443, \u55ef, \u554a) and non-verbal markers',
    instruction,
  );
}

/** anchored batch schema: isomorphic to makeBatchSchema ({src,tr}), with correction-specific descriptions. */
function makeCorrectionSchema(ids: string[]): Record<string, unknown> {
  const valueSchema = {
    type: 'object',
    properties: {
      src: {
        type: 'string',
        description:
          'Verbatim copy of this subtitle entry\'s input source text; do not modify',
      },
      tr: {
        type: 'string',
        description:
          'Corrected text for this subtitle entry (same as original if no fix is needed)',
      },
    },
    required: ['src', 'tr'],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: Object.fromEntries(ids.map((id) => [id, valueSchema])),
    required: [...ids],
    additionalProperties: false,
  };
}

/** legacyMap response parser (migrated verbatim from ipcProofreadHandlers.parseOptimizationResponse). */
export function parseOptimizationResponse(
  response: string,
): Record<string, any> | null {
  const cleanResponse = response
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim();

  try {
    return JSON.parse(cleanResponse);
  } catch {}

  const jsonMatch = cleanResponse.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1].trim());
    } catch {}
  }

  const objectMatch = cleanResponse.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {
      try {
        const { jsonrepair } = require('jsonrepair');
        const repaired = jsonrepair(objectMatch[0]);
        return JSON.parse(repaired);
      } catch {}
    }
  }

  return null;
}

/** Low-confidence word prompt block (anchored): deduplicated and capped to avoid bloating the prompt. */
function buildSuspectWordsBlock(suspectWords?: string[]): string {
  const unique = Array.from(
    new Set((suspectWords ?? []).map((w) => w.trim()).filter(Boolean)),
  ).slice(0, 40);
  if (unique.length === 0) return '';
  return `\n\nThe following words were transcribed with LOW confidence and are likely misrecognized — pay special attention to them: ${unique.join(', ')}`;
}

export async function runSubtitleCorrection(
  params: CorrectionParams,
): Promise<CorrectionRunResult> {
  const {
    items,
    provider,
    translator,
    mode,
    protocol,
    sourceLanguage,
    targetLanguage,
    customPrompt,
    signal,
    onBatchProgress,
  } = params;
  const batchSize = Math.max(
    1,
    Math.min(Math.floor(params.batchSize || 5), BATCH_SCHEMA_MAX_PROPERTIES),
  );
  const maxRetries = Math.max(0, params.maxRetries ?? 2);
  const echoEnabled = provider.echoAnchoring !== false;
  const glossaryLabel = params.glossaryLabel || 'Subtitle Correction';
  const glossaryContext = describeGlossaryContext(
    glossaryLabel,
    params.glossaryIds,
  );

  // Glossary: caller decides whether to enable (proofread workbench translation mode only; pipeline correction always enabled).
  let glossaryEntries: Parameters<typeof matchGlossaryEntries>[0] = [];
  if (params.useGlossary) {
    const resolution = getTaskGlossaryResolution(
      params.glossaryIds,
      params.projectId,
    );
    if (resolution) {
      logGlossaryConflicts(resolution.conflicts, glossaryContext);
      glossaryEntries = resolution.entries;
    }
  }

  // Glossary reference for anchored (transcript correction): **inject canonical source spellings only, without translations**.
  // The translation glossary block (buildGlossaryPromptBlock) instructs the model to "use the specified translation",
  // which would rewrite source text into target language during correction (found in review). Correction only needs
  // accurate spelling of proper nouns, without per-batch literal matching—misheard variants (e.g. "Kubernetis")
  // would not literally match "Kubernetes", so a full reference list (capped & deduplicated) lets the model recognize near-homophone errors.
  const correctionTerms =
    protocol === 'anchored'
      ? Array.from(
          new Set(
            glossaryEntries
              .map((entry) => String(entry.source ?? '').trim())
              .filter(Boolean),
          ),
        ).slice(0, 50)
      : [];
  const correctionTermsBlock = correctionTerms.length
    ? `# Reference terminology (canonical spellings)
Proper nouns that may appear in this content. If an entry contains a misrecognized variant of one of these, correct it to the EXACT spelling listed below. Keep each subtitle in its original language — these are canonical spellings, NOT translations:
${correctionTerms.map((term) => `- ${term}`).join('\n')}`
    : '';
  if (correctionTerms.length > 0) {
    logMessage(
      `${glossaryContext}: injected ${correctionTerms.length} canonical source terms (without translations)`,
      'info',
    );
  }

  const totalBatches = Math.ceil(items.length / batchSize);
  let processedCount = 0;
  let cancelled = false;

  // Batch concurrency and request interval come from provider settings, consistent with translation and AI segmentation
  // (resolveBatchConcurrency handles parsing, default 1, and cap 10). Batches complete independently and
  // results are placed by batch index so completion order does not affect output order.
  const concurrency = resolveBatchConcurrency(
    provider.batchConcurrency,
    totalBatches,
  );
  const requestIntervalMs =
    Math.max(0, Number(provider.requestInterval) || 0) * 1000;
  const batchOutcomes: CorrectionItemOutcome[][] = new Array(totalBatches);

  // In-flight batches: multiple shown concurrently when parallel, removed as each completes (same as before when sequential).
  const active = new Map<number, ActivityUnit>();
  const publish = () => {
    if (signal?.aborted) return;
    params.onActivity?.({
      phase: 'correcting',
      completed: processedCount,
      total: items.length,
      unit: 'cues',
      units: [...active.values()],
    });
  };
  const unitState = (
    batchNumber: number,
    phase: ActivityUnit['phase'],
    extra: Partial<ActivityUnit> = {},
  ) => {
    active.set(batchNumber, {
      id: batchNumber,
      phase,
      startedAt: Date.now(),
      ...extra,
    });
    publish();
  };
  const reportProgress = (currentBatch: number) =>
    onBatchProgress?.({
      processedCount,
      totalCount: items.length,
      currentBatch,
      totalBatches,
    });

  const processBatch = async (batchIndex: number): Promise<void> => {
    const batch = items.slice(
      batchIndex * batchSize,
      (batchIndex + 1) * batchSize,
    );
    const currentBatch = batchIndex + 1;
    const batchResults: CorrectionItemOutcome[] = [];
    batchOutcomes[batchIndex] = batchResults;

    const pushOutcome = (
      item: CorrectionItem,
      corrected: string,
      status: CorrectionItemOutcome['status'],
      error?: string,
    ) => {
      const result: CorrectionItemOutcome = {
        id: item.id,
        index: item.index,
        source: item.source,
        originalTarget: item.target ?? '',
        corrected,
        status,
        ...(error ? { error } : {}),
      };
      batchResults.push(result);
      params.onResult?.(result);
    };

    reportProgress(currentBatch);

    // Per-batch glossary matching is used only for legacyMap (proofread translation optimization: source->target mapping semantics);
    // anchored correction uses the precomputed "canonical source spellings" reference block above.
    let glossaryBlock = '';
    if (protocol === 'legacyMap') {
      const glossaryMatches = matchGlossaryEntries(
        glossaryEntries,
        batch.map((item) => item.source),
      );
      const glossarySelection = selectGlossaryPromptEntries(glossaryMatches);
      glossaryBlock = buildGlossaryPromptBlock(glossarySelection.included);
      logGlossaryMatches(
        glossarySelection.included,
        describeGlossaryContext(
          `${glossaryLabel} ${currentBatch}/${totalBatches}`,
          params.glossaryIds,
        ),
        glossarySelection.omittedCount,
      );
    }

    const activity = (
      phase: ActivityUnit['phase'],
      extra: Partial<ActivityUnit> = {},
    ) => unitState(currentBatch, phase, extra);
    let retryCount = 0;
    let batchDone = false;
    // anchored: full-batch retry for widespread misalignment is independent of maxRetries (aligned with translation framework D7).
    let alignmentRetryUsed = false;

    while (!batchDone && retryCount <= maxRetries) {
      activity(alignmentRetryUsed && !retryCount ? 'retrying' : 'requesting', {
        requestStartedAt: Date.now(),
        ...(retryCount
          ? { retry: retryCount, maxRetries, reason: 'request' as const }
          : alignmentRetryUsed
            ? { retry: 1, maxRetries: 1, reason: 'validation' as const }
            : {}),
      });
      if (signal?.aborted) {
        cancelled = true;
        return;
      }
      try {
        if (protocol === 'legacyMap') {
          // ---- Existing proofread workbench protocol (behavior preserved) ----
          const batchInput: Record<string, { source: string; target: string }> =
            {};
          batch.forEach((item) => {
            batchInput[item.id] = {
              source: item.source,
              target: item.target || '',
            };
          });

          let optimizePrompt =
            customPrompt ||
            (mode === 'transcript'
              ? 'Correct transcription errors and punctuation in these {{sourceLanguage}} subtitles. Preserve meaning and wording. Do not translate. Return ONLY a JSON object with subtitle IDs as keys and corrected text as values.'
              : LEGACY_DEFAULT_BATCH_PROMPT);
          optimizePrompt = optimizePrompt
            .replace(/\{\{sourceLanguage\}\}/g, sourceLanguage)
            .replace(/\{\{targetLanguage\}\}/g, targetLanguage);
          const fullPrompt = `${optimizePrompt}\n\nSubtitles to optimize:\n${JSON.stringify(batchInput, null, 2)}`;

          const legacyProvider = {
            ...provider,
            systemPrompt: injectGlossaryPromptBlock(
              'You are a professional subtitle optimizer. Output ONLY valid JSON. No explanations, no markdown, just the JSON object.',
              glossaryBlock,
            ),
            useJsonMode: true,
            structuredOutput: 'disabled' as const,
          };

          logMessage(
            `Correction batch ${currentBatch}/${totalBatches} attempt ${retryCount + 1}/${maxRetries + 1} (legacyMap, ${mode})`,
            'info',
          );
          const response = await translator(
            fullPrompt,
            legacyProvider,
            sourceLanguage,
            targetLanguage,
            { signal },
          );
          throwIfSignalCancelled(signal);
          const responseText = Array.isArray(response)
            ? response.join('\n')
            : response;
          logMessage(
            `Correction batch ${currentBatch} response: ${responseText}`,
            'info',
          );

          const parsedResponse = parseOptimizationResponse(responseText ?? '');
          if (
            !parsedResponse ||
            typeof parsedResponse !== 'object' ||
            Array.isArray(parsedResponse)
          ) {
            throw new Error('Failed to parse AI response');
          }
          batch.forEach((item) => {
            const optimized = Object.prototype.hasOwnProperty.call(
              parsedResponse,
              item.id,
            )
              ? parsedResponse[item.id]
              : undefined;
            const text =
              typeof optimized === 'string'
                ? optimized
                : typeof optimized?.target === 'string'
                  ? optimized.target
                  : typeof optimized?.translation === 'string'
                    ? optimized.translation
                    : undefined;
            if (text?.trim()) {
              pushOutcome(item, text.trim(), 'success');
            } else {
              pushOutcome(
                item,
                item.target ?? '',
                'skipped',
                'Response did not contain valid non-empty subtitle text',
              );
            }
          });
          processedCount += batch.length;
          batchDone = true;
        } else {
          // ---- anchored protocol (pipeline Pass B): echo anchoring + schema + full-batch misalignment retry ----
          const batchJson: Record<string, string> = {};
          batch.forEach((item) => {
            batchJson[item.id] = item.source;
          });
          let userPrompt = `Proofread the following ASR subtitle entries. Return the same JSON keys with {"src": exact original, "tr": corrected text}:\n${JSON.stringify(batchJson, null, 2)}${buildSuspectWordsBlock(
            filterSuspectWordsForBatch(
              params.suspectWords,
              batch.map((item) => item.source),
            ),
          )}`;
          if (alignmentRetryUsed || retryCount > 0) {
            userPrompt +=
              '\n\nYour previous response was misaligned or unparsable. Return ONLY a JSON object whose keys exactly match the input IDs; each value must be {"src": exact copy of that entry\'s original text, "tr": corrected text}. Do NOT merge or split entries.';
          }

          const anchoredProvider = {
            ...provider,
            systemPrompt: injectGlossaryPromptBlock(
              anchoredCorrectionPrompt(params.fillerPolicy),
              correctionTermsBlock,
            ),
            useJsonMode: provider.useJsonMode !== false,
          };
          const schema = makeCorrectionSchema(batch.map((item) => item.id));

          logMessage(
            `Correction batch ${currentBatch}/${totalBatches} attempt ${retryCount + 1}/${maxRetries + 1} (anchored)`,
            'info',
          );
          const response = await translator(
            userPrompt,
            anchoredProvider,
            sourceLanguage,
            targetLanguage,
            { signal, responseJsonSchema: schema },
          );
          throwIfSignalCancelled(signal);
          const responseText = Array.isArray(response)
            ? response.join('\n')
            : String(response ?? '');

          let parsed;
          try {
            parsed = parseAIAnchoredTranslationResponse(responseText);
          } catch (parseError) {
            logMessage(
              `Correction batch ${currentBatch} parse failed: ${
                parseError instanceof Error
                  ? parseError.message
                  : String(parseError)
              }`,
              'warning',
            );
            parsed = {};
          }

          const asSubtitles: Subtitle[] = batch.map((item) => ({
            id: item.id,
            startEndTime: '',
            content: [item.source],
          }));
          const validation = validateAnchoredBatch(
            parsed,
            asSubtitles,
            echoEnabled,
          );

          // Widespread misalignment (>1/3) -> retry the entire batch once (does not consume maxRetries).
          if (
            validation.flagged.length > Math.ceil(batch.length / 3) &&
            !alignmentRetryUsed
          ) {
            activity('retrying', {
              retry: 1,
              maxRetries: 1,
              reason: 'validation',
              requestStartedAt: Date.now(),
            });
            alignmentRetryUsed = true;
            logMessage(
              `Correction batch ${currentBatch} misaligned ${validation.flagged.length}/${batch.length}, full-batch retry once`,
              'warning',
            );
            continue;
          }

          batch.forEach((item) => {
            const accepted = validation.accepted[item.id];
            if (accepted !== undefined && accepted.trim()) {
              pushOutcome(item, accepted, 'success');
            } else {
              // Misaligned/empty entries preserve original text (spec: preserve original on failure, no targeted rewrite).
              pushOutcome(
                item,
                item.source,
                'skipped',
                'Anchor validation failed; kept original text',
              );
            }
          });
          processedCount += batch.length;
          batchDone = true;
        }
      } catch (error) {
        if (isTaskCancelledError(error) || signal?.aborted) {
          cancelled = true;
          return;
        }
        retryCount += 1;
        if (retryCount <= maxRetries) {
          logMessage(
            `Correction batch ${currentBatch} failed, retry ${retryCount}/${maxRetries}: ${error}`,
            'warning',
          );
          try {
            activity('interval', {
              retry: retryCount,
              maxRetries,
              reason: 'request',
              waitUntil: Date.now() + 1000 * retryCount,
            });
            await waitForTaskDelay(1000 * retryCount, signal);
          } catch (delayError) {
            if (isTaskCancelledError(delayError)) {
              cancelled = true;
              return;
            }
            throw delayError;
          }
        } else {
          logMessage(
            `Correction batch ${currentBatch} failed after ${maxRetries} retries: ${error}`,
            'error',
          );
          batch.forEach((item) => {
            pushOutcome(
              item,
              protocol === 'anchored' ? item.source : (item.target ?? ''),
              'error',
              String(error),
            );
          });
          processedCount += batch.length;
          batchDone = true;
        }
      }
    }
    active.delete(currentBatch);
    publish();
    reportProgress(currentBatch);
  };

  if (totalBatches > 0) {
    logMessage(
      `Correction batches=${totalBatches}, concurrency=${concurrency}, requestInterval=${requestIntervalMs}ms`,
      'info',
    );
  }
  try {
    await runWithBatchConcurrency({
      total: totalBatches,
      concurrency,
      requestIntervalMs,
      signal,
      shouldStop: () => cancelled,
      onWait: (index, waitUntil) =>
        unitState(index + 1, 'interval', { waitUntil }),
      run: processBatch,
    });
  } catch (error) {
    // Scheduler cancelled while waiting for request interval or dispatching next batch:
    // just like in-batch cancellation, return results from completed batches as cancelled instead of throwing.
    if (!isTaskCancelledError(error) && !signal?.aborted) throw error;
    cancelled = true;
  }

  const results: CorrectionItemOutcome[] = [];
  for (const batchResults of batchOutcomes) {
    if (batchResults) results.push(...batchResults);
  }
  return { results, cancelled, processedCount };
}
