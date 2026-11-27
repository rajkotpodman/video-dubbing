/**
 * Turn "silent failures" from the sherpa native library into user-friendly, log-searchable errors.
 *
 * - When the VAD constructor fails config validation, it **does not throw**: it only writes one or two lines
 *   to stderr and returns a null handle; every subsequent call logs `vad is nullptr` and does nothing,
 *   resulting in zero speech segments (600+ lines for a single file on a real Windows machine).
 * - Constructors for recognizer / denoiser / TTS / speaker diarization do throw, but only with
 *   `Please check your config!`, while the real cause is likewise only printed to stderr.
 *
 * Windows users with non-ASCII characters in paths (such as default directories under a Chinese username)
 * hit this most often, so actionable guidance is appended when such paths are involved. This file contains
 * pure logic; runtime wiring lives in sherpaFunasrRuntime.ts.
 */
import { needsNativeSafe } from './nativeSafePath';

export type FailureLanguage = 'zh' | 'en';

export interface FailureHintOptions {
  language: FailureLanguage;
  /** Defaults to process.platform; path hints are only appended on win32 */
  platform?: NodeJS.Platform;
}

const VAD_NULL_LINE = /vad is nullptr/i;
/** Lines that explain "why it failed": sherpa Validate checks, `Errors in config`, or file-open errors */
const REASON_LINE =
  /does not exist|errors? in config|failed|invalid|unable|cannot|not found/i;
/** Generic summary line; discarded when more specific reasons are available */
const GENERIC_REASON = /^errors? in config$/i;
/** Native library log prefix `<source_path>.cc:func:line `, meaningless to users */
const SOURCE_LOCATION = /^.*?\.(?:cc|cpp|h|hpp):\w+:\d+\s+/;
/** Error message patterns indicating the native library failed to open files or had an invalid config (other errors like cancelled/busy do not get the hint) */
const NATIVE_OPEN_FAILURE =
  /check your config|does not exist|failed to (?:read|open|create|load)|nullptr|errors? in config/i;

/**
 * How long to wait after an empty result before checking for a silent VAD failure. The worker's stderr (pipe)
 * and result messages (IPC) travel over two independent channels with no ordering guarantee; empty results are
 * rare anyway, so this brief delay is negligible.
 */
export const NATIVE_STDERR_DRAIN_MS = 200;

const MAX_RECENT_LINES = 20;
const MAX_REASONS = 2;
const MAX_COLLECT_DEPTH = 6;

const PATH_HINTS: Record<FailureLanguage, string> = {
  zh: 'A path contains non-ASCII characters (for example Chinese), which native libraries may fail to open on Windows. Set a path with ASCII characters only under Settings → Unified Storage Directory (for example D:\\VideoDubbing) and download or import the models again; if the app itself is installed in a folder with such characters, reinstall it into an ASCII-only folder.',
  en: 'A path contains non-ASCII characters (for example Chinese), which native libraries may fail to open on Windows. Set a path with ASCII characters only under Settings → Unified Storage Directory (for example D:\\VideoDubbing) and download or import the models again; if the app itself is installed in a folder with such characters, reinstall it into an ASCII-only folder.',
};

function stripSourceLocation(line: string): string {
  return line.replace(SOURCE_LOCATION, '').trim();
}

function pickReasons(recent: readonly string[]): string[] {
  const candidates = recent
    .filter((line) => REASON_LINE.test(line))
    .map(stripSourceLocation)
    .filter((line) => line.length > 0);
  const specific = candidates.filter((line) => !GENERIC_REASON.test(line));
  return (specific.length > 0 ? specific : candidates).slice(-MAX_REASONS);
}

/**
 * Observe native library stderr line by line: count `vad is nullptr`, and on the **first** occurrence save
 * preceding reason lines (subsequent hundreds of repeated lines are only counted, not stored).
 * One instance per worker process; reset when the worker restarts.
 */
export class NativeStderrWatch {
  private recent: string[] = [];
  private count = 0;
  private reasons: string[] = [];

  push(line: string): void {
    const text = line.trim();
    if (!text) return;
    if (VAD_NULL_LINE.test(text)) {
      if (this.count === 0) this.reasons = pickReasons(this.recent);
      this.count += 1;
      return;
    }
    this.recent.push(text);
    if (this.recent.length > MAX_RECENT_LINES) this.recent.shift();
  }

  /** Total `vad is nullptr` lines seen since the last reset */
  get nullVadCount(): number {
    return this.count;
  }

  /** Reasons given by the native library before the first `vad is nullptr` (may be empty) */
  get nullVadReasons(): readonly string[] {
    return this.reasons;
  }

  reset(): void {
    this.recent = [];
    this.count = 0;
    this.reasons = [];
  }
}

function appendPathHint(
  message: string,
  paths: readonly string[],
  options: FailureHintOptions,
): string {
  const platform = options.platform ?? process.platform;
  if (!paths.some((p) => needsNativeSafe(p, platform))) return message;
  if (message.includes(PATH_HINTS.zh) || message.includes(PATH_HINTS.en)) {
    return message;
  }
  return `${message} ${PATH_HINTS[options.language]}`;
}

/** Error message for silent VAD failure (zero speech segments + `vad is nullptr`). */
export function describeNullVad(
  input: FailureHintOptions & {
    reasons: readonly string[];
    /** Model paths passed to the native library (staged path if staged): append hint only if non-ASCII */
    paths: readonly string[];
  },
): string {
  const reason = input.reasons.join('; ');
  const head = `The local voice activity detection (VAD) model failed to load, so no speech could be detected${reason ? `: ${reason}` : '.'}`;
  return appendPathHint(head, input.paths, input);
}

/**
 * Append a path hint to "native library failed to open file" errors (e.g., `Please check your config!`);
 * appended only on Windows when non-ASCII paths are present; other errors (cancelled, busy, etc.) are returned as-is.
 */
export function withNonAsciiPathHint(
  message: string,
  paths: readonly string[],
  options: FailureHintOptions,
): string {
  if (!NATIVE_OPEN_FAILURE.test(message)) return message;
  return appendPathHint(message, paths, options);
}

/** Recursively collect all strings (model / tokens / directory paths) in request objects to check for non-ASCII paths. */
export function collectNativePaths(...values: unknown[]): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (
      depth >= MAX_COLLECT_DEPTH ||
      value === null ||
      typeof value !== 'object'
    ) {
      return;
    }
    const children = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) visit(child, depth + 1);
  };
  for (const value of values) visit(value, 0);
  return out;
}
