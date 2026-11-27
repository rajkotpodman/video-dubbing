/**
 * Distill ffmpeg failure output (stderr) into the actual failure reason (issue #521).
 *
 * Background: when fluent-ffmpeg builds err.message (utils.extractError), encountering any line starting
 * with `[` or whitespace clears everything collected so far, whereas ffmpeg 6 reason lines all carry
 * a `[xxx @ 0x...]` prefix -- leaving users with only "Conversion failed!", or sometimes an empty
 * "exited with code 1: ". Full stderr is passed as the 3rd argument to the error callback, so we
 * extract the root cause from it here.
 *
 * Relation to ffmpegErrorUtils (#370): that module serves audio extraction, appending the last line to
 * empty messages and mapping a few fixed error templates. Compose job failures are often a chain of
 * cascading errors -- the root cause is at the top, followed by consequence lines like
 * "Error initializing output stream", and then info lines like AAC Qavg -- so here we extract a
 * "failure cluster", not just the last line.
 *
 * Pure logic, no Electron dependency.
 */

/**
 * Maximum number of valid lines allowed after the last diagnostic keyword line. Real failure reasons
 * appear near the end of output (followed by at most a few wrap-up lines); keyword lines followed by
 * a large block of output are earlier warnings unrelated to this failure.
 */
const MAX_LINES_AFTER_REASON = 20;
/** Maximum number of lines shown in a failure cluster (retains the trailing lines). */
const MAX_REASON_LINES = 8;
/** Number of trailing lines to show as fallback when no clear diagnostic line is found. */
const FALLBACK_LINES = 4;
/** Maximum single-line length to prevent overly long lines from stretching the UI. */
const MAX_LINE_LENGTH = 400;

/** Object address in `[libx264 @ 0x108706550]` (on Windows without 0x: `@ 000001F2...`), which differs on every run. */
const OBJECT_ADDRESS = / @ (?:0x)?[0-9a-f]{6,}(?=\])/gi;

/** Lines containing these terms may be failure reasons (regex fragments, case-insensitive, word-boundary prefixed). */
const DIAGNOSTIC_PHRASES = [
  // Wording from ffmpeg and its libraries
  'error',
  'fail',
  'invalid',
  'unsupported',
  'unable',
  'unknown',
  'unrecognized',
  'corrupt',
  'incorrect',
  'cannot',
  "can't",
  'could not',
  "couldn't",
  'not (?:supported|found|divisible)',
  'supported for',
  // strerror() messages: `av_interleaved_write_frame(): Broken pipe`, `<path>: Permission denied`
  'denied',
  'no such',
  'no space',
  'broken pipe',
  'read-only file system',
  'input/output error',
  'operation not permitted',
  '(?:is|not) a directory',
  'file exists',
  'too many open files',
  'disk quota',
  'bad file descriptor',
  'connection (?:refused|reset|timed out)',
];
const DIAGNOSTIC = new RegExp(
  // `av_xxx(): ...` is ffmpeg's fixed format for reporting function failures
  `\\b(?:${DIAGNOSTIC_PHRASES.join('|')})|\\bav_\\w+\\(\\):`,
  'i',
);

/**
 * Output unrelated to the failure reason is always ignored: wrapper lines, version banners, section headers,
 * progress updates, post-failure encoder teardown stats, and repetitive benign warnings.
 *
 * Those containing error/fail/not found must be explicitly excluded, otherwise they would be treated as
 * the reason and break up the real failure cluster: e.g. "Conversion failed!", "Task finished with error code...",
 * and per-frame libass messages when subtitles have emoji/missing glyphs such as
 * `Glyph 0x... not found`, `fontselect: failed to find...`, `Error opening font:` (can fill the last 100 lines in real output).
 */
const NOISE: readonly RegExp[] = [
  /^conversion failed!?$/i,
  /\btask finished with error code\b/i,
  /\bterminating thread with return code\b/i,
  /^ffmpeg version\b/i,
  /^built with\b/i,
  /^configuration:/i,
  /^lib[a-z]+\s+\d+\./i,
  /^(?:input|output) #\d+,/i,
  /^stream mapping:/i,
  /^press \[q\]/i,
  /^guessed channel layout\b/i,
  /^fontconfig\b/i,
  /\bfontselect:/i,
  /\bglyph 0x[0-9a-f]+ not found\b/i,
  /\berror opening font:/i,
  // NSLog written to stderr by macOS system libraries, e.g. `2026-10-09 15:39:15.962 ffmpeg[57648:7793868] CoreText note: ...`
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \S+\[\d+:\d+\]/,
  /^(?:frame|size|lsize)\s*=/i,
  /\bvideo:\d+\w*\s+audio:\d/i,
  /\bqavg:/i,
  /\bframes? left in the queue on closing\b/i,
  /^last message repeated\b/i,
];

/**
 * Status-only components: x264/x265 init and teardown stats (~10+ lines), libass version and font provider info.
 * Their non-diagnostic lines are never the cause and are ignored directly so they do not crowd out the
 * "near the end" check; lines with diagnostic keywords (`[libx264] width not divisible by 2`,
 * `[Parsed_ass_0] fopen failed`) are still kept as reasons.
 */
const STATUS_ONLY_SOURCES = /^\[(?:libx26[45]|Parsed_\w+)\]/;

interface FailureLine {
  text: string;
  diagnostic: boolean;
}

/**
 * Parse stderr: strip object addresses and leading/trailing whitespace, and drop blank, indented, and noise lines.
 *
 * Indented lines are ffmpeg structural info (input metadata, Stream lists, library versions in the banner);
 * failure reasons are never indented, and a video title containing a word like "Error" must not be mistaken for a reason.
 */
function parseFailureLines(stderr: string): FailureLine[] {
  const lines: FailureLine[] = [];
  for (const raw of stderr.split(/\r\n|\r|\n/)) {
    if (/^\s/.test(raw)) continue;
    const text = raw.replace(OBJECT_ADDRESS, '').trim();
    if (!text || NOISE.some((pattern) => pattern.test(text))) continue;
    const diagnostic = DIAGNOSTIC.test(text);
    if (!diagnostic && STATUS_ONLY_SOURCES.test(text)) continue;
    lines.push({ text, diagnostic });
  }
  return lines;
}

function clamp(text: string): string {
  return text.length > MAX_LINE_LENGTH
    ? `${text.slice(0, MAX_LINE_LENGTH - 1)}…`
    : text;
}

/**
 * Extract the failure reason (multiple lines joined with \n). Returns '' if no usable content is found.
 *
 * 1. Find the last line with a failure keyword, then collect contiguous preceding keyword lines to form a "failure cluster";
 *    if more than {@link MAX_LINES_AFTER_REASON} valid lines follow it, it is unrelated to this failure;
 * 2. If there is no (trusted) diagnostic line, such as "Output file does not contain any stream", fall back to the last few lines.
 */
export function summarizeFfmpegFailure(stderr?: string | null): string {
  if (!stderr) return '';
  const lines = parseFailureLines(stderr);

  let end = lines.length - 1;
  while (end >= 0 && !lines[end].diagnostic) end--;

  let picked: FailureLine[];
  if (end < 0 || lines.length - 1 - end > MAX_LINES_AFTER_REASON) {
    picked = lines.slice(-FALLBACK_LINES);
  } else {
    let start = end;
    while (start > 0 && lines[start - 1].diagnostic) start--;
    picked = lines.slice(start, end + 1);
  }

  const reason: string[] = [];
  for (const { text } of picked) {
    if (reason[reason.length - 1] !== text) reason.push(text);
  }
  return reason.slice(-MAX_REASON_LINES).map(clamp).join('\n');
}

/** Error produced by fluent-ffmpeg when a process exits with a non-zero exit code: `ffmpeg exited with code 1: ...`. */
const EXIT_ERROR = /^ffmpeg exited with code (-?\d+)/;

/**
 * Attach the real reason to an "ffmpeg exited with code N" error: rewrites the message to
 * `ffmpeg exited with code N: <reason>` with the original error attached as `cause`.
 *
 * For other errors (killed by signal, launch failure, user cancellation) or when no reason can be extracted,
 * returns the same error object unchanged.
 */
export function withFfmpegFailureReason(
  error: Error,
  stderr?: string | null,
): Error {
  const exit = EXIT_ERROR.exec(error?.message ?? '');
  if (!exit) return error;
  const reason = summarizeFfmpegFailure(stderr);
  if (!reason) return error;
  return new Error(`ffmpeg exited with code ${exit[1]}: ${reason}`, {
    cause: error,
  });
}
