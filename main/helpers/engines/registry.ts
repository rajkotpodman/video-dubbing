import { builtinEngineAdapter } from './builtinEngine';
import { fasterWhisperEngineAdapter } from './fasterWhisperEngine';
import { funasrEngineAdapter } from './funasrEngine';
import { qwenEngineAdapter } from './qwenEngine';
import { fireRedEngineAdapter } from './fireRedEngine';
import { parakeetEngineAdapter } from './parakeetEngine';
import { localCliEngineAdapter } from './localCliEngine';
import { cloudAsrEngineAdapter } from './cloudAsrEngine';
import type { TranscriptionEngine } from '../../../types/engine';
import type { TranscriptionEngineAdapter } from './types';

const adapters: TranscriptionEngineAdapter[] = [
  builtinEngineAdapter,
  fasterWhisperEngineAdapter,
  funasrEngineAdapter,
  qwenEngineAdapter,
  fireRedEngineAdapter,
  parakeetEngineAdapter,
  localCliEngineAdapter,
  cloudAsrEngineAdapter,
];

export function getEngineAdapter(
  id: TranscriptionEngine,
): TranscriptionEngineAdapter | undefined {
  return adapters.find((a) => a.id === id);
}

/**
 * Per-task engine resolution: `transcriptionEngine` carried by task formData takes precedence
 * (and must be a known engine), falling back to `builtin`. Engines are per-task and no longer read global settings.
 */
export function resolveEngineIdForTask(formData?: {
  transcriptionEngine?: TranscriptionEngine;
}): TranscriptionEngine {
  const fromTask = formData?.transcriptionEngine;
  if (fromTask && getEngineAdapter(fromTask)) return fromTask;
  return 'builtin';
}

export function getEngineAdapterForTask(formData?: {
  transcriptionEngine?: TranscriptionEngine;
}): TranscriptionEngineAdapter {
  return (
    getEngineAdapter(resolveEngineIdForTask(formData)) ?? builtinEngineAdapter
  );
}

export function listEngineAdapters(): TranscriptionEngineAdapter[] {
  return adapters;
}
