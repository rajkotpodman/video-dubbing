import { TranslatorFunction } from '../types';
import { logMessage } from '../../helpers/storeManager';
import {
  youdaoFreeTranslator,
  bingFreeTranslator,
  googleFreeTranslator,
  deeplxTranslator,
} from '../../service';
import { getYoudaoFreeAvailability } from '../../service/youdaoFree';
import { getGoogleFreeAvailability } from '../../service/googleFree';
import {
  isTaskCancelledError,
  throwIfSignalCancelled,
} from '../../helpers/taskContext';
import type { TranslationRequestOptions } from '../types';

/**
 * Multi-source automatic failure fallback orchestration.
 *
 * Tries free sources in sequence along a configurable ordered fallback chain; if a single source fails or is rate-limited,
 * automatically switches to the next source. The batch is marked failed only when all sources in the chain fail
 * (delegated to upper-level batch retry/degradation handling).
 * Unavailable sources (such as deeplx missing an endpoint) are skipped without counting as failures.
 *
 * Note: Directly imports specific free sources to avoid a circular dependency with translationProvider.
 */

const SOURCE_MAP: Record<string, TranslatorFunction> = {
  youdaoFree: youdaoFreeTranslator as unknown as TranslatorFunction,
  bingFree: bingFreeTranslator as unknown as TranslatorFunction,
  googleFree: googleFreeTranslator as unknown as TranslatorFunction,
  deeplx: deeplxTranslator as unknown as TranslatorFunction,
};

function parseChain(chainRaw: unknown, defaultChain: string[]): string[] {
  if (typeof chainRaw === 'string' && chainRaw.trim()) {
    return chainRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(chainRaw) && chainRaw.length > 0) {
    return chainRaw.map((s) => String(s).trim()).filter(Boolean);
  }
  return defaultChain;
}

/** Sources with built-in cooldown: report unavailable during cooldown so the fallback chain skips them directly */
const AVAILABILITY: Record<
  string,
  () => { available: boolean; retryAfterMs?: number }
> = {
  youdaoFree: getYoudaoFreeAvailability,
  googleFree: getGoogleFreeAvailability,
};

/** Check whether a source is available under the current config (if unavailable, skip without counting as failure) */
function isSourceUnavailable(sourceId: string, proof: any): string | null {
  if (sourceId === 'deeplx' && !proof?.apiUrl) {
    return 'no endpoint';
  }
  // Skip directly during fast-fail cooldown to avoid failing once on every batch before switching to the next source
  const availability = AVAILABILITY[sourceId]?.();
  if (availability && !availability.available) {
    const seconds = Math.ceil((availability.retryAfterMs ?? 0) / 1000);
    return seconds > 0
      ? `cooling down (retry in ${seconds} s)`
      : 'cooling down';
  }
  return null;
}

export function createFallbackTranslator(
  defaultChain: string[],
): TranslatorFunction {
  return async function fallbackTranslate(
    query: string[],
    proof: any,
    sourceLanguage: string,
    targetLanguage: string,
    options?: TranslationRequestOptions,
  ): Promise<any> {
    throwIfSignalCancelled(options?.signal);
    const list = Array.isArray(query) ? query : [query];
    const chain = parseChain(proof?.fallbackChain, defaultChain);
    const errors: string[] = [];

    for (const sourceId of chain) {
      throwIfSignalCancelled(options?.signal);
      if (sourceId === 'autoFree') continue; // Prevent recursion
      const translator = SOURCE_MAP[sourceId];
      if (!translator) {
        errors.push(`${sourceId}: not a supported free source`);
        continue;
      }

      const unavailable = isSourceUnavailable(sourceId, proof);
      if (unavailable) {
        logMessage(`autoFree skip ${sourceId}: ${unavailable}`, 'info');
        errors.push(`${sourceId}: ${unavailable}`);
        continue;
      }

      try {
        logMessage(`autoFree trying source: ${sourceId}`, 'info');
        const res = await translator(
          list,
          { ...proof, id: sourceId },
          sourceLanguage,
          targetLanguage,
          options,
        );
        throwIfSignalCancelled(options?.signal);
        const arr = Array.isArray(res) ? res : [res];
        // Validation: length aligned and not all empty
        const aligned = arr.length === list.length;
        const hasContent = arr.some((t) => t && String(t).trim());
        if (aligned && hasContent) {
          if (sourceId !== chain[0]) {
            logMessage(`autoFree fell back to ${sourceId}`, 'info');
          }
          return Array.isArray(query) ? arr : arr[0];
        }
        errors.push(`${sourceId}: invalid result (aligned=${aligned})`);
      } catch (error: any) {
        if (isTaskCancelledError(error)) throw error;
        throwIfSignalCancelled(options?.signal);
        const msg = error?.message || 'error';
        errors.push(`${sourceId}: ${msg}`);
        logMessage(`autoFree source ${sourceId} failed: ${msg}`, 'warning');
      }
    }

    // All sources failed: throw an error tagged with (network) to avoid being classified as a config error and aborting the entire task
    throw new Error(
      `All free translation sources failed (network): ${errors.join(' | ')}`,
    );
  };
}
