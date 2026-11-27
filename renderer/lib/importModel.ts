/**
 * Unified renderer-layer wrapper for "Import model from local folder".
 * Invokes the main-process importModel IPC and normalizes the result into ImportOutcome;
 * UI copy and refreshes are handled by each engine panel under its own i18n namespace (avoiding type coupling from passing t).
 */
export type ImportOutcome =
  | { kind: 'success' }
  | { kind: 'canceled' }
  | { kind: 'invalid-layout'; missing: string[] }
  | { kind: 'error'; message: string };

export async function importModelFromFolder(
  engine:
    | 'funasr'
    | 'qwen'
    | 'fireRedAsr'
    | 'parakeet'
    | 'fasterWhisper'
    | 'speakerDiarization',
  modelId: string,
): Promise<ImportOutcome> {
  try {
    const r = await window?.ipc?.invoke('importModel', { engine, modelId });
    if (r?.success) return { kind: 'success' };
    if (r?.canceled) return { kind: 'canceled' };
    if (r?.reason === 'invalid-layout') {
      return { kind: 'invalid-layout', missing: r.missing || [] };
    }
    return { kind: 'error', message: r?.error || r?.reason || 'unknown' };
  } catch (e) {
    return { kind: 'error', message: String(e) };
  }
}
