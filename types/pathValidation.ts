/**
 * Storage path validation (shared between main and renderer processes, zero Electron/Node dependencies).
 *
 * Background: On Windows under non-UTF-8 locales, whisper.cpp / sherpa-onnx open
 * files using the ANSI codepage, so model paths containing CJK characters fail to
 * open directly, causing historical "model load failed" errors. All directory
 * selection entry points enforce a hard block.
 */

/**
 * Checks whether a string contains CJK characters.
 * Covers: CJK punctuation (U+3000-303F), Extension A (U+3400-4DBF), Unified Ideographs (U+4E00-9FFF),
 * Compatibility Ideographs (U+F900-FAFF), and Halfwidth/Fullwidth Forms (U+FF00-FFEF).
 * Intentionally allows non-ASCII characters without compatibility risks, such as Western diacritics.
 */
const CJK_PATTERN =
  /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

export function containsCjk(value: string): boolean {
  return CJK_PATTERN.test(value);
}

export type StoragePathValidation = { ok: true } | { ok: false; reason: 'cjk' };

/** Unified validation for directory selection entry points: rejects paths containing CJK characters. */
export function validateStoragePath(value: string): StoragePathValidation {
  if (containsCjk(value)) {
    return { ok: false, reason: 'cjk' };
  }
  return { ok: true };
}
