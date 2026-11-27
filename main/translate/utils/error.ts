/**
 * Check whether an error is configuration-related.
 * Configuration errors should abort the task immediately without retrying.
 */
export function isConfigurationError(error: Error): boolean {
  const errorMessage = error.message.toLowerCase();

  // Explicit configuration error patterns
  const explicitConfigErrors = [
    'missingkeyorsecret',
    'api key is required',
    'openai api key is required',
    'not supported language',
    'missing api key',
    'invalid api key',
    'api key not valid',
    'invalid credentials',
    'configuration error',
    'missing configuration',
    '\u8bf7\u5148\u914d\u7f6e',
  ];

  // Authentication-related error patterns
  const authErrors = [
    'unauthorized',
    'authentication failed',
    'access denied',
    'forbidden',
    '401',
    '403',
  ];

  // Check for explicit configuration errors
  const hasExplicitConfigError = explicitConfigErrors.some((pattern) =>
    errorMessage.includes(pattern),
  );

  // Check for authentication errors (excluding network-related auth issues)
  const hasAuthError =
    authErrors.some((pattern) => errorMessage.includes(pattern)) &&
    !errorMessage.includes('network') &&
    !errorMessage.includes('timeout');

  // Check configuration error patterns in the original error message (case-sensitive)
  const hasOriginalConfigError = [
    'missingKeyOrSecret',
    'OpenAI API key is required',
    'not supported language',
    'API key not valid',
  ].some((pattern) => error.message.includes(pattern));

  return hasExplicitConfigError || hasAuthError || hasOriginalConfigError;
}

/**
 * Determine whether it is worth falling back to a backup instance of the same type.
 *
 * Authentication, quota, rate-limit, and transient network errors usually only mean the
 * current instance is unavailable; language, model, and request-format errors cannot be
 * fixed by switching keys and must preserve the original error for the user.
 */
export function isFallbackEligibleError(error: unknown): boolean {
  const raw = (error instanceof Error ? error.message : String(error ?? ''))
    .toLowerCase()
    .trim();
  if (!raw) return false;

  const explicitNonFallbackErrors = [
    'aborted',
    'aborterror',
    'cancelled',
    'canceled',
    'task cancelled',
    'not supported language',
    'unsupported language',
    'language not supported',
    'missing configuration',
    'configuration error',
    'api key is required',
    'missing api key',
    'missingkeyorsecret',
    'invalid model',
    'model not found',
    'invalid request',
    'bad request',
    'response_format',
    'structured output',
    'invalid parameter',
    'unsupported parameter',
    'parameter error',
  ];
  if (explicitNonFallbackErrors.some((pattern) => raw.includes(pattern))) {
    return false;
  }

  const statusValue = Number(
    (error as any)?.status ??
      (error as any)?.statusCode ??
      (error as any)?.response?.status,
  );
  const statusMatch = raw.match(
    /(?:^|:\s*|http\s*(?:status\s*)?|status(?:\s+code)?\s*)(4\d\d|5\d\d)\b/,
  );
  const status =
    Number.isFinite(statusValue) && statusValue > 0
      ? statusValue
      : statusMatch
        ? Number(statusMatch[1])
        : 0;
  if (
    status === 401 ||
    status === 403 ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  ) {
    return true;
  }

  return [
    'unauthorized',
    'forbidden',
    'access denied',
    'authentication failed',
    'auth failed',
    'invalid credentials',
    'invalid api key',
    'incorrect api key',
    'api key not valid',
    'quota',
    'rate limit',
    'ratelimit',
    'too many requests',
    'insufficient balance',
    'insufficient_quota',
    'insufficient quota',
    'billing hard limit',
    'credit balance',
    'econnreset',
    'econnrefused',
    'enotfound',
    'eai_again',
    'etimedout',
    'timeout',
    'timed out',
    'connection error',
    'fetch failed',
    'network error',
    'socket hang up',
    'service unavailable',
    'bad gateway',
    'gateway timeout',
    'network connection failed',
    'limit exceeded',
    'requestlimit',
    'throttling',
    'account overdue',
    '\u7f51\u7edc\u8fde\u63a5\u5931\u8d25',
    '\u7f51\u7edc\u9519\u8bef',
    '\u9274\u6743\u5931\u8d25',
    '\u8bbf\u95ee\u88ab\u62d2\u7edd',
    '\u6743\u9650\u4e0d\u8db3',
    '\u8bf7\u6c42\u8d85\u65f6',
    '\u670d\u52a1\u4e0d\u53ef\u7528',
    '\u8bf7\u6c42\u8fc7\u4e8e\u9891\u7e41',
    '\u9891\u7387\u9650\u5236',
    '\u4f59\u989d\u4e0d\u8db3',
    '\u989d\u5ea6\u4e0d\u8db3',
    '\u914d\u989d\u4e0d\u8db3',
  ].some((pattern) => raw.includes(pattern));
}

/** Prefix written to targetContent when batch translation fails */
const TRANSLATION_FAILURE_PREFIX = '[\u7ffb\u8bd1\u5931\u8d25:';

export function extractTranslationFailure(
  text: string | undefined | null,
): string | null {
  if (!text || !text.trim()) return 'empty translation result';
  const trimmed = text.trim();
  if (!trimmed.startsWith(TRANSLATION_FAILURE_PREFIX)) return null;
  const inner = trimmed
    .slice(TRANSLATION_FAILURE_PREFIX.length)
    .replace(/\]\s*$/, '')
    .trim();
  return inner || trimmed;
}

export function assertValidTestTranslation(translation: string): void {
  const failure = extractTranslationFailure(translation);
  if (failure) {
    throw new Error(failure);
  }
}
