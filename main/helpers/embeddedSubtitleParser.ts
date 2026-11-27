/**
 * Embedded soft subtitles: pure parsing logic (no ffmpeg / electron dependencies, easy to unit test).
 * Handles only: container extension pre-filtering, ffmpeg stderr subtitle stream parsing, and SRT cue detection.
 */

export interface EmbeddedSubtitleStream {
  /** Zero-based relative subtitle stream index (Nth Subtitle line), used for ffmpeg -map 0:s:N */
  subIndex: number;
  /** Lowercase codec name, e.g. subrip / ass / mov_text / hdmv_pgs_subtitle */
  codec: string;
  /** Language tag (e.g. eng / chi); undefined when missing or und */
  language?: string;
  /** Whether this is a text subtitle directly convertible to SRT */
  isText: boolean;
  isDefault: boolean;
  isForced: boolean;
}

/** Container extensions that may contain embedded text soft subtitles (lowercase, without leading dot) */
export const EMBEDDED_SUBTITLE_CONTAINERS = new Set([
  'mkv',
  'webm',
  'mp4',
  'm4v',
  'mov',
  'ts',
  'm2ts',
  'mts',
  'ogm',
  'ogv',
]);

/** Text subtitle codecs that can be transcoded directly with -c:s srt */
export const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'mov_text',
  'webvtt',
  'text',
]);

/**
 * Whether to prefer embedded text subtitles in the media. Forced ASR runs only when explicitly
 * disabled by the user; legacy tasks/presets without this field preserve direct extraction.
 */
export function shouldUseEmbeddedSubtitles(config?: {
  useEmbeddedSubtitles?: unknown;
}): boolean {
  return config?.useEmbeddedSubtitles !== false;
}

/** When embedded extraction is turned off, retries must not reuse results generated from embedded subtitles in the previous round. */
export function shouldInvalidateEmbeddedSubtitleResult(
  embeddedSubtitle: unknown,
  config?: { useEmbeddedSubtitles?: unknown },
): boolean {
  return (
    embeddedSubtitle === true && shouldUseEmbeddedSubtitles(config) === false
  );
}

/** Extension pre-filter: only spawn a probe for containers that can carry embedded subtitles */
export function canHaveEmbeddedSubtitle(ext: string): boolean {
  if (!ext) return false;
  return EMBEDDED_SUBTITLE_CONTAINERS.has(ext.replace(/^\./, '').toLowerCase());
}

const SUBTITLE_LINE =
  /Stream #\d+:(\d+)(?:\[0x[0-9a-fA-F]+\])?(?:\(([^)]*)\))?:\s*Subtitle:\s*([A-Za-z0-9_]+)/;

/** Parse `ffmpeg -i` stderr and return all subtitle streams in order of appearance */
export function parseSubtitleStreams(stderr: string): EmbeddedSubtitleStream[] {
  const streams: EmbeddedSubtitleStream[] = [];
  const lines = (stderr || '').split(/\r?\n/);
  let subIndex = 0;
  for (const line of lines) {
    const m = line.match(SUBTITLE_LINE);
    if (!m) continue;
    const lang = m[2];
    const codec = m[3].toLowerCase();
    streams.push({
      subIndex,
      codec,
      language: lang && lang !== 'und' ? lang : undefined,
      isText: TEXT_SUBTITLE_CODECS.has(codec),
      isDefault: /\(default\)/.test(line),
      isForced: /\(forced\)/.test(line),
    });
    subIndex++;
  }
  return streams;
}

/** Whether an SRT string contains at least one cue block (checked via timestamp arrow; false if empty/whitespace) */
export function srtHasCues(content: string): boolean {
  if (!content) return false;
  return /-->/.test(content);
}
