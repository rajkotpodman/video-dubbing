/**
 * Unified fallback chain for structured output (response_format).
 *
 * Different AI services vary in their support for response_format; at runtime it silently
 * downgrades step by step along json_schema -> json_object -> disabled.
 * The fallback determination logic originates from PR #328 by @nightt5879 (fixing issue #326),
 * which was previously implemented separately in openai.ts / ollama.ts and is consolidated here into a shared runner.
 * Credit & sincere thanks to @nightt5879.
 *
 * Strict mode (provider.strictStructuredOutput):
 * The provider test panel's "Auto Detect" needs to know the actual success/failure of each mode,
 * so silent fallback is disabled and failures are thrown directly, allowing the renderer layer to retry mode by mode and write the probed result back to config.
 * The production translation pipeline does not pass this field, keeping runtime fallback behavior unchanged.
 */

import {
  STRUCTURED_OUTPUT_MODES,
  StructuredOutputMode,
} from '../../types/provider';
import { isTaskCancelledError } from '../helpers/taskContext';

export { STRUCTURED_OUTPUT_MODES };
export type { StructuredOutputMode };

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Determines whether the error indicates "service does not support structured output (response_format)",
 * used to automatically fall back and retry when a third-party OpenAI-compatible service rejects structured output.
 */
export function isStructuredOutputUnsupportedError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  const mentionsStructuredOutput =
    message.includes('response_format') ||
    message.includes('json_schema') ||
    message.includes('json_object') ||
    message.includes('structured output');

  if (!mentionsStructuredOutput) {
    return false;
  }

  return [
    'unsupported',
    'not support',
    'invalid',
    'unrecognized',
    'unknown',
    'not allowed',
    'extra_forbidden',
    '\u4e0d\u652f\u6301',
    '\u65e0\u6548',
    '\u672a\u77e5',
    '\u4e0d\u5141\u8bb8',
  ].some((keyword) => message.includes(keyword));
}

/**
 * Resolves the effective structured output mode:
 * structuredOutput (valid value) takes precedence, followed by legacy useJsonMode flag compatibility, and finally the caller's default.
 */
export function resolveStructuredOutputMode(
  provider: {
    structuredOutput?: string;
    useJsonMode?: boolean;
  },
  defaultMode: StructuredOutputMode = 'json_object',
): StructuredOutputMode {
  if (
    provider.structuredOutput &&
    (STRUCTURED_OUTPUT_MODES as string[]).includes(provider.structuredOutput)
  ) {
    return provider.structuredOutput as StructuredOutputMode;
  }
  if (provider.useJsonMode === false) return 'disabled';
  return defaultMode;
}

export interface StructuredOutputFallbackOptions<T> {
  /** Starting mode; the fallback chain consists of the remaining modes after it in STRUCTURED_OUTPUT_MODES */
  startMode: StructuredOutputMode;
  /** Strict mode: no fallback, throws the first error directly (used for test auto-detection) */
  strict?: boolean;
  /** Cancellation signal: cancelled requests do not participate in fallback */
  signal?: AbortSignal;
  /** Execute a single request using the specified mode */
  attempt: (mode: StructuredOutputMode) => Promise<T>;
  /** Whether a failure in a given mode warrants falling back and retrying with the next mode */
  shouldFallback: (from: StructuredOutputMode, error: unknown) => boolean;
  /** Notification on fallback (used for logging) */
  onFallback?: (
    from: StructuredOutputMode,
    to: StructuredOutputMode,
    error: unknown,
  ) => void;
}

/**
 * Executes a request along the fallback chain: tries progressively more relaxed modes starting from startMode,
 * and throws the current error if all fail or fallback conditions are not met.
 */
export async function runWithStructuredOutputFallback<T>(
  options: StructuredOutputFallbackOptions<T>,
): Promise<T> {
  const { startMode, strict, signal, attempt, shouldFallback, onFallback } =
    options;
  const startIndex = STRUCTURED_OUTPUT_MODES.indexOf(startMode);
  const chain =
    startIndex >= 0 ? STRUCTURED_OUTPUT_MODES.slice(startIndex) : [startMode];

  let lastError: unknown;
  for (let i = 0; i < chain.length; i++) {
    const mode = chain[i];
    try {
      return await attempt(mode);
    } catch (error) {
      lastError = error;
      const next = chain[i + 1];
      if (
        strict ||
        !next ||
        signal?.aborted ||
        isTaskCancelledError(error) ||
        !shouldFallback(mode, error)
      ) {
        throw error;
      }
      onFallback?.(mode, next, error);
    }
  }
  throw lastError;
}
