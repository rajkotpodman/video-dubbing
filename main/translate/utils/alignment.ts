/**
 * Alignment validation and targeted single-entry repair request construction for AI batch translation (pure logic, no Electron dependencies).
 *
 * Background (openspec: ai-translation-alignment): Models can merge adjacent subtitles when translating,
 * causing translations to shift across lines — the count matches, but entries map to the wrong lines.
 * Echo anchoring has the model return {src: sourceEcho, tr: translation} per entry; comparing the echo
 * against the true source deterministically detects misalignment, and misaligned, empty, or suspected
 * untranslated entries undergo context-aware single-entry targeted repair translation.
 */

import type { Subtitle } from '../types';
import type { AnchoredTranslationResponse } from './aiResponseParser';
import { ECHO_SIMILARITY_THRESHOLD, textSimilarity } from './similarity';
import { makeBatchSchema } from '../constants/schema';
import {
  classifyUntranslatedEvidence,
  isExactSourceCopyCandidate,
} from './untranslated';

export interface BatchValidation {
  /** Translations that passed validation (id -> translation) */
  accepted: Record<string, string>;
  /** Entry IDs that did not obtain a trustworthy translation and require targeted repair */
  flagged: string[];
  /** Number of entries with echo that were compared (for observability) */
  echoChecked: number;
  /** Entry IDs whose translation is suspected to still be the source text */
  untranslated: string[];
  /** Exact-copy entry IDs escalated to repair based on batch-level evidence */
  promotedExactCopies: string[];
  /** Weak-evidence same-script / title-like entry IDs that are logged only and not sent for repair individually */
  weakUntranslated: string[];
}

export interface BatchValidationOptions {
  sourceLanguage?: string;
  targetLanguage?: string;
}

/** Require at least two strong-evidence entries so an occasional copy is not amplified to the entire batch. */
export const BATCH_COPY_MIN_STRONG_EVIDENCE = 2;

/** Expresses "strictly more than one third" precisely, avoiding missing 4/10 from ceil() followed by >. */
export function exceedsOneThird(count: number, total: number): boolean {
  return total > 0 && count > 0 && count * 3 > total;
}

export function hasStrongBatchCopyEvidence(
  strongCopyCount: number,
  batchSize: number,
): boolean {
  return (
    strongCopyCount >= BATCH_COPY_MIN_STRONG_EVIDENCE &&
    exceedsOneThird(strongCopyCount, batchSize)
  );
}

/**
 * Echo-anchoring validation (design D4/D5):
 * - Entries with echo ({src, tr}): accepted only when similarity between echo and actual source >= threshold;
 *   otherwise treated as merge/shift misalignment (count may still match while rows are shifted).
 * - Regardless of echo or plain-string protocol, whenever targetLanguage is known and sourceLanguage is
 *   unknown or differs from targetLanguage, translations with strong evidence of copying the source are rejected.
 * - Missing or empty translations are always flagged for repair.
 */
export function validateAnchoredBatch(
  parsed: AnchoredTranslationResponse,
  batch: Subtitle[],
  echoEnabled: boolean,
  options: BatchValidationOptions = {},
): BatchValidation {
  const accepted: Record<string, string> = {};
  const flagged: string[] = [];
  const untranslated: string[] = [];
  const strongUntranslated: string[] = [];
  const exactCopyCandidates: string[] = [];
  const promotedExactCopies: string[] = [];
  const weakUntranslated: string[] = [];
  let echoChecked = 0;

  for (const subtitle of batch) {
    const sourceText = subtitle.content.join('\n');
    const entry = parsed[subtitle.id];

    // Pass through empty source entries directly so "no content" is not misclassified as a translation failure
    if (!sourceText.trim()) {
      accepted[subtitle.id] = entry?.translation ?? '';
      continue;
    }

    if (!entry || !entry.translation.trim()) {
      flagged.push(subtitle.id);
      continue;
    }

    if (echoEnabled && entry.hasEcho) {
      echoChecked++;
      const similarity = textSimilarity(entry.srcEcho ?? '', sourceText);
      if (similarity < ECHO_SIMILARITY_THRESHOLD) {
        flagged.push(subtitle.id);
        continue;
      }
    }

    const evidence = classifyUntranslatedEvidence(
      sourceText,
      entry.translation,
      options.sourceLanguage,
      options.targetLanguage,
    );
    if (evidence === 'strong') {
      flagged.push(subtitle.id);
      untranslated.push(subtitle.id);
      strongUntranslated.push(subtitle.id);
      continue;
    }
    if (evidence === 'weak') weakUntranslated.push(subtitle.id);

    accepted[subtitle.id] = entry.translation;
    if (
      isExactSourceCopyCandidate(
        sourceText,
        entry.translation,
        options.sourceLanguage,
        options.targetLanguage,
      )
    ) {
      exactCopyCandidates.push(subtitle.id);
    }
  }

  if (hasStrongBatchCopyEvidence(strongUntranslated.length, batch.length)) {
    for (const id of exactCopyCandidates) {
      delete accepted[id];
      const weakIndex = weakUntranslated.indexOf(id);
      if (weakIndex >= 0) weakUntranslated.splice(weakIndex, 1);
      flagged.push(id);
      untranslated.push(id);
      promotedExactCopies.push(id);
    }

    const batchOrder = new Map(
      batch.map((subtitle, index) => [subtitle.id, index]),
    );
    const byBatchOrder = (left: string, right: string) =>
      (batchOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (batchOrder.get(right) ?? Number.MAX_SAFE_INTEGER);
    flagged.sort(byBatchOrder);
    untranslated.sort(byBatchOrder);
  }

  return {
    accepted,
    flagged,
    echoChecked,
    untranslated,
    promotedExactCopies,
    weakUntranslated,
  };
}

export const REPAIR_MAX_ATTEMPTS = 3;
export const REPAIR_CONTEXT_RADIUS = 2;

export interface RepairRequest {
  prompt: string;
  schema: Record<string, unknown>;
}

/**
 * Builds a single-entry targeted repair request (design D7):
 * includes +/-2 neighboring source lines and accepted translations as context, with a single-key schema locking output.
 * Prompt note (lesson from testing): context must be marked "for reference only, do not translate" and the target
 * line must be quoted separately, otherwise smaller models may translate the wrong entry.
 */
export function buildRepairRequest(
  subtitle: Subtitle,
  batch: Subtitle[],
  accepted: Record<string, string>,
  targetLanguageName: string,
): RepairRequest {
  const index = batch.findIndex((item) => item.id === subtitle.id);
  const contextLines: string[] = [];
  const start = Math.max(0, index - REPAIR_CONTEXT_RADIUS);
  const end = Math.min(batch.length - 1, index + REPAIR_CONTEXT_RADIUS);
  for (let j = start; j <= end; j++) {
    if (j === index) continue;
    const neighbor = batch[j];
    const neighborSource = neighbor.content.join('\n');
    if (!neighborSource.trim()) continue;
    const neighborTranslation = accepted[neighbor.id];
    contextLines.push(
      `- ${neighborSource}${neighborTranslation ? ` => ${neighborTranslation}` : ''}`,
    );
  }

  const sourceText = subtitle.content.join('\n');
  const contextBlock = contextLines.length
    ? `Below are the source texts and completed translations of adjacent subtitles (for context and terminology reference only; do not translate them):\n${contextLines.join('\n')}\n\n`
    : '';
  const prompt =
    `${contextBlock}Now please translate ONLY the following single subtitle into ${targetLanguageName}.` +
    ` Do not merge or split it, do not output any explanation, and do not copy the source text verbatim as the translation (except for numbers, URLs, proper nouns, and other content that does not require translation):\n"${sourceText}"\n\n` +
    `Return ONLY a JSON object: {"${subtitle.id}": "${targetLanguageName} translation of this subtitle"}`;

  return {
    prompt,
    schema: makeBatchSchema([subtitle.id], { echo: false }),
  };
}
