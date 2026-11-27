/**
 * Full-read episode summary stage orchestration. Degrades to done + error code on failure without blocking translation.
 */
import fs from 'fs';
import { logMessage, store } from './storeManager';
import {
  getTaskContext,
  getTaskSignal,
  isTaskCancelledError,
  throwIfTaskCancelled,
} from './taskContext';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleEntries,
} from './subtitleFormats';
import { supportedLanguage } from './utils';
import { TRANSLATOR_MAP } from '../translate/services/translationProvider';
import { DEFAULT_BATCH_SIZE } from '../translate/constants';
import type { Provider, TranslatorFunction } from '../translate/types';
import { getCustomLanguageName } from '../../types/language';
import {
  SUMMARY_MAX_UNITS,
  isCjkSummaryTarget,
  resolveSummaryPrompt,
} from '../../types/summaryPrompt';
import {
  describeGlossaryContext,
  matchGlossaryEntries,
  selectGlossaryPromptEntries,
} from '../glossary/core';
import {
  getTaskGlossaryResolution,
  logGlossaryConflicts,
  logGlossaryMatches,
} from './glossaryManager';
import {
  accumulateSummaryUsage,
  buildSummaryGlossaryBlock,
  buildSummaryInput,
  buildSummaryInstructions,
  clearedSummaryFields,
  computeSummaryFingerprint,
  decideSummaryReuse,
  enforceSummaryCap,
  estimateSummaryBatches,
  normalizeReusedSummary,
  pickSummaryProvider,
  settleSummaryText,
  shouldReuseTranslationProvider,
  shouldSkipTrivialSummary,
  type SummaryProviderResolution,
} from './episodeSummaryCore';
import { createExtendedProvider } from './extendedProvider';
import type {
  ExtendedProvider,
  Provider as StoreProvider,
} from '../../types/provider';
import type { IFiles } from '../../types';

export type { SummaryProviderResolution };

function getLanguageName(code: string): string {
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
  const lang = supportedLanguage.find((item) => item.value === code);
  return lang?.name || code;
}

export function resolveSummaryProvider(
  formData?: Record<string, unknown>,
  providers: StoreProvider[] = store.get('translationProviders') || [],
): SummaryProviderResolution {
  return pickSummaryProvider(formData, providers);
}

/** Over-limit retry: compress within N units, keeping proper nouns in source form, summary body only. */
function summaryCompressionPrompt(
  targetLanguage: string,
  maxUnits: number,
): string {
  const unit = isCjkSummaryTarget(targetLanguage) ? 'characters' : 'words';
  const langName = getLanguageName(targetLanguage);
  return (
    `Compress the given summary to within ${maxUnits} ${unit} and output it in ${langName}. ` +
    'Keep personal names, place names, titles/institutions, and forms of address in their source-text spelling. Output only the summary body.'
  );
}

function summaryRequestConfig(provider: Provider) {
  return {
    ...provider,
    useJsonMode: false,
    structuredOutput: 'disabled' as const,
  };
}

/** Reuse customParameters already loaded in the translation stage for the same provider; otherwise read them now. */
async function resolveSummaryCallProvider(
  provider: Provider,
  translationProvider?: ExtendedProvider,
): Promise<ExtendedProvider> {
  if (
    translationProvider &&
    shouldReuseTranslationProvider(provider.id, translationProvider)
  ) {
    return translationProvider;
  }
  return createExtendedProvider(provider);
}

/** Second call after exceeding the cap: same provider and signal, using the previous round's summary as input. */
function compressSettledSummary(options: {
  translator: TranslatorFunction;
  provider: Provider;
  sourceLanguage: string;
  targetLanguage: string;
  signal: AbortSignal | undefined;
  onRetryTokens: (retryMeta: {
    promptTokens?: number;
    completionTokens?: number;
  }) => void;
}): (summary: string, maxUnits: number) => Promise<string | string[]> {
  const requestConfig = summaryRequestConfig(options.provider);
  return (summary, maxUnits) => {
    throwIfTaskCancelled();
    return options.translator(
      summary,
      {
        ...requestConfig,
        systemPrompt: summaryCompressionPrompt(options.targetLanguage, maxUnits),
      },
      options.sourceLanguage,
      options.targetLanguage,
      {
        signal: options.signal,
        onResponseMeta: (meta) => {
          options.onRetryTokens(meta);
        },
      },
    );
  };
}

function formatSummaryCapLog(
  originalUnits: number,
  retryUnits: number | undefined,
  finalUnits: number,
): string {
  const retry = retryUnits === undefined ? '-' : String(retryUnits);
  return `summary length orig=${originalUnits} retry=${retry} final=${finalUnits} (limit=${SUMMARY_MAX_UNITS})`;
}

function applySummaryState(
  file: IFiles,
  patch: Partial<IFiles>,
  event?: { sender: { send: (channel: string, payload: IFiles) => void } },
): void {
  Object.assign(file, patch);
  event?.sender.send('taskFileChange', { ...file });
}

function cuesFromRaw(
  srtFile: string,
  raw: string,
): Array<{ id: string; text: string }> {
  const entries = parseSubtitleEntries(
    raw,
    detectSubtitleFormatFromContent(srtFile, raw),
  );
  return entries.map((entry) => ({
    id: String(entry.id),
    text: (entry.content || []).join('\n'),
  }));
}

type SummaryFingerprintParams = {
  file: IFiles;
  formData: Record<string, unknown>;
  sourceLanguage: string;
  targetLanguage: string;
};

type SummaryFingerprintLoad =
  | { kind: 'missing-srt' }
  | { kind: 'provider-unresolved'; reason: string }
  | {
      kind: 'ready';
      srtFile: string;
      raw: string;
      provider: Provider;
      prompt: string;
      fingerprint: string;
    };

/**
 * Single entry point for subtitles, provider, prompt, and fingerprint.
 * Used by both full summary generation and the resume fast path so the two never diverge.
 */
async function loadSummaryFingerprint(
  params: SummaryFingerprintParams,
): Promise<SummaryFingerprintLoad> {
  const srtFile = params.file.srtFile;
  if (!srtFile || !fs.existsSync(srtFile)) {
    return { kind: 'missing-srt' };
  }
  const raw = await fs.promises.readFile(srtFile, 'utf-8');
  const resolved = resolveSummaryProvider(params.formData);
  const provider = resolved.provider;
  if (!provider) {
    return {
      kind: 'provider-unresolved',
      reason: resolved.reason || 'provider-unresolved',
    };
  }
  const settings = store.get('settings');
  const prompt = resolveSummaryPrompt(settings?.summaryPrompt);
  // Fingerprint covers raw subtitles, resolved prompt, provider, and language; changes to any trigger regeneration.
  const fingerprint = computeSummaryFingerprint({
    source: raw,
    prompt,
    providerId: provider.id,
    sourceLanguage: params.sourceLanguage,
    targetLanguage: params.targetLanguage,
  });
  return { kind: 'ready', srtFile, raw, provider, prompt, fingerprint };
}

/**
 * Summary fingerprint for the resume fast path. Returns null if subtitles are missing or provider cannot be resolved.
 * Read failures are only logged, never thrown.
 */
export async function currentSummaryFingerprint(
  params: SummaryFingerprintParams,
): Promise<string | null> {
  try {
    const loaded = await loadSummaryFingerprint(params);
    return loaded.kind === 'ready' ? loaded.fingerprint : null;
  } catch (error) {
    logMessage(
      `episode summary fingerprint unavailable for ${params.file.fileName}: ${
        error instanceof Error ? error.message : error
      }`,
      'warning',
    );
    return null;
  }
}

export async function runEpisodeSummaryStage(params: {
  event?: { sender: { send: (channel: string, payload: IFiles) => void } };
  file: IFiles;
  formData: Record<string, unknown>;
  sourceLanguage: string;
  targetLanguage: string;
  translationProvider?: ExtendedProvider;
}): Promise<void> {
  const { event, file, formData, sourceLanguage, targetLanguage } = params;
  if (formData?.generateSummary !== true) return;

  const activity = getTaskContext()?.activity?.start(
    'summarizeEpisode',
    'preparing',
  );
  let activityStatus: 'done' | 'cancelled' = 'done';
  try {
  try {
    throwIfTaskCancelled();
    const loaded = await loadSummaryFingerprint({
      file,
      formData,
      sourceLanguage,
      targetLanguage,
    });
    if (loaded.kind === 'missing-srt') {
      applySummaryState(
        file,
        {
          ...clearedSummaryFields(),
          summarizeEpisode: 'done',
          summarizeEpisodeError: 'empty',
        },
        event,
      );
      logMessage(
        `episode summary degraded (empty source) for ${file.fileName}`,
        'warning',
      );
      return;
    }
    if (loaded.kind === 'provider-unresolved') {
      applySummaryState(
        file,
        {
          ...clearedSummaryFields(),
          summarizeEpisode: 'done',
          summarizeEpisodeError: loaded.reason,
        },
        event,
      );
      logMessage(
        `episode summary degraded (${loaded.reason}) for ${file.fileName}`,
        'warning',
      );
      return;
    }

    const { srtFile, raw, provider, prompt, fingerprint } = loaded;
    const existing = String(file.episodeSummary || '');
    if (
      decideSummaryReuse({
        existing,
        storedHash: file.summarySourceHash,
        fingerprint,
      }) === 'reuse'
    ) {
      // Truncate only when reusing without calling the model again. Do not write summarySourceHash; keep the existing fingerprint.
      const normalized = normalizeReusedSummary(existing, targetLanguage);
      applySummaryState(
        file,
        {
          summarizeEpisode: 'done',
          ...(normalized.changed ? { episodeSummary: normalized.text } : {}),
          ...(file.summarizeEpisodeError
            ? {}
            : { summarizeEpisodeError: undefined }),
        },
        event,
      );
      if (normalized.changed) {
        logMessage(
          formatSummaryCapLog(
            normalized.originalUnits,
            undefined,
            normalized.finalUnits,
          ),
          'info',
        );
      }
      logMessage(
        `resume: reuse episode summary for ${file.fileName} (${normalized.text.length} chars)`,
        'info',
      );
      return;
    }

    applySummaryState(
      file,
      {
        ...clearedSummaryFields(),
        summarizeEpisode: 'loading',
        summarizeEpisodeError: undefined,
      },
      event,
    );

    const cues = cuesFromRaw(srtFile, raw);

    const translators: Provider[] = store.get('translationProviders') || [];
    const translateProvider = translators.find(
      (item) => item.id === formData?.translateProvider,
    );
    const translateBatchSize = translateProvider?.isAi
      ? translateProvider.batchSize
      : DEFAULT_BATCH_SIZE.API;

    if (shouldSkipTrivialSummary(cues.length, translateBatchSize)) {
      applySummaryState(
        file,
        {
          ...clearedSummaryFields(),
          summarizeEpisode: 'done',
          summarizeEpisodeError: 'skipped-trivial',
        },
        event,
      );
      const batches = estimateSummaryBatches(cues.length, translateBatchSize);
      logMessage(
        `Only ${cues.length} cues / ~${batches} batches; skipped episode summary (saved one call): ${file.fileName}`,
        'info',
      );
      return;
    }

    const translator = TRANSLATOR_MAP[
      provider.type as keyof typeof TRANSLATOR_MAP
    ] as unknown as TranslatorFunction | undefined;
    if (!translator) {
      applySummaryState(
        file,
        {
          ...clearedSummaryFields(),
          summarizeEpisode: 'done',
          summarizeEpisodeError: 'call-failed',
        },
        event,
      );
      logMessage(
        `episode summary degraded (no translator ${provider.type}) for ${file.fileName}`,
        'warning',
      );
      return;
    }

    const glossaryIds = formData?.glossaryIds as string[] | undefined;
    const glossaryResolution = getTaskGlossaryResolution(glossaryIds);
    const glossaryContext = describeGlossaryContext('Episode summary', glossaryIds);
    logGlossaryConflicts(glossaryResolution.conflicts, glossaryContext);
    const matches = matchGlossaryEntries(
      glossaryResolution.entries,
      cues.map((cue) => cue.text),
    );
    const selection = selectGlossaryPromptEntries(matches);
    logGlossaryMatches(
      selection.included,
      glossaryContext,
      selection.omittedCount,
    );
    const glossaryBlock = buildSummaryGlossaryBlock(selection.included);
    const sourceName = getLanguageName(sourceLanguage);
    const targetName = getLanguageName(targetLanguage);
    const instructions = buildSummaryInstructions({
      prompt,
      sourceLanguage: sourceName,
      targetLanguage: targetName,
      glossaryBlock,
    });
    const userText = buildSummaryInput(cues);
    const batches = estimateSummaryBatches(cues.length, translateBatchSize);
    logMessage(
      `📖 Episode summary ${file.fileName}: cues=${cues.length} translateBatches≈${batches} provider=${provider.name} [${glossaryContext}]`,
      'info',
    );

    throwIfTaskCancelled();
    activity?.update({ phase: 'requesting' });
    const callProvider = await resolveSummaryCallProvider(
      provider,
      params.translationProvider,
    );
    let usage: { input_tokens?: number; output_tokens?: number } | undefined;
    const signal = getTaskSignal() || getTaskContext()?.signal;
    const modelRaw = await translator(
      userText,
      { ...summaryRequestConfig(callProvider), systemPrompt: instructions },
      sourceLanguage,
      targetLanguage,
      {
        signal,
        onResponseMeta: (meta) => {
          usage = {
            input_tokens: meta.promptTokens,
            output_tokens: meta.completionTokens,
          };
        },
      },
    );

    const settled = settleSummaryText(modelRaw);
    if (settled.ok === false) {
      applySummaryState(
        file,
        {
          ...clearedSummaryFields(),
          summarizeEpisode: 'done',
          summarizeEpisodeError: settled.error,
          summaryUsage: usage,
        },
        event,
      );
      logMessage(
        `episode summary degraded (${settled.error}) for ${file.fileName}`,
        'warning',
      );
      return;
    }

    const firstUsage = usage;
    const capped = await enforceSummaryCap({
      text: settled.text,
      targetLang: targetLanguage,
      compress: compressSettledSummary({
        translator,
        provider: callProvider,
        sourceLanguage,
        targetLanguage,
        signal,
        onRetryTokens: (retryMeta) => {
          // If a single call reports multiple times, later usage overwrites earlier; then add both calls together.
          usage = accumulateSummaryUsage(firstUsage, retryMeta);
        },
      }),
    });

    applySummaryState(
      file,
      {
        summarizeEpisode: 'done',
        summarizeEpisodeError: undefined,
        episodeSummary: capped.text,
        summaryUsage: usage,
        summarySourceHash: fingerprint,
      },
      event,
    );
    if (capped.retryError) {
      logMessage(
        `Summary compression failed; truncated first-round output: ${capped.retryError}`,
        'warning',
      );
    }
    if (capped.retried || capped.truncated) {
      logMessage(
        formatSummaryCapLog(
          capped.originalUnits,
          capped.retryUnits,
          capped.finalUnits,
        ),
        'info',
      );
    }
    logMessage(
      `✓ Summary completed ${file.fileName} chars=${capped.text.length}`,
      'info',
    );
    if (translateProvider?.isAi) {
      const extra = Math.ceil(capped.text.length / 1.5) * batches;
      logMessage(
        `Summary will be resent with ${batches} translation batches (~${extra} tokens)`,
        'info',
      );
    }
  } catch (error) {
    if (isTaskCancelledError(error)) {
      activityStatus = 'cancelled';
      applySummaryState(
        file,
        { summarizeEpisode: '', summarizeEpisodeError: undefined },
        event,
      );
      throw error;
    }
    applySummaryState(
      file,
      {
        ...clearedSummaryFields(),
        summarizeEpisode: 'done',
        summarizeEpisodeError: 'call-failed',
      },
      event,
    );
    logMessage(
      `episode summary degraded (call-failed) for ${file.fileName}: ${
        error instanceof Error ? error.message : error
      }`,
      'warning',
    );
  }
  } finally {
    activity?.finish(activityStatus);
  }
}
