const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const han = new RegExp('\\p{Script=Han}', 'u');
const whitespace = new RegExp('\\s', 'u');

/**
 * Tolerance buffer ratio (15%):
 * Allows slight fluctuations in character count for short sentences or normal speech rhythm
 * (e.g., Chinese reference value 8 allows up to 9.2, English reference value 20 allows up to 23),
 * avoiding a large number of unnecessary QC false positives caused by minor overruns (e.g., 1 extra character).
 */
export const SPEED_TOLERANCE_RATIO = 0.15;

export function subtitleHealth(
  text: string,
  start?: number,
  end?: number,
  language?: string,
) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // Count each line once without allocating an object array per grapheme.
  // Unicode graphemes still keep combining marks and emoji as single units.
  let readingCharacters = 0;
  const lengths = lines.map((line) => {
    let length = 0;
    const iterator = graphemes.segment(line)[Symbol.iterator]();
    let item = iterator.next();
    while (!item.done) {
      length++;
      // Reading speed (CPS) measures eye movement and cognitive load; whitespace characters (spaces/newlines/tabs) are excluded from the reading character count
      if (!whitespace.test(item.value.segment)) {
        readingCharacters++;
      }
      item = iterator.next();
    }
    return length;
  });
  const characters = lengths.reduce((total, length) => total + length, 0);
  const chinese =
    /^zh(?:$|[-_])/i.test(language || '') ||
    ((!language || language === 'auto') && han.test(text));
  const threshold = chinese ? 8 : 20;
  const duration = (end ?? NaN) - (start ?? NaN);
  const cps =
    Number.isFinite(duration) && duration > 0
      ? readingCharacters / duration
      : null;
  const maxCps = threshold * (1 + SPEED_TOLERANCE_RATIO);
  return {
    characters,
    readingCharacters,
    cps,
    threshold,
    maxCps,
    tooFast: cps !== null && cps > maxCps + 1e-6,
    longestLine: Math.max(0, ...lengths),
    lines: lines.length,
  };
}
