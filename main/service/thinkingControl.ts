/**
 * AI translation thinking mode control (openspec: ai-thinking-mode-control).
 *
 * For subtitle translation, thinking has near-zero benefit and high cost, so the provider's enableThinking toggle is off by default
 * (= actively disabling thinking). This module is the single source of truth for all thinking control logic:
 *
 * - L1 resolveThinkingParams: provider-aware parameter mapping (design D2); unknown providers receive no parameters (zero 400 risk);
 * - Rejection fallback isThinkingParamRejectedError + session-level rejection cache (design D4):
 *   when parameters are rejected by the server, retry once without them and cache provider+model to avoid repeated per-batch failures;
 * - L2 appendNoThinkSoftSwitch: when the parameter path is unavailable and the model belongs to the qwen3 hybrid series,
 *   append the official /no_think soft switch to the prompt (design D5);
 * - L3 (not in this module): aiResponseParser's <think> regex stripping serves as a fallback safeguard.
 *
 * Pattern constants for thinking-only model detection live in types/provider.ts (isThinkingOnlyModelName),
 * shared as a single source of truth between the main process and renderer UI hints, and re-exported here for the service layer.
 */

import { isThinkingOnlyModelName } from '../../types/provider';
import type { TranslationResponseMeta } from '../translate/types';

export { isThinkingOnlyModelName };
export type { TranslationResponseMeta };

export interface ThinkingControlProvider {
  id?: string;
  type?: string;
  providerType?: string;
  apiUrl?: string;
  modelName?: string;
  enableThinking?: boolean;
}

// ============================================================
// Session-level rejection cache (design D4)
// ============================================================

/** Valid for the lifetime of the main process; a hit causes L1 to skip sending parameters directly, avoiding a 400 round-trip on every batch */
const rejectedParamCache = new Set<string>();

function cacheIdPart(provider: ThinkingControlProvider): string {
  return provider.id || provider.apiUrl || 'unknown';
}

function cacheKey(provider: ThinkingControlProvider): string {
  return `${cacheIdPart(provider)}:${provider.modelName || ''}`;
}

export function markThinkingParamRejected(
  provider: ThinkingControlProvider,
): void {
  rejectedParamCache.add(cacheKey(provider));
}

export function hasThinkingParamRejection(
  provider: ThinkingControlProvider,
): boolean {
  return rejectedParamCache.has(cacheKey(provider));
}

/**
 * Clears the rejection cache for a provider (used by the test panel to ensure "Test" always performs a fresh probe --
 * the user may have upgraded their backend). Clears by id prefix to cover cases like Azure where model keys may differ.
 */
export function clearThinkingParamRejection(
  provider: ThinkingControlProvider,
): void {
  const prefix = `${cacheIdPart(provider)}:`;
  for (const key of Array.from(rejectedParamCache)) {
    if (key.startsWith(prefix)) rejectedParamCache.delete(key);
  }
}

// ============================================================
// L1: Provider-aware parameter mapping (design D2)
// ============================================================

function matchesUrl(provider: ThinkingControlProvider, needle: string) {
  return provider.apiUrl?.toLowerCase().includes(needle) ?? false;
}

/** o1/o3/o4 reasoning models (anchored at the start to avoid false positives like gpt-4o containing "o") */
const O_SERIES_MODEL_REGEX = /^o[134]([.:-]|$)/;

/** GPT-5.6 series does not support the legacy GPT-5 minimal level; use none to disable thinking. */
const GPT_5_6_MODEL_REGEX = /^gpt-5\.6([.:-]|$)/;

/** Gemini OpenAI-compatible models known to reject reasoning_effort:none. */
const GEMINI_NONE_UNSUPPORTED_MODEL_REGEX =
  /^gemini-(?:3\.5-flash-lite|3\.6-flash(?:-lite)?)([.:-]|$)/;

/**
 * Resolves the thinking-off parameters to inject into the request body.
 * Returns undefined to skip intervention when: the toggle is on, it is a thinking-only model, rejection is cached, or no mapping matches
 * (deepseek controls thinking via model selection; aggregators like DeerAPI and unknown custom providers receive no parameters).
 */
export function resolveThinkingParams(
  provider: ThinkingControlProvider,
): Record<string, any> | undefined {
  if (provider.enableThinking === true) return undefined;
  if (isThinkingOnlyModelName(provider.modelName)) return undefined;
  if (hasThinkingParamRejection(provider)) return undefined;

  const id = provider.id || '';
  const type = provider.type || provider.providerType || '';
  const model = (provider.modelName || '').toLowerCase();

  if (id === 'qwen' || matchesUrl(provider, 'dashscope.aliyuncs.com')) {
    return { enable_thinking: false };
  }
  if (id === 'siliconflow' || matchesUrl(provider, 'siliconflow')) {
    return { enable_thinking: false };
  }
  if (
    matchesUrl(provider, 'volces.com') ||
    matchesUrl(provider, 'volcengine')
  ) {
    return { thinking: { type: 'disabled' } };
  }
  if (id === 'ollama' || type === 'ollama') {
    return { think: false };
  }
  const isGemini =
    id === 'Gemini' ||
    type === 'gemini' ||
    matchesUrl(provider, 'generativelanguage.googleapis.com');
  if (isGemini) {
    // Do not send parameters when disabling thinking for these models: none is rejected by the endpoint, and low is not equivalent to disabled.
    if (GEMINI_NONE_UNSUPPORTED_MODEL_REGEX.test(model)) return undefined;
    return { reasoning_effort: 'none' };
  }
  // Official DeepSeek has no thinking parameter: deepseek-chat does not think / deepseek-reasoner always thinks;
  // "disable thinking" is handled by guiding the user to switch models in the UI (design D6)
  if (id === 'deepseek' || matchesUrl(provider, 'api.deepseek.com')) {
    return undefined;
  }
  // Model sniffing (applies to official OpenAI, Azure deployments, and aggregator passthroughs, design D9)
  if (GPT_5_6_MODEL_REGEX.test(model)) {
    return { reasoning_effort: 'none' };
  }
  if (model.startsWith('gpt-5')) {
    return { reasoning_effort: 'minimal' };
  }
  if (O_SERIES_MODEL_REGEX.test(model)) {
    return { reasoning_effort: 'low' };
  }

  return undefined;
}

// ============================================================
// Rejection error detection (design D4, mirrors isStructuredOutputUnsupportedError)
// ============================================================

function stringifyErrorPart(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function getErrorMessage(error: any): string {
  // Collect SDK / axios / array response bodies together so the real error from third-party compatible endpoints
  // is not masked by "400 status code (no body)".
  return [
    error?.response?.data,
    error?.body,
    error?.error,
    error?.message,
    error,
  ]
    .map(stringifyErrorPart)
    .filter(Boolean)
    .join(' ');
}

function getErrorStatus(error: any): number | undefined {
  const status = Number(
    error?.status ?? error?.response?.status ?? error?.response?.statusCode,
  );
  return Number.isFinite(status) ? status : undefined;
}

/**
 * Determines whether the error indicates "server rejected thinking control parameters":
 * the message must match both a parameter topic keyword and a rejection keyword, preventing false positives on auth/network errors.
 * Covers forms such as OpenAI's "Unrecognized request argument" and legacy Ollama's
 * 'json: unknown field "think"'.
 */
export function isThinkingParamRejectedError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  const mentionsThinkingParam =
    message.includes('think') || // think / thinking / enable_thinking
    message.includes('reasoning_effort') ||
    message.includes('reasoning.effort') ||
    // Gemini 2.5 Pro's error form when rejecting reasoning_effort:'none'
    // ("Budget 0 is invalid for this model") does not contain the word "think"
    message.includes('budget');

  if (!mentionsThinkingParam) return false;

  return [
    'unsupported',
    'not support',
    'unrecognized',
    'unknown',
    'invalid',
    'not allowed',
    'unexpected',
    'extra_forbidden',
    // DashScope error form when a new thinking-only model was not pre-detected by pattern:
    // "parameter.enable_thinking must be set to true for model ..."
    'must be set to true',
    '\u4e0d\u652f\u6301',
    '\u65e0\u6548',
    '\u672a\u77e5',
    '\u4e0d\u5141\u8bb8',
  ].some((keyword) => message.includes(keyword));
}

/**
 * Whether automatic thinking parameters warrant retrying without parameters.
 *
 * In addition to explicit parameter rejections, only handles two common opaque error types under 400/422. Auth, rate-limit,
 * network, and server errors will not trigger this, avoiding disguising real failures as capability probing.
 */
export function shouldRetryWithoutAutomaticThinkingParams(
  error: unknown,
): boolean {
  const status = getErrorStatus(error);
  if (status !== undefined && status !== 400 && status !== 422) return false;
  if (isThinkingParamRejectedError(error)) return true;

  if (status !== 400 && status !== 422) return false;

  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes('status code (no body)') ||
    message.includes('request contains an invalid argument')
  );
}

function hasExplicitThinkingParamOverride(
  automaticParams: Record<string, any>,
  explicitBodyParams?: Record<string, unknown>,
): boolean {
  if (!explicitBodyParams) return false;
  const explicitKeys = new Set(Object.keys(explicitBodyParams));
  return Object.keys(automaticParams).some((key) => {
    if (explicitKeys.has(key)) return true;
    // Generic "thinking" in the parameter editor is converted to the following two formats depending on the provider.
    return key === 'enable_thinking' && explicitKeys.has('thinking');
  });
}

export interface ThinkingParamFallbackOptions<T> {
  provider: ThinkingControlProvider;
  /** User-configured explicit request body parameters; when hitting automatic parameters, the app is forbidden from stripping them on its own. */
  explicitBodyParams?: Record<string, unknown>;
  signal?: AbortSignal;
  attempt: () => Promise<T>;
  onFallback?: (error: unknown) => void;
}

/**
 * Performs a single controlled capability fallback within the same request mode: retries once without automatic parameters upon failure and caches the rejection.
 * A second failure is passed through directly without looping or modifying user-explicit configuration.
 */
export async function runWithThinkingParamFallback<T>(
  options: ThinkingParamFallbackOptions<T>,
): Promise<T> {
  const { provider, explicitBodyParams, signal, attempt, onFallback } = options;
  const automaticParams = resolveThinkingParams(provider);
  const canRemoveAutomaticParams =
    automaticParams !== undefined &&
    !hasExplicitThinkingParamOverride(automaticParams, explicitBodyParams);

  try {
    return await attempt();
  } catch (error) {
    const rejectionWasExplicit = isThinkingParamRejectedError(error);
    if (
      !canRemoveAutomaticParams ||
      signal?.aborted ||
      !shouldRetryWithoutAutomaticThinkingParams(error)
    ) {
      throw error;
    }

    markThinkingParamRejected(provider);
    onFallback?.(error);
    try {
      return await attempt();
    } catch (retryError) {
      // An opaque 400/422 may come from another parameter; capability incompatibility can only be confirmed if removing the parameter succeeds.
      // An explicit parameter rejection is already sufficient evidence, so keep the cache even if the second attempt surfaces a different request error.
      if (!rejectionWasExplicit) rejectedParamCache.delete(cacheKey(provider));
      throw retryError;
    }
  }
}

// ============================================================
// L2: Prompt soft switch (design D5)
// ============================================================

const NO_THINK_SWITCH = '/no_think';

/**
 * When the L1 parameter path is unavailable (no mapping hit or cached rejection) and the model belongs to the qwen3 hybrid series,
 * append /no_think to the end of the system prompt (Qwen3 official soft switch; not injected for other models).
 */
export function appendNoThinkSoftSwitch(
  systemPrompt: string,
  provider: ThinkingControlProvider,
): string {
  if (provider.enableThinking === true) return systemPrompt;
  if (!/qwen3/i.test(provider.modelName || '')) return systemPrompt;
  // Thinking-only models (qwen3-*-thinking-*) ignore the soft switch, so do not inject meaningless text
  if (isThinkingOnlyModelName(provider.modelName)) return systemPrompt;
  if (resolveThinkingParams(provider) !== undefined) return systemPrompt;
  if (systemPrompt.includes(NO_THINK_SWITCH)) return systemPrompt;
  return `${systemPrompt}\n${NO_THINK_SWITCH}`;
}

// ============================================================
// Response metadata extraction (design D7)
// ============================================================

/** Accepts only finite numbers. Missing, NaN, Infinity, and non-numbers are treated as not returned without estimation. */
function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/** Extracts thinking metadata from OpenAI-compatible responses, shared by openai/azureOpenai */
export function extractOpenAIResponseMeta(
  completion: any,
): TranslationResponseMeta {
  const message = completion?.choices?.[0]?.message;
  const reasoningContent = message?.reasoning_content;
  const content = typeof message?.content === 'string' ? message.content : '';
  return {
    reasoningContentPresent:
      typeof reasoningContent === 'string' && reasoningContent.trim() !== '',
    reasoningTokens:
      completion?.usage?.completion_tokens_details?.reasoning_tokens || 0,
    completionTokens: completion?.usage?.completion_tokens || 0,
    contentThinkTagPresent: /<think>/i.test(content),
    promptTokens: finiteTokenCount(completion?.usage?.prompt_tokens),
  };
}

/** Extracts thinking metadata from Ollama chat responses. prompt_eval_count / eval_count are recorded only when finite numbers. */
export function extractOllamaResponseMeta(
  data:
    | {
        message?: { thinking?: unknown; content?: string };
        prompt_eval_count?: unknown;
        eval_count?: unknown;
      }
    | null
    | undefined,
): TranslationResponseMeta {
  const message = data?.message;
  const content = message?.content?.trim();
  return {
    reasoningContentPresent:
      typeof message?.thinking === 'string' && message.thinking.trim() !== '',
    contentThinkTagPresent: /<think>/i.test(content || ''),
    promptTokens: finiteTokenCount(data?.prompt_eval_count),
    completionTokens: finiteTokenCount(data?.eval_count),
  };
}
