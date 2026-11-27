/**
 * yt-dlp / lux output parsing (pure functions without Electron/Node dependencies, compilable directly for unit tests).
 */
import type {
  DownloadEntryMeta,
  DownloadQuality,
} from '../../../types/download';

export interface ParsedProgress {
  /** 0-100 */
  progress?: number;
  speed?: string;
  eta?: string;
}

/** Machine-readable prefix for yt-dlp --progress-template (download: template) */
export const YTDLP_PROGRESS_PREFIX = 'VIDEO-DUBBING-DL;';

/**
 * yt-dlp progress template (line-by-line output under --newline):
 * `VIDEO-DUBBING-DL;  12.3%; 3.21MiB/s;00:41`
 */
export const YTDLP_PROGRESS_TEMPLATE = `${YTDLP_PROGRESS_PREFIX}%(progress._percent_str)s;%(progress._speed_str)s;%(progress._eta_str)s`;

export function parseYtDlpProgressLine(line: string): ParsedProgress | null {
  const idx = line.indexOf(YTDLP_PROGRESS_PREFIX);
  if (idx < 0) return null;
  const parts = line
    .slice(idx + YTDLP_PROGRESS_PREFIX.length)
    .split(';')
    .map((s) => s.trim());
  if (parts.length < 3) return null;
  const percent = parseFloat(parts[0].replace('%', ''));
  const result: ParsedProgress = {};
  if (Number.isFinite(percent)) {
    result.progress = Math.min(Math.max(percent, 0), 100);
  }
  // yt-dlp outputs "Unknown"/"N/A" for unknown values; passing them through is meaningless
  if (parts[1] && !/unknown|n\/a/i.test(parts[1])) result.speed = parts[1];
  if (parts[2] && !/unknown|n\/a/i.test(parts[2])) result.eta = parts[2];
  return result.progress === undefined ? null : result;
}

/** Machine-readable prefix for the yt-dlp --print final file path line (after_move template) */
export const YTDLP_FILEPATH_PREFIX = 'VIDEO-DUBBING-FILE;';
export const YTDLP_SUBTITLES_PREFIX = 'VIDEO-DUBBING-SUBS;';

// Extractors expose chat replays and Bilibili bullet comments as subtitle
// tracks too. FFmpeg cannot convert their JSON/XML into dialogue subtitles.
const NON_LANG_SUBTITLE_KEYS = new Set(['live_chat', 'rechat', 'danmaku']);
export const YTDLP_SUBTITLE_LANGS = [
  'all',
  ...Array.from(NON_LANG_SUBTITLE_KEYS, (key) => `-${key}`),
].join(',');

/** Only files reported by this extraction are official subtitle candidates. */
export function parseYtDlpSubtitlePaths(line: string): string[] {
  if (!line.startsWith(YTDLP_SUBTITLES_PREFIX)) return [];
  try {
    const value: unknown = JSON.parse(
      line.slice(YTDLP_SUBTITLES_PREFIX.length),
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    return Object.entries(value).flatMap(([language, entry]) =>
      !NON_LANG_SUBTITLE_KEYS.has(language) &&
      entry &&
      typeof entry === 'object' &&
      typeof entry.filepath === 'string'
        ? [entry.filepath]
        : [],
    );
  } catch {
    return [];
  }
}

/**
 * Parse the file path sentinel line from `--print after_move:`.
 * The template uses %(filepath)j (JSON-escaped; yt-dlp defaults to ensure_ascii):
 * the Windows build of yt-dlp is a PyInstaller-frozen binary that ignores
 * PYTHONIOENCODING and writes piped output in the system ANSI code page—
 * printing non-ASCII filenames (such as a fullwidth vertical bar) directly
 * produces mojibake when decoded as UTF-8 on the Node side, failing to match the
 * actual filename on disk (garbled list items + dropped by stat when sending tasks).
 * ASCII escape sequences keep identical bytes under any code page and restore
 * losslessly via JSON.parse; the raw-path branch handles non-JSON output as a
 * defensive fallback.
 */
export function parseYtDlpFilePathLine(line: string): string | null {
  const idx = line.indexOf(YTDLP_FILEPATH_PREFIX);
  if (idx < 0) return null;
  const token = line.slice(idx + YTDLP_FILEPATH_PREFIX.length).trim();
  if (!token) return null;
  if (token.startsWith('"')) {
    try {
      const parsed = JSON.parse(token) as unknown;
      if (typeof parsed === 'string' && parsed) return parsed;
    } catch {
      // Invalid JSON: fall back to raw path
    }
  }
  return token;
}

interface YtDlpJsonFormat {
  height?: number | null;
}

interface YtDlpJson {
  language?: string;
  _type?: string;
  title?: string;
  duration?: number;
  thumbnail?: string;
  entries?: Array<{ url?: string; title?: string; id?: string }>;
  formats?: YtDlpJsonFormat[];
  filesize_approx?: number;
  /** Official (manually uploaded) subtitles keyed by language code; automatic_captions is intentionally ignored */
  subtitles?: Record<string, unknown>;
}

/** yt-dlp -J (--flat-playlist) output -> preflight metadata */
export function parseYtDlpPreflightJson(raw: string): DownloadEntryMeta {
  const data = JSON.parse(raw) as YtDlpJson;
  const meta: DownloadEntryMeta = {};
  if (typeof data.language === 'string') meta.language = data.language;
  if (data.title) meta.title = data.title;
  if (typeof data.duration === 'number') meta.duration = data.duration;
  if (data.thumbnail) meta.thumbnail = data.thumbnail;
  if (typeof data.filesize_approx === 'number') {
    meta.totalBytes = data.filesize_approx;
  }
  if (data._type === 'playlist' && Array.isArray(data.entries)) {
    meta.playlistCount = data.entries.length;
    meta.playlistItems = data.entries
      .filter((e) => typeof e?.url === 'string' && e.url)
      .map((e) => ({ url: e.url as string, title: e.title }));
  }
  if (Array.isArray(data.formats)) {
    const heights = Array.from(
      new Set(
        data.formats
          .map((f) => f?.height)
          .filter((h): h is number => typeof h === 'number' && h > 0),
      ),
    ).sort((a, b) => b - a);
    if (heights.length) meta.heights = heights;
  }
  if (data.subtitles && typeof data.subtitles === 'object') {
    const langs = Object.keys(data.subtitles)
      .filter((lang) => !NON_LANG_SUBTITLE_KEYS.has(lang))
      .sort();
    if (langs.length) meta.subtitleLangs = langs;
  }
  return meta;
}

/** Allowlist of claimable subtitle extensions (preserves original vtt/ass if --convert-subs srt fails) */
const CLAIMABLE_SUBTITLE_EXTENSIONS = ['.srt', '.vtt', '.ass'];

/**
 * Claim subtitle files in the same directory matching a video filename (pure function; inputs and outputs are basenames).
 * Rules align with wizard pairing semantics: subtitle stem = video stem + `.lang` prefix
 * (yt-dlp --write-subs always outputs `stem.lang.srt`; bare `stem.srt` is not claimed).
 * The extension allowlist excludes non-subtitle artifacts such as live_chat.json; results are sorted for determinism.
 */
export function claimSubtitleFileNames(
  videoFileName: string,
  candidateFileNames: string[],
): string[] {
  const videoStem = videoFileName.replace(/\.[^.]+$/, '');
  if (!videoStem) return [];
  const prefix = `${videoStem}.`;
  return candidateFileNames
    .filter((name) => {
      if (name === videoFileName) return false;
      const extMatch = name.match(/\.[^.]+$/);
      if (
        !extMatch ||
        !CLAIMABLE_SUBTITLE_EXTENSIONS.includes(extMatch[0].toLowerCase())
      ) {
        return false;
      }
      const stem = name.slice(0, -extMatch[0].length);
      return stem.startsWith(prefix);
    })
    .sort((a, b) => a.localeCompare(b));
}

interface LuxStreamPart {
  size?: number;
}

interface LuxStream {
  size?: number;
  quality?: string;
  parts?: LuxStreamPart[];
}

interface LuxJson {
  title?: string;
  streams?: Record<string, LuxStream>;
}

/** lux -j output (JSON array) -> preflight metadata (first media item + largest stream size + stream list) */
export function parseLuxPreflightJson(raw: string): DownloadEntryMeta {
  const parsed = JSON.parse(raw) as LuxJson[] | LuxJson;
  const item = Array.isArray(parsed) ? parsed[0] : parsed;
  const meta: DownloadEntryMeta = {};
  if (!item) return meta;
  if (item.title) meta.title = item.title;
  const luxStreams: NonNullable<DownloadEntryMeta['luxStreams']> = [];
  let maxSize = 0;
  for (const [id, stream] of Object.entries(item.streams || {})) {
    const size =
      typeof stream?.size === 'number' && stream.size > 0
        ? stream.size
        : (stream?.parts || []).reduce((sum, p) => sum + (p?.size || 0), 0);
    if (size > maxSize) maxSize = size;
    luxStreams.push({
      id,
      ...(stream?.quality ? { quality: stream.quality } : {}),
      ...(size > 0 ? { size } : {}),
    });
  }
  if (maxSize > 0) meta.totalBytes = maxSize;
  if (luxStreams.length) {
    // Sort by size descending: best stream first (both stream selection fallback and UI display benefit from deterministic ordering)
    luxStreams.sort((a, b) => (b.size || 0) - (a.size || 0));
    meta.luxStreams = luxStreams;
  }
  if (Array.isArray(parsed) && parsed.length > 1) {
    meta.playlistCount = parsed.length;
  }
  return meta;
}

/** Resolution height from a quality string (e.g. "HD 1080P60" -> 1080; undefined if unparseable) */
export function parseLuxQualityHeight(quality?: string): number | undefined {
  if (!quality) return undefined;
  const match = quality.match(/(\d{3,4})\s*[pP]/);
  if (!match) return undefined;
  const height = parseInt(match[1], 10);
  return Number.isFinite(height) && height > 0 ? height : undefined;
}

/**
 * Pick a stream from the lux stream list by quality tier (returns the stream id for `-f`):
 * picks the highest tier <= target height (spec: step down to closest available tier if unmet);
 * if all exceed target, picks the lowest tier; returns undefined for best / no streams /
 * all unparseable heights (lets lux choose best by default). Breaks ties by larger size.
 */
export function pickLuxStreamId(
  streams: DownloadEntryMeta['luxStreams'],
  quality: DownloadQuality,
): string | undefined {
  if (!streams?.length || quality === 'best') return undefined;
  const target = quality === '1080p' ? 1080 : 720;
  const parsed: Array<{ id: string; size: number; height: number }> = [];
  for (const stream of streams) {
    const height = parseLuxQualityHeight(stream.quality);
    if (height !== undefined) {
      parsed.push({ id: stream.id, size: stream.size || 0, height });
    }
  }
  if (!parsed.length) return undefined;
  const below = parsed.filter((s) => s.height <= target);
  const pool = below.length ? below : parsed;
  const preferHigh = below.length > 0;
  pool.sort(
    (a, b) =>
      (preferHigh ? b.height - a.height : a.height - b.height) ||
      b.size - a.size,
  );
  return pool[0].id;
}

/**
 * Parse lux stdout progress: progress bar text looks like
 * ` 1.10 MiB / 720.00 MiB [>----] 0.15% 3.20 MiB/s 00m41s`.
 * Output format may drift across versions; callers fall back to file-size polling on parse failure.
 */
export function parseLuxProgressChunk(chunk: string): ParsedProgress | null {
  const percentMatches = chunk.match(/(\d{1,3}(?:\.\d+)?)\s*%/g);
  if (!percentMatches?.length) return null;
  const last = percentMatches[percentMatches.length - 1];
  const percent = parseFloat(last);
  if (!Number.isFinite(percent)) return null;
  const result: ParsedProgress = {
    progress: Math.min(Math.max(percent, 0), 100),
  };
  const speedMatch = chunk.match(/([\d.]+\s*[KMG]i?B\/s)/i);
  if (speedMatch) result.speed = speedMatch[1].replace(/\s+/, '');
  return result;
}

/**
 * lux DASH segment filename (`name[0].mp4` / `name[1].m4a`): intermediate artifacts before ffmpeg merge.
 * Requires prefix match when baseName is known (exact claim); otherwise uses a heuristic for
 * a trailing `[1- or 2-digit number]` (yt-dlp `[BV...]` id suffixes contain letters and will not false-match).
 */
export function isLuxPartFileName(
  fileName: string,
  baseName?: string | null,
): boolean {
  const stem = fileName.replace(/\.[^.]+$/, '');
  if (!/\[\d{1,2}\]$/.test(stem)) return false;
  return baseName ? stem.startsWith(baseName) : true;
}

/** Whether an engine error looks like an outdated downloader (extractor failure), used to prompt an update */
export function isLikelyOutdatedEngineError(message: string): boolean {
  return /unsupported url|unable to extract|extractor|not supported|\u65e0\u6cd5|\u4e0d\u652f\u6301|failed to parse|panic:/i.test(
    message,
  );
}

/**
 * Whether an engine error looks like an auth/permission issue (expired cookie or not logged in), used to prompt re-import.
 * Only used to prepend MAYBE_COOKIE_EXPIRED when cookies were attached to this run (see scheduler).
 * Keywords avoid semantic overlap with "broken extractor" in isLikelyOutdatedEngineError.
 */
export function isLikelyAuthError(message: string): boolean {
  return /\b(401|403)\b|http error 4(01|03)|forbidden|login|log ?in|sign ?in|members[- ]only|member.only|premium|account|cookies?|\u9700\u8981\u767b\u5f55|\u8bf7\u767b\u5f55|\u767b\u5f55\u540e|\u5927\u4f1a\u5458|\u4f1a\u5458|\u4ed8\u8d39|\u6743\u9650/i.test(
    message,
  );
}

/** Trim the tail of process stderr into a displayable error message */
export function tailForError(output: string, maxLength = 300): string {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // lux puts the cause on the line after "Downloading ... error:", followed by a Go stack trace.
  // Filtering only for lines containing "error" misses real causes like unable to get video ID / JSON parse failures.
  const luxHeader = lines.findIndex((l) => /^Downloading .+ error:$/i.test(l));
  const luxCause = luxHeader >= 0 ? lines[luxHeader + 1] : undefined;
  // For other output, prefer lines containing ERROR (yt-dlp convention), otherwise take the last few lines.
  const errorLines = lines.filter((l) => /error/i.test(l));
  const chosen =
    luxCause || (errorLines.length ? errorLines : lines).slice(-3).join(' | ');
  return chosen.length > maxLength ? chosen.slice(-maxLength) : chosen;
}
