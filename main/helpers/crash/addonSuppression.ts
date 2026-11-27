/**
 * Apply circuit-breaker results to the whisper addon candidate list: filter out suppressed entries,
 * explain why, and produce an actionable error when all candidates are suppressed.
 * Pure logic with no electron or store dependencies; addonLoader only passes in candidates and language.
 */
import { candidateKey, type Suppression } from './breaker';

export interface LoaderCandidateLike {
  backend: string;
  variant: string | null;
  source: string;
  path: string;
}

export const candidateKeyOf = (c: LoaderCandidateLike): string =>
  candidateKey(c.source, c.backend, c.variant);

export interface SkippedCandidate<C> {
  candidate: C;
  suppression: Suppression;
}

/** Partition candidates into usable and suppressed while preserving original priority order. */
export function partitionCandidates<C extends LoaderCandidateLike>(
  candidates: C[],
  lookup: (key: string) => Suppression | null,
): { usable: C[]; skipped: Array<SkippedCandidate<C>> } {
  const usable: C[] = [];
  const skipped: Array<SkippedCandidate<C>> = [];
  for (const candidate of candidates) {
    const suppression = lookup(candidateKeyOf(candidate));
    if (suppression) skipped.push({ candidate, suppression });
    else usable.push(candidate);
  }
  return { usable, skipped };
}

/** One-line summary written to logs and "load failure details" (English, consistent with other load errors). */
export function describeSuppressed(s: Suppression): string {
  const why =
    s.reason === 'isa'
      ? 'the CPU does not support an instruction set the addon needs'
      : s.evidence === 'weak'
        ? 'the app ended abnormally twice in a row while it was running'
        : 'it crashed the app';
  return `Suppressed after a previous run (${why})${s.detail ? `: ${s.detail}` : ''}`;
}

/** GPU fingerprint: GPU names + NVIDIA driver version. Prior crash records should be re-validated whenever GPU or driver changes. */
export function gpuFingerprint(env: {
  gpus?: Array<{ name: string }>;
  nvidia?: { gpuSupport?: { driverVersion?: string | null } } | null;
}): string {
  const names = (env.gpus ?? [])
    .map((g) => g.name)
    .filter(Boolean)
    .sort()
    .join(' / ');
  const driver = env.nvidia?.gpuSupport?.driverVersion ?? '';
  return `${names}@${driver}`;
}

export class WhisperUnavailableError extends Error {
  readonly code = 'WHISPER_SUPPRESSED';
  constructor(
    message: string,
    /** isa: CPU instruction set unsupported; crash: other crashes */
    readonly reason: 'isa' | 'crash',
  ) {
    super(message);
    this.name = 'WhisperUnavailableError';
  }
}

export type MessageLanguage = 'zh' | 'en';

function backendNames(skipped: Array<SkippedCandidate<LoaderCandidateLike>>) {
  const names = skipped.map(({ candidate: c }) =>
    c.variant && c.variant !== c.backend
      ? `${c.backend} ${c.variant}`
      : c.backend,
  );
  return [...new Set(names)].join(', ');
}

/**
 * Error thrown when all candidates are suppressed.
 * GPU-only mode preserves the "do not silently fall back to CPU" semantics: still throws, explaining why;
 * other modes guide the user toward cloud transcription.
 */
export function buildAllSuppressedError(
  skipped: Array<SkippedCandidate<LoaderCandidateLike>>,
  options: { language: MessageLanguage; gpuOnly: boolean },
): WhisperUnavailableError {
  const isa = skipped.some(
    ({ suppression: s }) => s.scope === 'family' && s.reason === 'isa',
  );
  const names = backendNames(skipped);
  const detail = skipped.find(({ suppression }) => suppression.detail)
    ?.suppression.detail;
  void options.language;

  let message: string;
  if (isa) {
    message = `The built-in speech recognition addon crashed on this computer${detail ? ` (${detail})` : ''}, usually because the CPU lacks an instruction set it needs. It was disabled so the app does not keep crashing. Use cloud transcription or another engine; after changing hardware or upgrading, use "Retry disabled backends" in the GPU acceleration settings.`;
  } else if (options.gpuOnly) {
    message = `GPU acceleration unavailable in GPU-only mode: ${names} crashed the app during a previous run and was disabled. Switch to Auto mode to use the CPU, or use "Retry disabled backends" in the GPU acceleration settings.`;
  } else {
    message = `The speech recognition addon (${names}) crashed the app during a previous run and was disabled, so no backend is available. Use cloud transcription, or use "Retry disabled backends" in the GPU acceleration settings.`;
  }
  return new WhisperUnavailableError(message, isa ? 'isa' : 'crash');
}
