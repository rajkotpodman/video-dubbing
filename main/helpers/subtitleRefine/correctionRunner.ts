import type { ActivityObserver } from '../../../types/taskActivity';
/**
 * Correction pass orchestrator (Pass B, design D7): cue texts -> shared correction service (anchored protocol) -> write back.
 * **Non-pure logic layer** (depends on translation client / task context), not exported via index.ts.
 *
 * Invariant (spec: ai-subtitle-correction): only replaces cue text slots; output count and
 * start/end timestamps match the input strictly (enforced by construction); failed/misaligned/empty
 * items preserve original text.
 */

import type { TokenTriple } from '../subtitleSegmentation';
import { logMessage } from '../storeManager';
import { TaskCancelledError } from '../taskContext';
import { runSubtitleCorrection } from '../subtitleCorrectionService';
import { TRANSLATOR_MAP } from '../../translate/services/translationProvider';
import type { Provider, TranslatorFunction } from '../../translate/types';

export interface AiCorrectionParams {
  onActivity?: ActivityObserver;
  cues: TokenTriple[];
  formData: Record<string, unknown>;
  provider: Provider;
  signal?: AbortSignal;
  /** Low-confidence word annotations (derived from sidecar word probabilities under Tier 'word'). */
  suspectWords?: string[];
  onProgress?: (processed: number, total: number) => void;
}

export interface AiCorrectionOutcome {
  cues: TokenTriple[];
  /** Number of entries whose text actually changed. */
  changed: number;
  /** Overall degraded flag (provider unavailable, etc.): cues match input verbatim. */
  degraded: boolean;
  failedCount?: number;
}

/** Models occasionally include line breaks in corrected text: collapse to spaces within a single cue to avoid delivery-layer formatting disruption. */
function sanitizeCorrectedText(text: string): string {
  return text.replace(/\s*\r?\n+\s*/g, ' ').trim();
}

export async function runAiCorrection(
  params: AiCorrectionParams,
): Promise<AiCorrectionOutcome> {
  const { cues, formData, provider, signal, suspectWords, onProgress } = params;
  if (cues.length === 0) return { cues, changed: 0, degraded: false };

  const translator = TRANSLATOR_MAP[
    provider?.type as keyof typeof TRANSLATOR_MAP
  ] as unknown as TranslatorFunction | undefined;
  if (!provider?.isAi || !translator) {
    logMessage(
      `AI correction degraded: provider ${provider?.name ?? '(none)'} is not an AI provider`,
      'warning',
    );
    return { cues, changed: 0, degraded: true };
  }

  // Transcript correction: language is the source language (no target language semantics; pass same value to satisfy translator signature).
  const sourceLanguage = String(formData?.sourceLanguage ?? 'auto');
  const items = cues.map((cue, i) => ({
    id: String(i + 1),
    index: i,
    source: cue?.[2] ?? '',
  }));

  const { results, cancelled } = await runSubtitleCorrection({
    items,
    provider,
    translator,
    mode: 'transcript',
    protocol: 'anchored',
    sourceLanguage,
    targetLanguage: sourceLanguage,
    batchSize: Math.max(1, Math.floor(Number(provider.batchSize) || 10)),
    maxRetries: 2,
    signal,
    useGlossary: true,
    glossaryIds: formData?.glossaryIds as string[] | undefined,
    glossaryLabel: 'AI Subtitle Correction',
    suspectWords,
    fillerPolicy:
      formData.subtitleFillerPolicy === 'preserve' ||
      formData.subtitleFillerPolicy === 'remove-hesitations'
        ? formData.subtitleFillerPolicy
        : undefined,
    onActivity: params.onActivity,
    onBatchProgress: (info) =>
      onProgress?.(info.processedCount, info.totalCount),
  });
  if (cancelled) throw new TaskCancelledError();

  const byIndex = new Map(results.map((r) => [r.index ?? -1, r]));
  let changed = 0;
  let errorCount = 0;
  const out: TokenTriple[] = cues.map((cue, i): TokenTriple => {
    const r = byIndex.get(i);
    if (r?.status !== 'success') errorCount += 1;
    const corrected =
      r?.status === 'success' ? sanitizeCorrectedText(r.corrected) : '';
    const text = corrected || (cue?.[2] ?? '');
    if (text !== cue?.[2]) changed += 1;
    // Replace text slot only: entry count and start/end timestamps match input strictly (spec invariant).
    return [cue?.[0] ?? '', cue?.[1] ?? '', text];
  });

  const degraded = errorCount >= items.length;
  logMessage(
    `AI correction done: ${changed}/${cues.length} entries changed, errors ${errorCount}${degraded ? ' (degraded)' : ''}`,
    degraded ? 'warning' : 'info',
  );
  return { cues: out, changed, degraded, failedCount: errorCount };
}
