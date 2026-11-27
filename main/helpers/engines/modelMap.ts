/**
 * Explicit mapping from ggml model names (after stripping quantization suffixes) to faster-whisper (CT2) repo/directory names.
 * Explicit mapping is preferred over implicit regexes to handle edge cases like large-v3-turbo and support future columns.
 *
 * This module is intentionally kept pure (no electron/store dependencies) so unit tests can import it directly.
 */
export const GGML_TO_CT2: Record<string, string> = {
  tiny: 'tiny',
  'tiny.en': 'tiny.en',
  base: 'base',
  'base.en': 'base.en',
  small: 'small',
  'small.en': 'small.en',
  medium: 'medium',
  'medium.en': 'medium.en',
  'large-v1': 'large-v1',
  'large-v2': 'large-v2',
  'large-v3': 'large-v3',
  'large-v3-turbo': 'large-v3-turbo',
};

/**
 * Resolve a ggml model name (possibly with a quantization suffix like -q5_0) to a faster-whisper model name.
 * Falls back to the original name (after stripping the suffix) and logs a warning if not found in the map, avoiding hard failures.
 */
export function toFasterWhisperModel(model?: string): string {
  const base = (model || 'base').toLowerCase().replace(/-q\d+_\d+$/, '');
  const mapped = GGML_TO_CT2[base];
  if (mapped) return mapped;
  console.warn(
    `faster-whisper model name "${base}" not in GGML_TO_CT2 map, using as-is`,
  );
  return base;
}
