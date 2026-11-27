/**
 * Subtitle format codec module (zero dependencies, pure functions, easy to unit test).
 *
 * Unified parsing (import) and serialization (export) for common subtitle formats:
 *   - srt: SubRip, internal canonical format
 *   - vtt: WebVTT
 *   - ass/ssa: Advanced SubStation Alpha
 *   - lrc: Lyrics format (start time only)
 *   - txt: Plain text (no timeline, export only)
 *
 * Design notes:
 *   - Internally represents time in milliseconds (ms) to avoid cumulative rounding errors across format precisions.
 *   - Parsed results align with the app's existing Subtitle model { id, startEndTime, content[] },
 *     where startEndTime is always an SRT-style string so downstream consumers (player/proofing/merging) need no changes.
 *   - Provides both whole-file serialization and per-cue append serialization APIs
 *     to stay compatible with streaming append writes during translation.
 */

import type { SubtitleOutputFormat } from '../../types/subtitleOutput';

export type SubtitleFormat = SubtitleOutputFormat;

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string; // Multiple lines joined with \n
}

// Compatible with the app's existing Subtitle model (main/translate/types, renderer/hooks/useSubtitles)
export interface SubtitleEntry {
  id: string;
  startEndTime: string;
  content: string[];
}

export const SUPPORTED_SUBTITLE_FORMATS: SubtitleFormat[] = [
  'srt',
  'vtt',
  'ass',
  'lrc',
  'txt',
];

// Formats supported as import sources (txt has no timeline and cannot be imported)
export const IMPORTABLE_SUBTITLE_FORMATS: SubtitleFormat[] = [
  'srt',
  'vtt',
  'ass',
  'lrc',
];

const EXT_TO_FORMAT: Record<string, SubtitleFormat> = {
  '.srt': 'srt',
  '.vtt': 'vtt',
  '.ass': 'ass',
  '.ssa': 'ass',
  '.lrc': 'lrc',
  '.txt': 'txt',
};

const FORMAT_TO_EXT: Record<SubtitleFormat, string> = {
  srt: '.srt',
  vtt: '.vtt',
  ass: '.ass',
  lrc: '.lrc',
  txt: '.txt',
};

const TIMESTAMP_PATTERN = String.raw`(?:\d{1,3}:)?\d{1,2}:\d{2}(?:[,.]\d{1,6})?`;
const TIMING_LINE_PATTERN = new RegExp(
  `${TIMESTAMP_PATTERN}\\s*-->\\s*${TIMESTAMP_PATTERN}`,
);

/** Infer subtitle format from file path/extension; returns null if unknown. */
export function detectSubtitleFormatByExtension(
  filePath: string,
): SubtitleFormat | null {
  const match = /\.[^.\\/]+$/.exec(filePath || '');
  const ext = match ? match[0].toLowerCase() : '';
  return EXT_TO_FORMAT[ext] || null;
}

/** Infer subtitle format from file path/extension; falls back to srt if unknown. */
export function detectSubtitleFormat(filePath: string): SubtitleFormat {
  return detectSubtitleFormatByExtension(filePath) || 'srt';
}

/** Detect common subtitle format from content, supporting timeline subtitles renamed to .txt. */
export function detectSubtitleContentFormat(
  content: string,
): SubtitleFormat | null {
  const text = normalizeLineEndings(content || '').trimStart();
  if (!text.trim()) return null;

  if (/^WEBVTT(?:\s|$)/i.test(text)) return 'vtt';
  if (/^\[Script Info\]/im.test(text) || /^\[Events\]/im.test(text)) {
    return 'ass';
  }
  if (/^\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/m.test(text)) {
    return 'lrc';
  }

  const timingLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => TIMING_LINE_PATTERN.test(line));

  if (!timingLine) return null;
  if (/,/.test(timingLine)) return 'srt';
  return 'vtt';
}

/**
 * Prefer detection by extension; when the extension is unknown or .txt, inspect content to detect the actual timeline format.
 * Plain .txt files keep txt semantics, while WebVTT/SRT content misnamed as .txt can still be imported.
 */
export function detectSubtitleFormatFromContent(
  filePath: string,
  content: string,
): SubtitleFormat {
  const extensionFormat = detectSubtitleFormatByExtension(filePath);
  if (extensionFormat && extensionFormat !== 'txt') return extensionFormat;
  return detectSubtitleContentFormat(content) || extensionFormat || 'srt';
}

/** Get the file extension (including leading dot) for a format. */
export function getFormatExtension(format: SubtitleFormat): string {
  return FORMAT_TO_EXT[format] || '.srt';
}

export function isSupportedSubtitleFormat(
  format: string,
): format is SubtitleFormat {
  return (SUPPORTED_SUBTITLE_FORMATS as string[]).includes(format);
}

// ----------------------------- Time handling -----------------------------

function pad(n: number, len = 2): string {
  return String(Math.max(0, Math.floor(n))).padStart(len, '0');
}

interface TimeParts {
  h: number;
  m: number;
  s: number;
  ms: number;
}

function splitMs(input: number): TimeParts {
  let ms = Math.max(0, Math.round(input));
  const h = Math.floor(ms / 3600000);
  ms -= h * 3600000;
  const m = Math.floor(ms / 60000);
  ms -= m * 60000;
  const s = Math.floor(ms / 1000);
  ms -= s * 1000;
  return { h, m, s, ms };
}

/**
 * Parse various subtitle timestamp strings into milliseconds.
 * Supports: HH:MM:SS,mmm | HH:MM:SS.mmm | H:MM:SS.cc (ASS centiseconds) | MM:SS.xx | [mm:ss.xx] (LRC)
 */
export function parseTimeToMs(raw: string): number {
  if (!raw) return 0;
  let s = raw.trim();
  // Strip LRC brackets
  s = s.replace(/^\[/, '').replace(/\]$/, '');
  // Normalize comma to dot
  s = s.replace(',', '.');
  const parts = s.split(':');
  let h = 0;
  let m = 0;
  let sec = 0;
  if (parts.length === 3) {
    h = parseInt(parts[0], 10) || 0;
    m = parseInt(parts[1], 10) || 0;
    sec = parseFloat(parts[2]) || 0;
  } else if (parts.length === 2) {
    m = parseInt(parts[0], 10) || 0;
    sec = parseFloat(parts[1]) || 0;
  } else {
    sec = parseFloat(parts[0]) || 0;
  }
  return Math.round((h * 3600 + m * 60 + sec) * 1000);
}

export function formatSrtTime(ms: number): string {
  const t = splitMs(ms);
  return `${pad(t.h)}:${pad(t.m)}:${pad(t.s)},${pad(t.ms, 3)}`;
}

export function formatVttTime(ms: number): string {
  const t = splitMs(ms);
  return `${pad(t.h)}:${pad(t.m)}:${pad(t.s)}.${pad(t.ms, 3)}`;
}

export function formatAssTime(ms: number): string {
  const t = splitMs(ms);
  const cs = Math.floor(t.ms / 10); // ASS uses centiseconds
  return `${t.h}:${pad(t.m)}:${pad(t.s)}.${pad(cs, 2)}`;
}

export function formatLrcTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const cs = Math.floor((total % 1000) / 10);
  return `${pad(minutes)}:${pad(seconds)}.${pad(cs, 2)}`;
}

/** Parse a time range string in "HH:MM:SS,mmm --> HH:MM:SS,mmm" format. */
export function parseStartEndTime(startEndTime: string): {
  startMs: number;
  endMs: number;
} {
  const parts = (startEndTime || '').split('-->');
  return {
    startMs: parseTimeToMs(parts[0] || ''),
    endMs: parseTimeToMs(parts[1] || ''),
  };
}

/** Format an SRT-style start/end time range string (internal canonical format). */
export function toSrtTimeRange(startMs: number, endMs: number): string {
  return `${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}`;
}

// ----------------------------- Parsing (Import) -----------------------------

const TIMING_LINE_REGEX = /-->/;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeLineEndings(text: string): string {
  return stripBom(text).replace(/\r\n?/g, '\n');
}

function assertTimestamp(raw: string): void {
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[,.](\d{1,6}))?$/.exec(
    raw.trim(),
  );
  if (!match || Number(match[2]) >= 60 || Number(match[3]) >= 60)
    throw new Error(`Invalid subtitle timestamp: ${raw}`);
}

function assertCue(cue: SubtitleCue): void {
  if (
    !Number.isSafeInteger(cue.startMs) ||
    !Number.isSafeInteger(cue.endMs) ||
    cue.startMs < 0 ||
    cue.endMs <= cue.startMs
  )
    throw new Error('Invalid subtitle time range');
}

/** Parse SRT / VTT (same block structure with different time separators, handled together). */
function parseSrtVtt(
  content: string,
  strict = false,
  format: SubtitleFormat = 'srt',
): SubtitleCue[] {
  let text = normalizeLineEndings(content);
  // Strip VTT header (WEBVTT line and following metadata up to the first blank line)
  if (/^WEBVTT/.test(text)) {
    const headerEnd = /\n[ \t]*\n/.exec(text);
    if (strict && !/^WEBVTT(?:[ \t]|\n|$)/.test(text))
      throw new Error('Invalid WebVTT header');
    if (
      strict &&
      (headerEnd ? text.slice(0, headerEnd.index) : text).includes('-->')
    )
      throw new Error('Missing blank line after WebVTT header');
    text = headerEnd ? text.slice(headerEnd.index + headerEnd[0].length) : '';
  }
  const blocks = text.split(/\n[ \t]*\n/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (lines.length === 0) continue;
    // Skip VTT NOTE / STYLE / REGION blocks
    if (
      (!strict || format === 'vtt') &&
      /^(NOTE|STYLE|REGION)(?:[ \t]|$)/.test(lines[0])
    )
      continue;
    const timingIndex = lines.findIndex((l) => TIMING_LINE_REGEX.test(l));
    if (strict && (timingIndex < 0 || timingIndex > 1))
      throw new Error(`Invalid subtitle block: ${lines[0]}`);
    if (timingIndex === -1) continue;
    const timingLine = lines[timingIndex];
    const [startPart, endPartRaw] = timingLine.split('-->');
    if (endPartRaw === undefined) continue;
    // VTT timing lines may include trailing cue settings (e.g., align:start position:50%); take the first time token
    const endPart = endPartRaw.trim().split(/\s+/)[0];
    if (strict) {
      assertTimestamp(startPart);
      assertTimestamp(endPart);
      if (timingLine.split('-->').length !== 2)
        throw new Error(`Invalid subtitle timing: ${timingLine}`);
    }
    const startMs = parseTimeToMs(startPart);
    const endMs = parseTimeToMs(endPart);
    const textLines = lines.slice(timingIndex + 1);
    if (
      strict &&
      textLines.some((line) => TIMING_LINE_PATTERN.exec(line)?.index === 0)
    )
      throw new Error('Missing blank line between subtitle cues');
    if (!strict && textLines.length === 0) continue;
    const cue = { startMs, endMs, text: textLines.join('\n') };
    if (strict) assertCue(cue);
    cues.push(cue);
  }
  return cues;
}

/** Strip ASS override tags and unescape line/space sequences. */
function cleanAssText(raw: string): string {
  return raw
    .replace(/\{[^}]*\}/g, '') // Override tags {\...}
    .replace(/\\N/gi, '\n') // Hard line break
    .replace(/\\h/g, ' ') // Hard space
    .trim();
}

function parseAss(content: string, strict = false): SubtitleCue[] {
  const lines = normalizeLineEndings(content).split('\n');
  const cues: SubtitleCue[] = [];
  let inEvents = false;
  let formatFields: string[] = [];
  let idxStart = -1;
  let idxEnd = -1;
  let idxText = -1;
  let hasSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      hasSection = true;
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) {
      if (strict && /^Dialogue\s*:/i.test(trimmed))
        throw new Error('ASS dialogue outside Events section');
      continue;
    }

    if (/^Format\s*:/i.test(trimmed)) {
      formatFields = trimmed
        .slice(trimmed.indexOf(':') + 1)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      idxStart = formatFields.indexOf('start');
      idxEnd = formatFields.indexOf('end');
      idxText = formatFields.indexOf('text');
      if (
        strict &&
        (idxStart < 0 || idxEnd < 0 || idxText !== formatFields.length - 1)
      )
        throw new Error('Invalid ASS Events format');
      continue;
    }

    if (/^Dialogue\s*:/i.test(trimmed)) {
      if (strict && idxText === -1)
        throw new Error('Missing ASS Events format');
      if (idxText === -1) continue; // Cannot parse without a Format line
      const body = trimmed.slice(trimmed.indexOf(':') + 1);
      // The Text field is last and may contain commas, so split with a limit equal to the field count
      const parts = splitWithLimit(body, ',', formatFields.length);
      if (strict) {
        if (parts.length !== formatFields.length)
          throw new Error('Incomplete ASS dialogue');
        assertTimestamp(parts[idxStart]);
        assertTimestamp(parts[idxEnd]);
      }
      const startMs = parseTimeToMs(parts[idxStart] || '');
      const endMs = parseTimeToMs(parts[idxEnd] || '');
      const text = cleanAssText(parts[idxText] || '');
      if (!strict && !text) continue;
      const cue = { startMs, endMs, text };
      if (strict) assertCue(cue);
      cues.push(cue);
    } else if (strict && trimmed && !/^(?:;|Comment\s*:)/i.test(trimmed)) {
      throw new Error(`Invalid ASS event: ${trimmed}`);
    }
  }
  if (strict && content.trim() && !hasSection)
    throw new Error('Missing ASS section headers');
  return cues;
}

/** Split by separator into at most limit parts, keeping the remainder (including separators) in the final part. */
function splitWithLimit(str: string, sep: string, limit: number): string[] {
  if (limit <= 0) return [str];
  const result: string[] = [];
  let rest = str;
  for (let i = 0; i < limit - 1; i++) {
    const idx = rest.indexOf(sep);
    if (idx === -1) {
      result.push(rest);
      rest = '';
      return result;
    }
    result.push(rest.slice(0, idx));
    rest = rest.slice(idx + 1);
  }
  result.push(rest);
  return result;
}

function parseLrc(content: string, strict = false): SubtitleCue[] {
  const lines = normalizeLineEndings(content).split('\n');
  const tagRegex = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
  let offsetMs = 0;
  const entries: { startMs: number; text: string }[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // offset metadata
    const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(trimmed);
    if (offsetMatch) {
      offsetMs = parseInt(offsetMatch[1], 10) || 0;
      continue;
    }
    // Skip other metadata-only tags such as [ar:] [ti:] [al:] [by:] [length:]
    if (/^\[[a-z]+:.*\]$/i.test(trimmed)) continue;

    tagRegex.lastIndex = 0;
    const times: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(trimmed)) !== null) {
      const min = parseInt(m[1], 10) || 0;
      const sec = parseFloat(m[2].replace(':', '.')) || 0;
      if (strict && sec >= 60)
        throw new Error(`Invalid LRC timestamp: ${m[0]}`);
      times.push(min * 60000 + Math.round(sec * 1000));
    }
    if (times.length === 0) {
      if (strict) throw new Error(`Invalid LRC line: ${trimmed}`);
      continue;
    }
    const lyric = trimmed.replace(tagRegex, '').trim();
    if (strict && (!/^\[\d/.test(trimmed) || /\[\d[^\]]*\]/.test(lyric)))
      throw new Error(`Invalid LRC timestamp: ${trimmed}`);
    for (const t of times) {
      entries.push({ startMs: t, text: lyric });
    }
  }

  entries.sort((a, b) => a.startMs - b.startMs);
  const cues: SubtitleCue[] = [];
  for (let i = 0; i < entries.length; i++) {
    const startMs = Math.max(0, entries[i].startMs + offsetMs);
    const endMs =
      i + 1 < entries.length
        ? Math.max(startMs, entries[i + 1].startMs + offsetMs)
        : startMs + 4000; // Assign a default duration to the final line
    if (entries[i].text === '') continue;
    const cue = { startMs, endMs, text: entries[i].text };
    if (strict) assertCue(cue);
    cues.push(cue);
  }
  return cues;
}

/** Parse subtitle content into a list of timed cues. */
export function parseSubtitleCues(
  content: string,
  format: SubtitleFormat,
  options: { strict?: boolean } = {},
): SubtitleCue[] {
  switch (format) {
    case 'ass':
      return parseAss(content, options.strict);
    case 'lrc':
      return parseLrc(content, options.strict);
    case 'txt':
      if (options.strict && content.trim())
        throw new Error('Plain text has no subtitle timeline');
      return []; // Plain text has no timeline and cannot be imported
    case 'srt':
    case 'vtt':
    default:
      return parseSrtVtt(content, options.strict, format);
  }
}

/** Parse subtitle content into the app's internal Subtitle entry list. */
export function parseSubtitleEntries(
  content: string,
  format: SubtitleFormat,
  options: { strict?: boolean } = {},
): SubtitleEntry[] {
  const cues = parseSubtitleCues(content, format, options);
  return cues.map((cue, index) => ({
    id: String(index + 1),
    startEndTime: toSrtTimeRange(cue.startMs, cue.endMs),
    content: cue.text.split('\n'),
  }));
}

// ----------------------------- Serialization (Export) -----------------------------

const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
Collisions: Normal
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,30,30,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

/** File header (required only for vtt/ass), written before streaming cue appends. */
export function getSubtitleFileHeader(format: SubtitleFormat): string {
  if (format === 'vtt') return 'WEBVTT\n\n';
  if (format === 'ass') return ASS_HEADER;
  return '';
}

/** Serialize a single cue (for streaming append writes). */
export function serializeCue(
  cue: { id?: string; startMs: number; endMs: number; text: string },
  format: SubtitleFormat,
): string {
  const text = (cue.text || '').trim();
  switch (format) {
    case 'vtt':
      return `${formatVttTime(cue.startMs)} --> ${formatVttTime(cue.endMs)}\n${text}\n\n`;
    case 'ass':
      return `Dialogue: 0,${formatAssTime(cue.startMs)},${formatAssTime(
        cue.endMs,
      )},Default,,0,0,0,,${text.replace(/\n/g, '\\N')}\n`;
    case 'lrc':
      return `[${formatLrcTime(cue.startMs)}]${text.replace(/\n/g, ' ')}\n`;
    case 'txt':
      return `${text}\n\n`;
    case 'srt':
    default:
      return `${cue.id ?? ''}\n${formatSrtTime(cue.startMs)} --> ${formatSrtTime(
        cue.endMs,
      )}\n${text}\n\n`;
  }
}

/** Serialize a list of cues into a complete file. */
export function serializeSubtitleCues(
  cues: SubtitleCue[],
  format: SubtitleFormat,
): string {
  const header = getSubtitleFileHeader(format);
  const body = cues
    .map((cue, index) =>
      serializeCue({ ...cue, id: String(index + 1) }, format),
    )
    .join('');
  return header + body;
}

/**
 * Serialize entries with pre-rendered text into a complete file in the target format.
 * Used when exporting already-merged (including bilingual) subtitles.
 */
export function serializeSubtitleEntries(
  entries: { id?: string; startEndTime: string; text: string }[],
  format: SubtitleFormat,
): string {
  const header = getSubtitleFileHeader(format);
  const body = entries
    .map((entry, index) => {
      const { startMs, endMs } = parseStartEndTime(entry.startEndTime);
      return serializeCue(
        { id: entry.id ?? String(index + 1), startMs, endMs, text: entry.text },
        format,
      );
    })
    .join('');
  return header + body;
}

/** Convert full subtitle file content between formats. */
export function convertSubtitleContent(
  content: string,
  fromFormat: SubtitleFormat,
  toFormat: SubtitleFormat,
): string {
  const cues = parseSubtitleCues(content, fromFormat);
  return serializeSubtitleCues(cues, toFormat);
}
