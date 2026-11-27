/**
 * Pure boundary-calculation logic for cloud ASR audio chunking (no ffmpeg / fs / electron),
 * isolated for `test:engines` unit tests.
 */

/**
 * Compute chunk time boundaries (in seconds): aggregates energy-detected speech segments and
 * splits at the midpoint of a silence gap when reaching `maxChunkSeconds`, so cuts fall in
 * silence rather than mid-word.
 * - No speech segments: returns a single full-duration chunk if totalDurationSec > 0, else empty.
 * - With speech segments: accumulates from 0; if extending to the next segment's end exceeds the
 *   limit, splits at the midpoint between the current segment's end and the next segment's start.
 */
export function computeChunkBoundaries(
  segments: Array<{ start: number; end: number }>,
  totalDurationSec: number,
  maxChunkSeconds: number,
): Array<{ start: number; end: number }> {
  if (!Array.isArray(segments) || segments.length === 0) {
    return totalDurationSec > 0 ? [{ start: 0, end: totalDurationSec }] : [];
  }
  const sorted = [...segments]
    .filter(
      (s) =>
        Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start,
    )
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) {
    return totalDurationSec > 0 ? [{ start: 0, end: totalDurationSec }] : [];
  }

  const boundaries: Array<{ start: number; end: number }> = [];
  let chunkStart = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    const next = sorted[i + 1];
    if (next && next.end - chunkStart > maxChunkSeconds) {
      const cut = (seg.end + next.start) / 2;
      boundaries.push({ start: chunkStart, end: cut });
      chunkStart = cut;
    }
  }
  const end = Math.max(totalDurationSec, sorted[sorted.length - 1].end);
  boundaries.push({ start: chunkStart, end });
  return boundaries;
}
