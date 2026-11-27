import type { ResolvedGlossaryEntry } from '../../../types/glossary';
import type { ProviderFallbackRunner } from '../services/providerFallback';
import type { ActivityObserver } from '../../../types/taskActivity';

export interface Subtitle {
  id: string;
  startEndTime: string;
  content: string[];
}

export interface TranslationResult {
  id: string;
  startEndTime: string;
  sourceContent: string;
  targetContent: string;
  translationStatus?: 'success' | 'failed';
  translationError?: string;
}

export interface TranslationConfig {
  onActivity?: ActivityObserver;
  sourceLanguage: string;
  targetLanguage: string;
  provider: Provider;
  translator: TranslatorFunction;
  glossaryEntries?: ResolvedGlossaryEntry[];
  subtitleTranslationStyle?: 'neutral' | 'conversational';
  /** Glossary source label; when omitted, match logs keep the legacy wording. */
  glossarySourceLabel?: string;
  /** Full-read summary body; only injected into the system prompt for AI translation. */
  episodeSummary?: string;
  /** Stable reason code when no summary is available, used for logging. */
  summarySkipReason?: string;
  signal?: AbortSignal;
  /** Fallback instances tried sequentially within the same task; candidates must match provider.type. */
  fallbackProviders?: Provider[];
  /** Task-level fallback state machine already created by translationProvider. */
  fallbackRunner?: ProviderFallbackRunner;
  /** User notification / log callback invoked when switching provider instances. */
  onProviderFallback?: (event: {
    from: Provider;
    to: Provider;
    reason: string;
  }) => void;
  /** Thinking metadata collector injected by the test panel (openspec: ai-thinking-mode-control D7) */
  onResponseMeta?: (meta: TranslationResponseMeta) => void;
}

export type TranslatorFunction = (
  text: string | string[],
  config: any,
  from: string,
  to: string,
  options?: TranslationRequestOptions,
) => Promise<string | string[]>;

/**
 * Thinking metadata from the translation response (openspec: ai-thinking-mode-control D7).
 * Passed back by the service layer via onResponseMeta after receiving the raw response,
 * so the test panel can display the thinking status badge.
 */
export interface TranslationResponseMeta {
  /** Whether the dedicated thinking field (reasoning_content / ollama message.thinking) is non-empty */
  reasoningContentPresent?: boolean;
  /** usage.completion_tokens_details.reasoning_tokens */
  reasoningTokens?: number;
  completionTokens?: number;
  /** Input tokens (usage.prompt_tokens / ollama prompt_eval_count); remains undefined if not returned */
  promptTokens?: number;
  /** Whether thinking is inlined into content (<think> tag), also treated as thinking having occurred */
  contentThinkTagPresent?: boolean;
}

export interface TranslationRequestOptions {
  signal?: AbortSignal;
  /**
   * Per-attempt timeout (ms) for the OpenAI-compatible SDK services.
   * The SDK waits 10 minutes per attempt and re-sends a timed-out request
   * twice, so a stalled request can hold its caller for 30 minutes (#507).
   * Unset keeps the SDK default; services without an SDK ignore it.
   */
  timeoutMs?: number;
  /**
   * SDK-level re-sends after a transient failure (timeout, 429, 5xx) for the
   * OpenAI-compatible services. Unset keeps the SDK default (2). Callers that
   * can live without the answer (an optional retry) set 0.
   */
  maxRetries?: number;
  /** Fallback scheduler hook for each SDK request, including format retries. */
  beforeRequest?: () => Promise<void>;
  /** Non-AI translation services that support native terminology parameters can read the current batch's glossary. */
  glossaryEntries?: ResolvedGlossaryEntry[];
  /**
   * Dynamically generated per-batch response JSON Schema (design D1).
   * When provided, the service layer prefers it in json_schema mode (locking the batch key set);
   * when omitted, each service falls back to its static schema behavior (backward compatible).
   */
  responseJsonSchema?: Record<string, unknown>;
  /**
   * Response metadata callback (openspec: ai-thinking-mode-control D7):
   * Omitted on production translation paths (zero overhead); passed by the test panel to determine whether thinking actually occurred.
   */
  onResponseMeta?: (meta: TranslationResponseMeta) => void;
}

export interface Provider {
  type: string;
  id: string;
  name: string;
  isAi: boolean;
  prompt?: string;
  systemPrompt?: string;
  useBatchTranslation?: boolean;
  batchSize?: number;
  batchConcurrency?: number;
  [key: string]: any;
}
