/**
 * Pure diagnostics logic for ffmpeg failures (issue #370).
 *
 * Background: when fluent-ffmpeg builds err.message (utils.extractError), it drops
 * stderr lines starting with `[` or whitespace, while fatal errors in ffmpeg 6+
 * are prefixed with tags like `[out#0/...]`, leaving user logs with only
 * "ffmpeg exited with code 1: " — the actual cause must be extracted from the
 * stderr parameter passed to the error callback.
 */

/** Return the last few non-empty lines of stderr (for diagnostic logs). */
export function stderrTail(stderr?: string, maxLines = 8): string {
  if (!stderr) return '';
  return stderr
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(-maxLines)
    .join('\n');
}

/**
 * Map common ffmpeg failures to user-friendly errors; when unmatched, append the
 * last stderr line to the original error so the UI does not show a bare
 * "ffmpeg exited with code 1: ".
 */
export function toFriendlyFfmpegError(err: Error, stderr?: string): Error {
  const tail = stderrTail(stderr, 20);
  if (
    /does not contain any stream|Stream map ['"]?0:a:0['"]? matches no streams/i.test(
      tail,
    )
  ) {
    return new Error(
      'This file does not contain an audio track (web video downloaders often capture only the video stream). Please re-download it using a tool that merges audio and video (such as yt-dlp).',
    );
  }
  if (
    /moov atom not found|invalid data found when processing input/i.test(tail)
  ) {
    return new Error(
      'This file is corrupted or incompletely downloaded. Please verify it plays normally locally and try again.',
    );
  }
  const lastLine = tail.split('\n').pop() || '';
  if (lastLine && err?.message?.trim().endsWith(':')) {
    err.message = `${err.message}${lastLine}`;
  }
  return err;
}
