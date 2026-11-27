/**
 * Resolve a copyable download URL via the main process (by engine scope + model + currently selected source).
 *
 * URL construction logic is centralized in the main-process catalogs; the renderer only wraps a single IPC call
 * to avoid duplicate implementations drifting from the actual download URLs. On resolution failure (unknown model/source,
 * IPC error), returns null uniformly so the caller (tooltip copy button) can show a failure prompt.
 */
export type ModelUrlScope =
  | 'funasr'
  | 'qwen'
  | 'firered'
  | 'parakeet'
  | 'pyEngine';

export async function resolveModelDownloadUrl(
  scope: ModelUrlScope,
  source: string,
  modelId?: string,
  /** pyEngine scope only: cpu=default package, cuda=Full GPU package (affects the copied direct asset link). */
  variant?: 'cpu' | 'cuda',
): Promise<string | null> {
  try {
    const r = await window?.ipc?.invoke('resolveModelDownloadUrl', {
      scope,
      modelId,
      source,
      variant,
    });
    return r?.success && r.url ? (r.url as string) : null;
  } catch {
    return null;
  }
}
