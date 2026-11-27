/**
 * Writability of compose output containers (pure functions shared between main and renderer, with no node:path / electron dependencies).
 *
 * Every output form of the compose engine writes H.264 (hard-burn re-encode) or AAC (dubbing track replacement / mixing),
 * whereas WebM/Ogg muxers only accept VP8/VP9/AV1 video and Vorbis/Opus audio and fail while writing the header:
 * `Only VP8 or VP9 or AV1 video and Vorbis or Opus audio and WebVTT subtitles are
 * supported for WebM.`. The default output path previously reused the source file extension directly, so .webm files
 * downloaded by yt-dlp could not have hard subtitles burned in (#521).
 *
 * The blocklist only includes .webm / .ogv / .ogg, which ffmpeg 6.0 has been verified to reject for H.264; behavior for other extensions remains unchanged.
 */

/** Container extensions (lowercase, with leading dot) verified to be rejected by ffmpeg 6.0 for H.264/AAC. */
const UNWRITABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.webm',
  '.ogv',
  '.ogg',
]);

/** MP4-family containers: QuickTime, mobile devices, video editors, and platform uploads have strict audio codec requirements for them. */
const MP4_FAMILY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp4',
  '.m4v',
  '.mov',
]);

/**
 * Default fallback container: MP4 offers the best compatibility for hard-burned deliverables. To switch to MKV, just change this single constant
 * (MKV accepts any audio codec, in which case no audio transcoding rules would be needed).
 */
export const FALLBACK_COMPOSE_EXTENSION = '.mp4';

/** Normalize to lowercase with a leading dot; callers may pass `.webm` or `webm`. */
function normalizeExtension(extension: string): string {
  const lower = extension.toLowerCase();
  return lower && !lower.startsWith('.') ? `.${lower}` : lower;
}

/**
 * Extension of the final filename segment (with leading dot, preserving original case); dots in directory names are ignored.
 * Matches how ffmpeg selects a muxer based on the output filename suffix.
 */
function extensionOf(filePath: string): string {
  return /(\.[^./\\]+)$/.exec(filePath)?.[1] ?? '';
}

/** Whether a container with this extension can hold the H.264/AAC streams written by the compose engine. */
export function isComposeContainerWritable(extension: string): boolean {
  return !UNWRITABLE_EXTENSIONS.has(normalizeExtension(extension));
}

/**
 * Default output extension: reuse the source container; fall back to MP4 when it cannot hold H.264/AAC (WebM/Ogg).
 * Writable extensions are returned as-is (preserving case).
 */
export function writableComposeExtension(extension: string): string {
  return isComposeContainerWritable(extension)
    ? extension
    : FALLBACK_COMPOSE_EXTENSION;
}

/**
 * Engine entry guard: throw a readable error immediately when the output path's container cannot hold H.264/AAC,
 * instead of waiting for ffmpeg header writing to fail with only `Conversion failed!`.
 */
export function assertComposeOutputWritable(outputPath: string): void {
  const extension = extensionOf(outputPath);
  if (isComposeContainerWritable(extension)) return;
  throw new Error(
    `Output container "${extension}" cannot hold the H.264/AAC streams a compose job writes ` +
      '(WebM/Ogg only accept VP8/VP9/AV1 video with Vorbis/Opus audio); choose an .mp4 or .mkv output',
  );
}

/**
 * Whether audio must be transcoded to AAC when preserving the original audio track during hard-burn:
 * WebM/Ogg sources contain Opus/Vorbis audio, which ffmpeg can stream-copy into MP4,
 * but QuickTime, video editors, and platform uploads have poor compatibility with it (.mov/.m4v even fail direct copy),
 * so transcode to AAC when writing to MP4-family outputs. All other combinations (including user-selected .mkv) keep stream copy.
 */
export function sourceAudioNeedsAac(
  sourceExtension: string,
  outputExtension: string,
): boolean {
  return (
    !isComposeContainerWritable(sourceExtension) &&
    MP4_FAMILY_EXTENSIONS.has(normalizeExtension(outputExtension))
  );
}
