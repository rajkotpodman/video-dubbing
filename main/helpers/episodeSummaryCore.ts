/**
 * Electron-free pure functions for full-read episode summary (unit-testable with tsc+node).
 * Model calls and store orchestration live in episodeSummary.ts.
 */
import { createHash } from 'crypto';
import { renderTemplate } from './template';
import { isTaskCancelledError } from './taskContext';
import { stripAIThinkingContent } from '../translate/utils/aiResponseParser';
import { DEFAULT_BATCH_SIZE } from '../translate/constants';
import { BATCH_SCHEMA_MAX_PROPERTIES } from '../translate/constants/schema';

function effectiveAiBatchSize(providerBatchSize: unknown): number {
  const parsed =
    typeof providerBatchSize === 'number'
      ? providerBatchSize
      : Number.parseInt(String(providerBatchSize ?? ''), 10);
  const requested =
    Number.isFinite(parsed) && parsed >= 1
      ? Math.floor(parsed)
      : DEFAULT_BATCH_SIZE.AI;
  return Math.min(Math.max(1, requested), BATCH_SCHEMA_MAX_PROPERTIES);
}
import {
  SUMMARY_GLOSSARY_HEADING,
  SUMMARY_MAX_UNITS,
  SUMMARY_MIN_BATCHES,
  SUMMARY_MIN_CUES,
  isCjkSummaryTarget,
  isSummaryWhitespace,
  measureSummary,
  nextSummaryCodePoint,
  summaryWordSegmenter,
} from '../../types/summaryPrompt';
import type { ResolvedGlossaryEntry } from '../../types/glossary';
import type { SummaryErrorCode } from '../../types/summaryPrompt';

export function buildSummaryInput(
  cues: Array<{ id: string; text: string }>,
): string {
  return cues
    .map((cue) => `${cue.id}\t${String(cue.text || '').replace(/\r?\n/g, ' / ')}`)
    .join('\n');
}

export function buildSummaryGlossaryBlock(
  matches: ResolvedGlossaryEntry[],
): string {
  if (!matches.length) return '';
  const lines = matches.map((entry) => {
    const note = entry.note ? ` (${entry.note})` : '';
    return `${entry.source} = ${entry.target}${note}`;
  });
  return `${SUMMARY_GLOSSARY_HEADING}\n${lines.join('\n')}`;
}

export function buildSummaryInstructions(opts: {
  prompt: string;
  sourceLanguage: string;
  targetLanguage: string;
  glossaryBlock?: string;
}): string {
  const rendered = renderTemplate(opts.prompt, {
    sourceLanguage: opts.sourceLanguage,
    targetLanguage: opts.targetLanguage,
  });
  const block = (opts.glossaryBlock || '').trim();
  if (!block) return rendered;
  return `${rendered.trimEnd()}\n\n${block}`;
}

export function estimateSummaryBatches(
  cueCount: number,
  providerBatchSize: unknown,
): number {
  if (cueCount <= 0) return 0;
  const effective = effectiveAiBatchSize(providerBatchSize);
  return Math.ceil(cueCount / effective);
}

export function shouldSkipTrivialSummary(
  cueCount: number,
  providerBatchSize: unknown,
): boolean {
  if (cueCount < SUMMARY_MIN_CUES) return true;
  return estimateSummaryBatches(cueCount, providerBatchSize) < SUMMARY_MIN_BATCHES;
}

export function normalizeSummaryResponse(raw: string | string[]): string {
  return (Array.isArray(raw) ? raw.join('\n') : raw || '').trim();
}

export function settleSummaryText(
  raw: string | string[],
): { ok: true; text: string } | { ok: false; error: string } {
  const joined = Array.isArray(raw) ? raw.join('\n') : raw || '';
  const stripped = stripAIThinkingContent(joined);
  if (stripped) return { ok: true, text: stripped };
  const hadThink = /<think>/i.test(joined);
  return { ok: false, error: hadThink ? 'empty-after-think-strip' : 'empty' };
}

export function computeSummaryFingerprint(input: {
  source: string;
  prompt: string;
  providerId: string;
  sourceLanguage: string;
  targetLanguage: string;
}): string {
  const payload = JSON.stringify([
    input.source,
    input.prompt,
    input.providerId,
    input.sourceLanguage,
    input.targetLanguage,
  ]);
  return createHash('sha1').update(payload, 'utf8').digest('hex');
}

export function clearedSummaryFields(): {
  episodeSummary: undefined;
  summaryUsage: undefined;
  summarySourceHash: undefined;
} {
  return {
    episodeSummary: undefined,
    summaryUsage: undefined,
    summarySourceHash: undefined,
  };
}

export function disabledSummaryPatch(): {
  episodeSummary: undefined;
  summaryUsage: undefined;
  summarySourceHash: undefined;
  summarizeEpisode: undefined;
  summarizeEpisodeError: undefined;
} {
  return {
    ...clearedSummaryFields(),
    summarizeEpisode: undefined,
    summarizeEpisodeError: undefined,
  };
}

export function decideSummaryReuse(input: {
  existing: string;
  storedHash: string | undefined;
  fingerprint: string;
}): 'reuse' | 'regenerate' {
  if (input.existing.trim() === '') return 'regenerate';
  if (typeof input.storedHash !== 'string' || input.storedHash === '') {
    return 'regenerate';
  }
  return input.storedHash === input.fingerprint ? 'reuse' : 'regenerate';
}

export function isSummaryStageActive(input: {
  generateSummary?: boolean;
  taskType?: string;
  translateProvider?: string;
}): boolean {
  return (
    input.generateSummary === true &&
    (input.taskType === 'generateAndTranslate' ||
      input.taskType === 'translateOnly') &&
    input.translateProvider !== '-1'
  );
}

/**
 * Summary stage state on the resume fast path. Translations are already reused, so no summary is generated here.
 * Returns null if the stage is not active (caller emits no event); marks `done` if the fingerprint is reusable
 * and sets `summarizeEpisodeError` to undefined to clear stale renderer prompts;
 * otherwise marks `done` + `skipped-resume` and clears the old summary.
 */
export function resolveResumeSummaryState(input: {
  stageActive: boolean;
  existing: string | undefined;
  storedHash: string | undefined;
  fingerprint: string | null;
}):
  | null
  | { summarizeEpisode: 'done'; summarizeEpisodeError: undefined }
  | {
      summarizeEpisode: 'done';
      summarizeEpisodeError: SummaryErrorCode;
      episodeSummary: undefined;
      summaryUsage: undefined;
      summarySourceHash: undefined;
    } {
  if (!input.stageActive) return null;
  if (
    input.fingerprint !== null &&
    decideSummaryReuse({
      existing: input.existing ?? '',
      storedHash: input.storedHash,
      fingerprint: input.fingerprint,
    }) === 'reuse'
  ) {
    return { summarizeEpisode: 'done', summarizeEpisodeError: undefined };
  }
  return {
    summarizeEpisode: 'done',
    summarizeEpisodeError: 'skipped-resume',
    ...clearedSummaryFields(),
  };
}

/** Sentence terminators. Truncation prefers cutting immediately after these characters. */
const SUMMARY_SENTENCE_TERMINATORS = new Set([
  '\u3002',
  '\uff01',
  '\uff1f',
  '.',
  '!',
  '?',
]);
/** Closing quotes/brackets immediately following a sentence terminator (unpaired; matches consecutive closers). */
const SUMMARY_SENTENCE_CLOSERS = new Set([
  '"',
  "'",
  '\u201d',
  '\u2019',
  '\uff09',
  ')',
  ']',
  '\u300d',
  '\u300f',
  '\u3011',
  '\u300b',
]);

/** Hard-cut by Unicode code point. Whitespace is not counted, and surrogate pairs are never split. */
function hardCutCodePoints(text: string, maxUnits: number): string {
  let counted = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const step = nextSummaryCodePoint(text, i);
    if (!isSummaryWhitespace(step.ch)) {
      if (counted === maxUnits) break;
      counted += 1;
    }
    end = step.end;
    i = step.end;
    if (counted === maxUnits && !isSummaryWhitespace(step.ch)) break;
  }
  return text.slice(0, end).trim();
}

function hardCutWordsFallback(text: string, maxUnits: number): string {
  const matcher = /\S+/g;
  let words = 0;
  let end = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    if (words === maxUnits) break;
    words += 1;
    end = match.index + match[0].length;
  }
  return text.slice(0, end).trim();
}

/** Hard-cut by word. Cuts at the end of the maxUnits-th word without splitting a word. */
function hardCutWords(text: string, targetLang: string, maxUnits: number): string {
  const segmenter = summaryWordSegmenter(targetLang.trim());
  if (!segmenter) return hardCutWordsFallback(text, maxUnits);
  const parts = Array.from(segmenter.segment(text));
  let words = 0;
  let end = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part.isWordLike) continue;
    if (words === maxUnits) break;
    words += 1;
    end = part.index + part.segment.length;
  }
  return text.slice(0, end).trim();
}

function hardCutSummary(
  text: string,
  targetLang: string,
  maxUnits: number,
): string {
  if (maxUnits <= 0) return '';
  if (isCjkSummaryTarget(targetLang)) return hardCutCodePoints(text, maxUnits);
  return hardCutWords(text, targetLang, maxUnits);
}

/**
 * Longest sentence-ending prefix within the cap (matching CJK/ASCII terminators plus any immediately following closing quotes/brackets).
 * Returns null if the prefix is shorter than half the cap, delegating to hard-cut.
 */
function sentenceBoundedPrefix(
  text: string,
  targetLang: string,
  maxUnits: number,
): string | null {
  const half = maxUnits / 2;
  let bestEnd = -1;
  for (let i = 0; i < text.length; ) {
    const step = nextSummaryCodePoint(text, i);
    if (SUMMARY_SENTENCE_TERMINATORS.has(step.ch)) {
      const cuts = [step.end];
      let closerEnd = step.end;
      while (closerEnd < text.length) {
        const closer = nextSummaryCodePoint(text, closerEnd);
        if (!SUMMARY_SENTENCE_CLOSERS.has(closer.ch)) break;
        closerEnd = closer.end;
      }
      if (closerEnd !== step.end) cuts.push(closerEnd);
      for (let c = 0; c < cuts.length; c += 1) {
        const end = cuts[c];
        if (end <= bestEnd) continue;
        const units = measureSummary(text.slice(0, end), targetLang);
        if (units <= maxUnits && units >= half) bestEnd = end;
      }
    }
    i = step.end;
  }
  if (bestEnd < 0) return null;
  return text.slice(0, bestEnd).trim();
}

/**
 * Cap the summary to within the limit. If already within limit, only trims; if over limit,
 * prefers cutting at a sentence boundary (requiring at least half the cap to remain),
 * otherwise hard-cuts by code point (CJK) or word boundary. Re-measuring the result never exceeds the cap.
 */
export function truncateSummary(
  text: string,
  targetLang: string,
  maxUnits: number = SUMMARY_MAX_UNITS,
): string {
  const trimmed = String(text ?? '').trim();
  if (maxUnits <= 0) return '';
  if (measureSummary(trimmed, targetLang) <= maxUnits) return trimmed;
  const sentence = sentenceBoundedPrefix(trimmed, targetLang, maxUnits);
  if (sentence !== null) return sentence;
  return hardCutSummary(trimmed, targetLang, maxUnits);
}

export interface SummaryCapResult {
  text: string;
  originalUnits: number;
  retryUnits?: number;
  finalUnits: number;
  retried: boolean;
  truncated: boolean;
  /** Message captured when compression throws; the caller handles logging. Cancellation errors are not stored here. */
  retryError?: string;
}

/** Truncate only when reusing an existing summary without re-requesting. When changed is false, the caller should not rewrite the text. */
export function normalizeReusedSummary(
  existing: string,
  targetLang: string,
  maxUnits: number = SUMMARY_MAX_UNITS,
): {
  text: string;
  changed: boolean;
  originalUnits: number;
  finalUnits: number;
} {
  const text = truncateSummary(existing, targetLang, maxUnits);
  return {
    text,
    changed: text !== existing,
    originalUnits: measureSummary(existing, targetLang),
    finalUnits: measureSummary(text, targetLang),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncatedCapResult(
  text: string,
  targetLang: string,
  maxUnits: number,
  originalUnits: number,
  extra: { retryUnits?: number; retryError?: string } = {},
): SummaryCapResult {
  const cut = truncateSummary(text, targetLang, maxUnits);
  return {
    text: cut,
    originalUnits,
    finalUnits: measureSummary(cut, targetLang),
    retried: true,
    truncated: true,
    ...(extra.retryUnits !== undefined ? { retryUnits: extra.retryUnits } : {}),
    ...(extra.retryError !== undefined ? { retryError: extra.retryError } : {}),
  };
}

async function compressionRetry(
  input: {
    text: string;
    targetLang: string;
    compress: (text: string, maxUnits: number) => Promise<string | string[]>;
  },
  maxUnits: number,
  originalUnits: number,
): Promise<SummaryCapResult> {
  const raw = await input.compress(input.text, maxUnits);
  const settled = settleSummaryText(raw);
  if (!settled.ok) {
    return truncatedCapResult(input.text, input.targetLang, maxUnits, originalUnits);
  }
  const retryUnits = measureSummary(settled.text, input.targetLang);
  if (retryUnits <= maxUnits) {
    return {
      text: settled.text,
      originalUnits,
      retryUnits,
      finalUnits: retryUnits,
      retried: true,
      truncated: false,
    };
  }
  return truncatedCapResult(input.text, input.targetLang, maxUnits, originalUnits, {
    retryUnits,
  });
}

/**
 * Compress once when over the limit. If the compressed result is still over the limit, empty, or throws,
 * truncate the original first-round text. Any thrown error message is placed in retryError; cancellation errors are rethrown as-is.
 */
export async function enforceSummaryCap(input: {
  text: string;
  targetLang: string;
  maxUnits?: number;
  compress: (text: string, maxUnits: number) => Promise<string | string[]>;
}): Promise<SummaryCapResult> {
  const maxUnits = input.maxUnits ?? SUMMARY_MAX_UNITS;
  const originalUnits = measureSummary(input.text, input.targetLang);
  if (originalUnits <= maxUnits) {
    return {
      text: input.text,
      originalUnits,
      finalUnits: originalUnits,
      retried: false,
      truncated: false,
    };
  }
  try {
    return await compressionRetry(input, maxUnits, originalUnits);
  } catch (error) {
    if (isTaskCancelledError(error)) throw error;
    return truncatedCapResult(input.text, input.targetLang, maxUnits, originalUnits, {
      retryError: errorText(error),
    });
  }
}

export function shouldUseEpisodeSummary(
  formData: { generateSummary?: boolean } | null | undefined,
  file: { episodeSummary?: string } | null | undefined,
): boolean {
  return (
    formData?.generateSummary === true &&
    String(file?.episodeSummary || '').trim() !== ''
  );
}

export { pickSummaryProvider } from '../../types/summaryProvider';
export type { SummaryProviderResolution } from '../../types/summaryProvider';

/**
 * Reuse customParameters when the summary provider is the same extended provider already loaded in the translation stage.
 * Compares id only; the caller does not re-read config.
 */
export function shouldReuseTranslationProvider(
  summaryProviderId: string,
  translationProvider: { id?: string } | null | undefined,
): boolean {
  return Boolean(
    translationProvider && translationProvider.id === summaryProviderId,
  );
}

/** Keeps undefined when neither side is a number; otherwise treats the missing side as 0 and sums them. */
function addOptionalCount(
  first: number | undefined,
  second: number | undefined,
): number | undefined {
  if (typeof first !== 'number' && typeof second !== 'number') return undefined;
  return (first ?? 0) + (second ?? 0);
}

/** Sum input/output tokens across the first summary call and the compression retry. */
export function accumulateSummaryUsage(
  first: { input_tokens?: number; output_tokens?: number } | undefined,
  retryMeta: { promptTokens?: number; completionTokens?: number } | undefined,
): { input_tokens?: number; output_tokens?: number } {
  return {
    input_tokens: addOptionalCount(first?.input_tokens, retryMeta?.promptTokens),
    output_tokens: addOptionalCount(
      first?.output_tokens,
      retryMeta?.completionTokens,
    ),
  };
}
