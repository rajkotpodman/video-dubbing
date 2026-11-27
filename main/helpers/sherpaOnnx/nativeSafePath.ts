/**
 * Allow the sherpa-onnx native library on Windows to open bundled models whose paths contain non-ASCII characters.
 *
 * Root cause (verified on GitHub Actions windows-latest, code page 1252, which like Chinese GBK is a non-UTF-8 code page):
 * The C++ layer of sherpa-onnx uses narrow-character APIs (fopen / std::ifstream) to open files, while Node passes
 * UTF-8 bytes. When the system code page is not UTF-8, those bytes are decoded as the local code page, turning
 * the path into a different, non-existent name:
 *   - silero VAD: constructor fails silently, every subsequent call logs `vad is nullptr`, always yielding 0 speech segments;
 *   - denoiser / recognition / TTS / speaker diarization: constructor throws `Please check your config!`;
 *   - readWave throws `Failed to read ...`, writeWave returns false.
 * When the username contains Chinese characters, the default install directory, userData, and %TEMP% all fall under
 * non-ASCII paths, causing everything to fail.
 *
 * Handled by file type (only category 1 is handled here):
 *   1. Small bundled shared models (silero VAD ≈ 2 MB, gtcrn ≈ 0.5 MB): copy to an ASCII-only directory,
 *      content-addressed (sha1), and have the native library open the copy;
 *   2. User audio: do not copy; read/write wav via JS in the worker instead (see extraResources/sherpa/worker/wav-io.js);
 *   3. Multi-GB user models: do not move; surface an actionable hint on failure.
 *
 * Intervenes only on win32 when the path contains non-ASCII characters; returns paths unchanged otherwise, leaving ASCII users unaffected.
 * This module does not import electron; userData is passed in by the caller for easy unit testing.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export type NativeSafeLogLevel = 'info' | 'warning' | 'error';

export interface NativeSafeOptions {
  /** Defaults to process.platform; used in tests to simulate Windows */
  platform?: NodeJS.Platform;
  /** Defaults to process.env; reads ProgramData / PUBLIC / SystemDrive */
  env?: NodeJS.ProcessEnv;
  /** Electron's app.getPath('userData'); automatically excluded if it contains non-ASCII characters */
  userDataDir?: string;
  /** Explicitly specify candidate directories (skipping userData / env derivation), mainly for testing */
  baseDirs?: string[];
  log?: (message: string, level: NativeSafeLogLevel) => void;
  /** Files larger than this size are not staged (this function targets small bundled models only); defaults to 64 MiB */
  maxBytes?: number;
}

const NON_ASCII = /[^\x00-\x7F]/;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const STAGING_SUBDIR = 'native-models';

/** Whether the path contains non-ASCII characters (including CJK, accented Latin letters, and emoji). */
export function hasNonAscii(value: string): boolean {
  return NON_ASCII.test(value);
}

/** Whether the native library might fail to open this path: only on Windows when the path contains non-ASCII characters. */
export function needsNativeSafe(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' && hasNonAscii(filePath);
}

/**
 * Candidate staging directories ordered by priority; candidates that themselves contain non-ASCII characters are excluded (otherwise staging is pointless):
 *   1. <userData>/native-models                       Standard choice when the username is ASCII
 *   2. %ProgramData%\VideoDubbing\native-models       First choice when the username has non-ASCII characters (all users can create dirs here)
 *   3. %PUBLIC%\VideoDubbing\native-models
 *   4. %SystemDrive%\VideoDubbing\native-models
 * If a directory written earlier by another Windows user is read-only for the current user, content addressing + byte-for-byte verification still allows reuse;
 * if unwritable, it naturally falls through to the next candidate. Non-Windows platforms do not need staging and return an empty array.
 */
export function stagingBaseDirs(
  options: Pick<NativeSafeOptions, 'platform' | 'env' | 'userDataDir'> = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return [];
  const env = options.env ?? process.env;

  const candidates: string[] = [];
  if (options.userDataDir) {
    candidates.push(path.join(options.userDataDir, STAGING_SUBDIR));
  }
  if (env.ProgramData) {
    candidates.push(path.join(env.ProgramData, 'VideoDubbing', STAGING_SUBDIR));
  }
  if (env.PUBLIC) {
    candidates.push(path.join(env.PUBLIC, 'VideoDubbing', STAGING_SUBDIR));
  }
  if (env.SystemDrive) {
    // SystemDrive looks like `C:`; join adds the separator to produce an absolute path C:\VideoDubbing\native-models
    candidates.push(path.join(env.SystemDrive, 'VideoDubbing', STAGING_SUBDIR));
  }
  return candidates.filter(
    (dir, index) => !hasNonAscii(dir) && candidates.indexOf(dir) === index,
  );
}

interface StagedEntry {
  path: string;
  size: number;
}

/** Per-process cache: source path -> verified usable staged copy. */
const stagedCache = new Map<string, StagedEntry>();

/** For testing only: clear per-process cache to simulate a "fresh process". */
export function resetNativeSafePathCacheForTest(): void {
  stagedCache.clear();
}

/** Replace non-ASCII characters in filename with underscores; fall back to model + original extension if the entire stem is stripped. */
function asciiFileName(name: string): string {
  const cleaned = name.replace(/[^\x20-\x7E]+/g, '_');
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  return /[A-Za-z0-9]/.test(stem) ? cleaned : `model${ext}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Target file exists and matches the source contents byte for byte. */
function isIntactCopy(target: string, data: Buffer): boolean {
  try {
    if (fs.statSync(target).size !== data.length) return false;
    return fs.readFileSync(target).equals(data);
  } catch {
    return false;
  }
}

/** Write to a temporary file first, then rename: prevents another process from reading a half-written model. */
function writeCopy(target: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto
    .randomBytes(4)
    .toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Temp file might not have been created
    }
    // Target might have just been written by another process (or is in use): reuse if contents are intact
    if (isIntactCopy(target, data)) return;
    throw error;
  }
}

/**
 * Copy a bundled model to an ASCII-only directory and return the copy's path.
 * On failure (source unreadable / too large / all candidate directories unwritable), return the original path
 * and log a warning; behavior is no worse than not staging.
 */
export function stageBundledModel(
  sourcePath: string,
  options: NativeSafeOptions = {},
): string {
  const log = options.log ?? (() => undefined);

  const cached = stagedCache.get(sourcePath);
  if (cached) {
    try {
      if (fs.statSync(cached.path).size === cached.size) return cached.path;
    } catch {
      // Staged copy was deleted: re-stage below
    }
    stagedCache.delete(sourcePath);
  }

  let data: Buffer;
  try {
    const limit = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (fs.statSync(sourcePath).size > limit) {
      log(
        `native-safe: ${sourcePath} is larger than ${limit} bytes, not staged`,
        'warning',
      );
      return sourcePath;
    }
    data = fs.readFileSync(sourcePath);
  } catch (error) {
    log(
      `native-safe: cannot read ${sourcePath} for staging: ${errorText(error)}`,
      'warning',
    );
    return sourcePath;
  }

  const digest = crypto.createHash('sha1').update(data).digest('hex');
  const name = asciiFileName(path.basename(sourcePath));
  const bases = options.baseDirs ?? stagingBaseDirs(options);
  const failures: string[] = [];

  for (const base of bases) {
    const target = path.join(base, digest.slice(0, 16), name);
    try {
      if (!isIntactCopy(target, data)) writeCopy(target, data);
      stagedCache.set(sourcePath, { path: target, size: data.length });
      log(
        `native-safe: staged ${sourcePath} -> ${target} (native libraries cannot open non-ASCII paths on Windows)`,
        'info',
      );
      return target;
    } catch (error) {
      failures.push(`${base}: ${errorText(error)}`);
    }
  }

  log(
    `native-safe: could not stage ${sourcePath} to an ASCII path, native libraries may fail to open it (${
      failures.length > 0 ? failures.join('; ') : 'no candidate directory'
    })`,
    'warning',
  );
  return sourcePath;
}

/**
 * Call before passing to the native library: returns an ASCII copy path when needed, otherwise returns as-is.
 * Empty strings are returned as-is (the caller decides how to handle missing models).
 */
export function ensureNativeSafeModelPath(
  filePath: string,
  options: NativeSafeOptions = {},
): string {
  if (!filePath || !needsNativeSafe(filePath, options.platform)) {
    return filePath;
  }
  return stageBundledModel(filePath, options);
}
