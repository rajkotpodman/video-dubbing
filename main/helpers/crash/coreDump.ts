/**
 * Linux: let a crashing process exit promptly instead of waiting for the OS to finish writing a core dump. Depends only on fs, never touches electron.
 *
 * Problem: default pipe-based core_pattern (systemd-coredump, apport) keeps a crashed process alive until the core dump finishes writing.
 * Measured on GitHub ubuntu-24.04 (kernel 6.17, core_pattern=|systemd-coredump):
 * without mitigation, the main process did not exit for 90s after crashing (5 out of 5 runs), leaving the user staring at a frozen window instead of an immediate crash exit;
 * an unhardened utilityProcess crash was also not reported after 30s.
 *
 * Approach: write 0 to /proc/<pid>/coredump_filter so system core dumps exclude memory contents and stay ~10 KB.
 * Written synchronously with no external command, avoiding the "too late" race of prlimit. Per proc(5), this setting is inherited across fork
 * and preserved across execve, so writing it once at main-process startup also benefits child processes spawned afterward (utilityProcess, ffmpeg,
 * python sidecar, ...).
 *
 * Does not affect Crashpad dumps: Crashpad dumps are read from process memory by the crashReporter helper process inside the crash signal handler,
 * independent of system core dumps.
 *
 * Trade-off: system core dumps no longer contain memory. Crash context is provided by crashReporter dumps, so the main process only applies this
 * after crashReporter has started (see crashReporting.ts); to inspect a full system core with gdb,
 * set VIDEO_DUBBING_KEEP_SYSTEM_CORE=true to preserve the OS default.
 */
import fs from 'fs';

/** Fallback toggle: VIDEO_DUBBING_KEEP_SYSTEM_CORE=true skips shrinking the main process's system core, keeping the OS default. */
export const KEEP_SYSTEM_CORE_ENV = 'VIDEO_DUBBING_KEEP_SYSTEM_CORE';

export type CoreDumpShrink =
  | { status: 'applied' }
  | { status: 'skipped'; reason: 'not-linux' | 'kept-by-env' }
  | { status: 'failed'; reason: string };

type WriteFile = (file: string, data: string) => void;

const defaultWriteFile: WriteFile = (file, data) =>
  fs.writeFileSync(file, data);

function failureText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code) return code;
  const message =
    error instanceof Error
      ? error.message.split('\n')[0]
      : String(error ?? '').split('\n')[0];
  return message || 'write failed';
}

/**
 * Write 0 to coredump_filter for a process (pid, or 'self').
 * Returns null on success, or an error reason string on failure; never throws.
 */
export function writeCoreDumpFilter(
  target: number | 'self',
  writeFile: WriteFile = defaultWriteFile,
): string | null {
  try {
    writeFile(`/proc/${target}/coredump_filter`, '0');
    return null;
  } catch (error) {
    return failureText(error);
  }
}

export interface CoreDumpDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  writeFile: WriteFile;
}

/** Shrink system core dumps for this process (and subsequently spawned child processes). Only acts on Linux; any failure simply returns the reason. */
export function shrinkOwnCoreDump(
  deps: Partial<CoreDumpDeps> = {},
): CoreDumpShrink {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'linux') return { status: 'skipped', reason: 'not-linux' };
  if (env[KEEP_SYSTEM_CORE_ENV] === 'true') {
    return { status: 'skipped', reason: 'kept-by-env' };
  }
  const failure = writeCoreDumpFilter('self', deps.writeFile);
  return failure === null
    ? { status: 'applied' }
    : { status: 'failed', reason: failure };
}

export interface CoreDumpLogLine {
  message: string;
  level: 'info' | 'warning';
}

/** One-line summary for the startup log; nothing to report on Windows / macOS, so returns null. */
export function describeCoreDumpShrink(
  result: CoreDumpShrink,
): CoreDumpLogLine | null {
  switch (result.status) {
    case 'applied':
      return {
        message:
          'System core dumps of this process and its children are shrunk (coredump_filter=0); a crash exits promptly and the crashReporter dump is the record',
        level: 'info',
      };
    case 'skipped':
      return result.reason === 'kept-by-env'
        ? {
            message: `System core dumps kept at the system default (${KEEP_SYSTEM_CORE_ENV}=true); on systems that pipe core dumps a crashed process may take a long time to exit`,
            level: 'info',
          }
        : null;
    case 'failed':
      return {
        message: `Could not shrink the system core dump of this process (${result.reason}); on systems that pipe core dumps a crashed process may take a long time to exit`,
        level: 'warning',
      };
  }
}
