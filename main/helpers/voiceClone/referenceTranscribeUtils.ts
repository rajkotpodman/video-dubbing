/**
 * Pure utilities for voice clone reference text ASR (no Electron / ffmpeg dependencies, easy to unit test).
 */

/**
 * Heuristic size ordering from smallest CT2 / ggml model (tiny -> ... -> large).
 * Falls back to the first installed item if no match is found.
 */
export const WHISPER_MODEL_SIZE_ORDER = [
  'tiny',
  'tiny.en',
  'base',
  'base.en',
  'small',
  'small.en',
  'medium',
  'medium.en',
  'large-v1',
  'large-v2',
  'large-v3',
  'large-v3-turbo',
  'large',
] as const;

/** Strip ggml quantization suffix, match against preference order, and pick the smallest installed tier. */
export function pickSmallestWhisperModel(installed: string[]): string | null {
  if (!installed.length) return null;
  for (const pref of WHISPER_MODEL_SIZE_ORDER) {
    const hit = installed.find((m) => {
      const base = m.toLowerCase().replace(/-q\d+_\d+$/, '');
      return base === pref;
    });
    if (hit) return hit;
  }
  return installed[0];
}

/** Join segment texts; use fullwidth comma for Chinese and ', ' for others. */
export function joinSegmentTexts(
  segments: Array<{ text?: string } | unknown>,
  language: 'zh' | 'en',
): string {
  const parts = segments
    .map((s) => {
      if (Array.isArray(s)) return String(s[2] ?? '').trim();
      if (s && typeof s === 'object' && 'text' in s) {
        return String((s as { text?: string }).text ?? '').trim();
      }
      return '';
    })
    .filter(Boolean);
  return parts.join(language === 'zh' ? '\uFF0C' : ', ');
}
