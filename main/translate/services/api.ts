import { TranslationActivity } from '../utils/translationActivity';
import type { ActivityUnit } from '../../../types/taskActivity';
import {
  TranslationConfig,
  TranslationResult,
  Subtitle,
  TranslatorFunction,
} from '../types';
import { DEFAULT_BATCH_SIZE } from '../constants';
import { logMessage } from '../../helpers/storeManager';
import { isConfigurationError } from '../utils/error';
import { ProviderFallbackExhaustedError } from './providerFallback';
import {
  throwIfTaskCancelled,
  isTaskCancelledError,
  throwIfSignalCancelled,
  waitForTaskDelay,
} from '../../helpers/taskContext';
import {
  createTranslationBatches,
  normalizeBatchSize,
  resolveBatchConcurrency,
  runTranslationBatchesInOrder,
  type TranslationBatch,
} from '../utils/batchConcurrency';

export async function handleAPIBatchTranslation(
  subtitles: Subtitle[],
  config: TranslationConfig,
  batchSize: number = DEFAULT_BATCH_SIZE.API,
  onProgress?: (progress: number) => void,
  onTranslationResult?: (results: TranslationResult[]) => Promise<void>,
  maxRetries: number = 0,
): Promise<TranslationResult[]> {
  const { provider, sourceLanguage, targetLanguage, translator } = config;

  const normalizedBatchSize = normalizeBatchSize(
    batchSize,
    DEFAULT_BATCH_SIZE.API,
  );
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

  const requestInterval = +(provider.requestInterval || 0) * 1000;

  logMessage(
    `Starting API batch translation: ${subtitles.length} subtitles total, ${totalBatches} batches, ${normalizedBatchSize} per batch, concurrency ${batchConcurrency}`,
    'info',
  );

  const processBatch = async (
    translationBatch: TranslationBatch,
  ): Promise<TranslationResult[]> => {
    throwIfTaskCancelled();
    const batch = translationBatch.subtitles;
    const batchContents = batch.map((s) => s.content.join('\n'));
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
            { ...requestConfig, ...activeProvider },
            from,
            to,
            options,
          );
        },
        () => activity.update(currentBatchIndex, { phase: 'queued' }),
      );
    };

    while (!batchSuccess && retryCount <= maxRetries) {
      throwIfTaskCancelled();
      try {
        logMessage(
          `API translation batch ${currentBatchIndex}/${totalBatches} (attempt ${retryCount + 1}/${maxRetries + 1})`,
        );
        requestDetail = {
          phase: 'requesting',
          retry: retryCount || undefined,
          maxRetries: maxRetries,
          reason: retryCount ? 'request' : undefined,
        };
        const translatedContent = await fallbackTranslator(
          batchContents,
          provider,
          sourceLanguage,
          targetLanguage,
          {
            signal: config.signal,
            glossaryEntries: config.glossaryEntries,
          },
        );
        throwIfSignalCancelled(config.signal);

        activity.update(currentBatchIndex, { phase: 'validating' });
        const translatedLines = Array.isArray(translatedContent)
          ? translatedContent
          : translatedContent.split('\n');

        if (translatedLines.length !== batch.length) {
          throw new Error(
            'Translation result count does not match source count',
          );
        }

        batchResults = batch.map((subtitle, index) => ({
          id: subtitle.id,
          startEndTime: subtitle.startEndTime,
          sourceContent: subtitle.content.join('\n'),
          targetContent: translatedLines[index],
        }));

        batchSuccess = true;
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

  return results;
}
