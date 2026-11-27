import { TranslationActivity } from '../utils/translationActivity';
import type { ActivityUnit } from '../../../types/taskActivity';
import {
  TranslationConfig,
  TranslationResult,
  Subtitle,
  TranslatorFunction,
} from '../types';
import { DEFAULT_BATCH_SIZE } from '../constants';
import { renderTemplate, supportedLanguage } from '../../helpers/utils';
import { logMessage, store } from '../../helpers/storeManager';
import { defaultSystemPrompt, defaultUserPrompt } from '../../../types';
import { isConfigurationError } from '../utils/error';
import { ProviderFallbackExhaustedError } from './providerFallback';
import {
  throwIfTaskCancelled,
  isTaskCancelledError,
  throwIfSignalCancelled,
  waitForTaskDelay,
} from '../../helpers/taskContext';
import {
  parseAIAnchoredTranslationResponse,
  type AnchoredTranslationResponse,
} from '../utils/aiResponseParser';
import {
  buildRepairRequest,
  exceedsOneThird,
  validateAnchoredBatch,
  REPAIR_MAX_ATTEMPTS,
} from '../utils/alignment';
import {
  isExactSourceCopyCandidate,
  isLikelyUntranslated,
} from '../utils/untranslated';
import {
  BATCH_SCHEMA_MAX_PROPERTIES,
  makeBatchSchema,
} from '../constants/schema';
import {
  createTranslationBatches,
  normalizeBatchSize,
  resolveBatchConcurrency,
  runTranslationBatchesInOrder,
  type TranslationBatch,
} from '../utils/batchConcurrency';
import {
  buildGlossaryPromptBlock,
  buildSummaryPromptBlock,
  matchGlossaryEntries,
  renderTranslationSystemPrompt,
  selectGlossaryPromptEntries,
} from '../../glossary/core';
import { logGlossaryMatches } from '../../helpers/glossaryManager';
import { getCustomLanguageName } from '../../../types/language';

function getLanguageName(code: string): string {
  // Clarify Simplified vs. Traditional Chinese to the AI for Chinese targets to prevent mixed scripts caused by "Chinese" ambiguity (issue #332).
  // The UI still displays "Chinese", while the prompt uses "Simplified Chinese" / "Traditional Chinese" to stabilize output glyphs.
  const normalized = (code || '').toLowerCase();
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-hans'
  ) {
    return 'Simplified Chinese';
  }
  if (
    normalized === 'zh-hant' ||
    normalized === 'zh-tw' ||
    normalized === 'zh-hk'
  ) {
    return 'Traditional Chinese';
  }
  const customName = getCustomLanguageName(
    code,
    store.get('settings')?.customLanguages,
  );
  if (customName) return customName;
  const lang = supportedLanguage.find((l) => l.value === code);
  return lang?.name || code;
}

interface RepairEntryParams {
  subtitle: Subtitle;
  batch: Subtitle[];
  accepted: Record<string, string>;
  translator: TranslationConfig['translator'];
  translationConfig: Record<string, any>;
  sourceLanguage: string;
  targetLanguage: string;
  targetLanguageName: string;
  rejectExactSourceCopy?: boolean;
  onAttempt?: (attempt: number) => void;
  signal?: AbortSignal;
}

/**
 * Single-entry targeted repair translation (design D7): request construction is in alignment.buildRepairRequest;
 * this function handles execution and retries (up to REPAIR_MAX_ATTEMPTS attempts).
 */
async function repairSubtitleEntry(
  params: RepairEntryParams,
): Promise<string | undefined> {
  const { subtitle, batch, accepted, targetLanguageName } = params;
  const sourceText = subtitle.content.join('\n');
  const { prompt: repairPrompt, schema: repairSchema } = buildRepairRequest(
    subtitle,
    batch,
    accepted,
    targetLanguageName,
  );

  for (let attempt = 0; attempt < REPAIR_MAX_ATTEMPTS; attempt++) {
    throwIfTaskCancelled();
    try {
      const attemptPrompt =
        attempt === 0
          ? repairPrompt
          : `${repairPrompt}\n\nThe previous result was still empty, invalid, or repeated the source text verbatim. Please actually translate the target sentence before returning.`;
      params.onAttempt?.(attempt);
      const responseOrigin = await params.translator(
        attemptPrompt,
        params.translationConfig,
        params.sourceLanguage,
        params.targetLanguage,
        { signal: params.signal, responseJsonSchema: repairSchema },
      );
      throwIfSignalCancelled(params.signal);
      const responseText = Array.isArray(responseOrigin)
        ? responseOrigin.join('\n')
        : responseOrigin;
      const parsed = parseAIAnchoredTranslationResponse(responseText ?? '');
      const translation = parsed[subtitle.id]?.translation?.trim();
      if (!translation) continue;
      if (
        isLikelyUntranslated(
          sourceText,
          translation,
          params.sourceLanguage,
          params.targetLanguage,
        ) ||
        (params.rejectExactSourceCopy &&
          isExactSourceCopyCandidate(
            sourceText,
            translation,
            params.sourceLanguage,
            params.targetLanguage,
          ))
      ) {
        logMessage(
          `Targeted repair entry ${subtitle.id} attempt ${attempt + 1}/${REPAIR_MAX_ATTEMPTS} still appears to return source text, retrying`,
          'warning',
        );
        continue;
      }
      return translation;
    } catch (error) {
      if (isTaskCancelledError(error)) throw error;
      throwIfSignalCancelled(params.signal);
      if (error instanceof ProviderFallbackExhaustedError) throw error;
      if (isConfigurationError(error)) throw error;
      logMessage(
        `Targeted repair entry ${subtitle.id} attempt ${attempt + 1}/${REPAIR_MAX_ATTEMPTS} failed: ${error.message}`,
        'warning',
      );
    }
  }
  return undefined;
}

export async function handleAIBatchTranslation(
  subtitles: Subtitle[],
  config: TranslationConfig,
  batchSize: number = DEFAULT_BATCH_SIZE.AI,
  onProgress?: (progress: number) => void,
  onTranslationResult?: (results: TranslationResult[]) => Promise<void>,
  maxRetries: number = 0,
): Promise<TranslationResult[]> {
  const { provider, sourceLanguage, targetLanguage, translator } = config;

  const sourceLanguageName = getLanguageName(sourceLanguage);
  const targetLanguageName = getLanguageName(targetLanguage);
  const summaryText = String(config.episodeSummary || '').trim();
  const summaryBlock = buildSummaryPromptBlock(summaryText);
  if (summaryText) {
    logMessage(
      `Episode summary injected into translation prompt (${summaryText.length} chars)`,
      'info',
    );
  } else if (config.summarySkipReason) {
    logMessage(
      `No summary for this file (reason: ${config.summarySkipReason}); translation prompt will not include a summary`,
      'info',
    );
  }
  // Echo anchoring enabled by default (design D4): the model echoes the source text per entry to detect merge/shift misalignment.
  const echoEnabled = provider.echoAnchoring !== false;
  const requestedBatchSize = normalizeBatchSize(
    batchSize,
    DEFAULT_BATCH_SIZE.AI,
  );
  // Schema property count cap protection (design D8): automatically splits larger batches to avoid provider schema complexity limits.
  const normalizedBatchSize = Math.min(
    requestedBatchSize,
    BATCH_SCHEMA_MAX_PROPERTIES,
  );
  if (normalizedBatchSize < requestedBatchSize) {
    logMessage(
      `Batch size ${requestedBatchSize} exceeds schema limit, automatically reduced to ${normalizedBatchSize}`,
      'warning',
    );
  }
  const batches = createTranslationBatches(subtitles, normalizedBatchSize);
  const totalBatches = batches.length;
  const activity = new TranslationActivity(
    totalBatches,
    config.onActivity,
    config.signal,
  );
  const batchConcurrency = resolveBatchConcurrency(
    provider.batchConcurrency,
    totalBatches,
  );

  logMessage(
    `Starting AI batch translation: ${subtitles.length} subtitles total, ${totalBatches} batches, ${normalizedBatchSize} per batch, concurrency ${batchConcurrency}`,
    'info',
  );

  const requestInterval = +(provider.requestInterval || 0) * 1000;

  const processBatch = async (
    translationBatch: TranslationBatch,
  ): Promise<TranslationResult[]> => {
    throwIfTaskCancelled();
    const batch = translationBatch.subtitles;
    const currentBatchIndex = translationBatch.displayIndex;
    let retryCount = 0;
    let batchSuccess = false;
    let batchResults: TranslationResult[] = [];
    let requestDetail: Omit<ActivityUnit, 'id' | 'startedAt'> = {
      phase: 'requesting',
    };
    const fallbackTranslator: TranslatorFunction = async (
      text,
      requestConfig,
      from,
      to,
      options,
    ) => {
      const requesting = () =>
        activity.update(currentBatchIndex, {
          ...requestDetail,
          requestStartedAt: Date.now(),
        });
      if (!config.fallbackRunner?.hasFallbacks) {
        requesting();
        return translator(text, requestConfig, from, to, options);
      }
      return config.fallbackRunner.run(
        (activeProvider, activeTranslator) => {
          requesting();
          return activeTranslator(
            text,
            {
              ...requestConfig,
              ...activeProvider,
              // Keep the glossary/system prompt generated for the current batch while using credentials and model from the fallback instance.
              ...(requestConfig?.systemPrompt && {
                systemPrompt: requestConfig.systemPrompt,
              }),
            },
            from,
            to,
            options,
          );
        },
        () => activity.update(currentBatchIndex, { phase: 'queued' }),
      );
    };

    logMessage(
      `Processing batch ${currentBatchIndex}/${totalBatches}, containing ${batch.length} subtitles`,
      'info',
    );

    const glossaryMatches = matchGlossaryEntries(
      config.glossaryEntries || [],
      batch.map((item) => item.content.join('\n')),
    );
    const glossarySelection = selectGlossaryPromptEntries(glossaryMatches);
    const glossaryBlock = buildGlossaryPromptBlock(glossarySelection.included);
    logGlossaryMatches(
      glossarySelection.included,
      `AI translation batch ${currentBatchIndex}/${totalBatches}${
        config.glossarySourceLabel ? `, ${config.glossarySourceLabel}` : ''
      }`,
      glossarySelection.omittedCount,
    );

    // "Widespread misalignment -> retry entire batch once" is independent of maxRetries (design D7)
    let alignmentRetryUsed = false;

    while (!batchSuccess && retryCount <= maxRetries) {
      throwIfTaskCancelled();
      try {
        let batchJsonContent: Record<string, string> = {};
        batch.forEach((item) => {
          batchJsonContent[item.id] = item.content.join('\n');
        });
        const fullContent = `${JSON.stringify(batchJsonContent, null, 2)}`;
        let translationContent = renderTemplate(
          provider.prompt || defaultUserPrompt,
          {
            sourceLanguage: sourceLanguageName,
            targetLanguage: targetLanguageName,
            content: fullContent,
          },
        );

        if (retryCount > 0 || alignmentRetryUsed) {
          translationContent += echoEnabled
            ? '\n\nThe previous response had misalignment, untranslated text, or could not be parsed. Return only a JSON object: keys must exactly match the input subtitle IDs, and each value must be {"src": ..., "tr": ...}. Note: src must copy the original input text for that ID verbatim (keep the original language, never put the translation there), and tr must be the translation in the target language without copying the source text verbatim; do not merge or split entries, and do not return markdown, explanations, or reasoning.'
            : '\n\nThe previous response had untranslated text or could not be parsed. Return only a JSON object where keys are input subtitle IDs and values are translations in the target language without copying the source text verbatim; do not return markdown, explanations, comments, or reasoning.';
        }

        let systemPrompt = renderTranslationSystemPrompt(
          provider.systemPrompt || defaultSystemPrompt,
          {
            sourceLanguage: sourceLanguageName,
            targetLanguage: targetLanguageName,
            content: fullContent,
          },
          { glossary: glossaryBlock, summary: summaryBlock },
        );
        if (config.subtitleTranslationStyle === 'conversational') {
          systemPrompt +=
            "\n\n<subtitle-style>Use natural, concise spoken dialogue in the target language. Preserve emotional interjections, hesitation, emphasis, humor and each character's tone. Do not flatten emotional speech into formal prose or invent meaning. Required glossary spellings and the output JSON schema take precedence; keep every subtitle ID and its source echo unchanged.</subtitle-style>";
        }

        // Update config while keeping the existing structured output settings
        const translationConfig = {
          ...provider,
          systemPrompt,
          // Preserve existing useJsonMode or structuredOutput configuration
          // If not configured, enable JSON mode by default for backward compatibility
          useJsonMode: provider.useJsonMode !== false,
        };

        // Dynamic batch schema (design D1/D2): json_schema providers lock the key set at the decoding level
        const batchSchema = makeBatchSchema(
          batch.map((item) => item.id),
          { echo: echoEnabled },
        );

        logMessage(
          `AI translate batch ${currentBatchIndex}/${totalBatches} (attempt ${retryCount + 1}/${maxRetries + 1}): \n ${translationContent}`,
          'info',
        );
        if (currentBatchIndex === 1 && retryCount === 0) {
          logMessage(
            `Translation full system prompt (first batch only):\n${systemPrompt}`,
            'info',
          );
        }
        requestDetail = {
          phase: 'requesting',
          retry: retryCount || (alignmentRetryUsed ? 1 : undefined),
          maxRetries: retryCount ? maxRetries : 1,
          reason: retryCount
            ? 'request'
            : alignmentRetryUsed
              ? 'validation'
              : undefined,
        };
        const responseOrigin = await fallbackTranslator(
          translationContent,
          translationConfig,
          sourceLanguage,
          targetLanguage,
          {
            signal: config.signal,
            responseJsonSchema: batchSchema,
            onResponseMeta: config.onResponseMeta,
          },
        );
        throwIfSignalCancelled(config.signal);
        activity.update(currentBatchIndex, { phase: 'validating' });
        const responseText = Array.isArray(responseOrigin)
          ? responseOrigin.join('\n')
          : responseOrigin;
        logMessage(`AI response: \n ${responseText}`, 'info');

        // Treat parse failure as full misalignment: gets one alignment batch retry, then falls back to per-entry repair
        let parsedContent: AnchoredTranslationResponse;
        try {
          parsedContent = parseAIAnchoredTranslationResponse(responseText);
        } catch (parseError) {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} response parsing failed: ${parseError.message}`,
            'warning',
          );
          parsedContent = {};
        }

        const validation = validateAnchoredBatch(
          parsedContent,
          batch,
          echoEnabled,
          { sourceLanguage, targetLanguage },
        );

        if (validation.echoChecked > 0 || validation.untranslated.length > 0) {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} echo validation ${validation.echoChecked}/${batch.length} entries, suspected untranslated ${validation.untranslated.length} entries (promoted by batch evidence ${validation.promotedExactCopies.length}, conservatively passed weak evidence ${validation.weakUntranslated.length}), flagged for repair ${validation.flagged.length} entries`,
            'info',
          );
        }

        // Widespread misalignment (>1/3) -> retry entire batch once (does not consume maxRetries)
        if (
          exceedsOneThird(validation.flagged.length, batch.length) &&
          !alignmentRetryUsed
        ) {
          alignmentRetryUsed = true;
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} misaligned/missing/untranslated ${validation.flagged.length}/${batch.length} entries exceed threshold, retrying entire batch once`,
            'warning',
          );
          continue;
        }

        // Individual misalignment/empty/untranslated -> single-entry targeted repair (design D7)
        if (validation.flagged.length > 0) {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} running targeted repair on ${validation.flagged.length} misaligned/empty/untranslated entries: ${validation.flagged.join(', ')}`,
            'warning',
          );
          for (const flaggedId of validation.flagged) {
            const subtitle = batch.find((item) => item.id === flaggedId);
            if (!subtitle) continue;
            const repaired = await repairSubtitleEntry({
              subtitle,
              batch,
              accepted: validation.accepted,
              translator: fallbackTranslator,
              translationConfig,
              sourceLanguage,
              targetLanguage,
              targetLanguageName,
              rejectExactSourceCopy:
                validation.untranslated.includes(flaggedId),
              signal: config.signal,
              onAttempt: (attempt) => {
                requestDetail = {
                  phase: 'repairing',
                  retry: attempt || undefined,
                  maxRetries: REPAIR_MAX_ATTEMPTS - 1,
                  reason: 'validation',
                };
              },
            });
            activity.update(currentBatchIndex, { phase: 'validating' });
            if (repaired !== undefined) {
              validation.accepted[flaggedId] = repaired;
            } else if (validation.promotedExactCopies.includes(flaggedId)) {
              // Entries promoted by batch evidence are inherently weak evidence. Keep the model's original output when repair is exhausted,
              // avoiding overwriting proper nouns like OpenAI or iPhone that need no translation with a failure placeholder.
              const original = parsedContent[flaggedId]?.translation?.trim();
              if (original) validation.accepted[flaggedId] = original;
            }
          }
        }

        // Entries still failing after repair are marked individually instead of failing the whole batch (design D7)
        const unresolved = batch.filter(
          (subtitle) =>
            subtitle.content.join('\n').trim() &&
            validation.accepted[subtitle.id] === undefined,
        );
        if (unresolved.length > 0) {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} had ${unresolved.length} entries fail repair, marked individually: ${unresolved.map((s) => s.id).join(', ')}`,
            'error',
          );
        }

        batchResults = batch.map((subtitle) => ({
          id: subtitle.id,
          startEndTime: subtitle.startEndTime,
          sourceContent: subtitle.content.join('\n'),
          targetContent:
            validation.accepted[subtitle.id] !== undefined
              ? validation.accepted[subtitle.id]
              : subtitle.content.join('\n'),
          translationStatus:
            validation.accepted[subtitle.id] !== undefined
              ? 'success'
              : 'failed',
          ...(validation.accepted[subtitle.id] === undefined
            ? {
                translationError:
                  'Alignment validation and targeted repair both failed',
              }
            : {}),
        }));

        batchSuccess = true;

        logMessage(
          `Batch ${currentBatchIndex}/${totalBatches} translation completed (echo validated ${validation.echoChecked}, suspected untranslated ${validation.untranslated.length}, repaired ${validation.flagged.length}, failed ${unresolved.length})`,
          'info',
        );
      } catch (error) {
        if (isTaskCancelledError(error)) throw error;
        throwIfSignalCancelled(config.signal);
        if (error instanceof ProviderFallbackExhaustedError) throw error;
        // Check if it is a configuration error; if so, throw immediately without retrying
        if (isConfigurationError(error)) {
          throw new Error(
            `Translation service configuration is incomplete, please check the relevant settings: ${error.message}`,
          );
        }

        retryCount++;
        if (retryCount <= maxRetries) {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} translation failed, retrying ${retryCount}/${maxRetries}: ${error.message}`,
            'warning',
          );
          // Add a brief delay to avoid frequent retries
          activity.update(currentBatchIndex, {
            phase: 'retrying',
            retry: retryCount,
            maxRetries,
            reason: 'request',
            waitUntil: Date.now() + 1000 * retryCount,
          });
          await waitForTaskDelay(1000 * retryCount, config.signal);
        } else {
          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} translation failed after reaching maximum retries (${maxRetries}), skipping batch: ${error.message}`,
            'error',
          );
          // If all retries fail, record failures and continue to the next batch
          batchResults = batch.map((subtitle) => ({
            id: subtitle.id,
            startEndTime: subtitle.startEndTime,
            sourceContent: subtitle.content.join('\n'),
            targetContent: subtitle.content.join('\n'),
            translationStatus: 'failed',
            translationError:
              error instanceof Error ? error.message : String(error),
          }));

          batchSuccess = true; // Mark as completed and continue to the next batch

          logMessage(
            `Batch ${currentBatchIndex}/${totalBatches} marked as failed/completed, continuing to next batch`,
            'warning',
          );
        }
      }
    }

    return batchResults;
  };

  const results = await runTranslationBatchesInOrder({
    activity,
    batches,
    concurrency: batchConcurrency,
    requestIntervalMs: config.fallbackRunner?.hasFallbacks
      ? 0
      : requestInterval,
    totalSubtitles: subtitles.length,
    processBatch,
    onProgress,
    onTranslationResult,
  }).finally(() => activity.close());

  logMessage(
    `AI batch translation completed: processed ${results.length} subtitles, succeeded ${results.filter((r) => r.translationStatus !== 'failed' && !r.targetContent.startsWith('[\u7ffb\u8bd1\u5931\u8d25:')).length}`,
    'info',
  );

  return results;
}
