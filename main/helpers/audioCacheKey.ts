import fs from 'fs';
import { createHash } from 'crypto';
import { FIRST_AUDIO_STREAM } from './audioStreamSelection';

/**
 * Cache key for extracted audio (issue #510).
 *
 * The old implementation only hashed the absolute video path with MD5 and checked whether the
 * cached file existed: a new video at the same path (e.g. a web-downloaded videoplayback.mp4
 * repeatedly overwritten by different videos) would always hit the stale audio and transcribe
 * the first video's subtitles. Now file size and modification time (ms) are included as well —
 * when the source file is replaced or re-exported, the key changes and stale caches are not hit.
 *
 * Design trade-offs:
 * - Use an "equality fingerprint" rather than "reuse if cache is newer than source": moved or
 *   downloaded videos may preserve an older mtime, which would still falsely reuse stale caches.
 * - Avoid full-content hashing: reading multi-GB videos from disk is too expensive; size + mtime
 *   already covers replacing a file at the same path.
 * - Keep path in the hash to avoid key collisions across different files with matching size + mtime;
 *   the output is 32-char hex ASCII, safe as a filename even when paths contain non-ASCII characters.
 * - Include track-selection strategy in the hash: explicit first-track extraction must not reuse
 *   audio left over from the legacy auto-track selection.
 *
 * Returns null if file stats cannot be read: in that case we cannot prove an existing cache still
 * corresponds to the current file, so callers must not reuse it.
 */
export function getAudioCacheKey(filePath: string): string | null {
  try {
    const { size, mtimeMs } = fs.statSync(filePath);
    return createHash('md5')
      .update(
        `${filePath}|${size}|${Math.trunc(mtimeMs)}|audio=${FIRST_AUDIO_STREAM}`,
      )
      .digest('hex');
  } catch {
    return null;
  }
}
