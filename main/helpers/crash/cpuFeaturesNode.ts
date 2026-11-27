/**
 * "Real dependencies" for CPU instruction set probing: uses only Node built-ins os / fs / child_process, never touches electron,
 * so it can both be used by the app and run directly on real CI machines (scripts/crash/probe-cpu.ts) for verification.
 */
import fs from 'fs';
import os from 'os';
import { execFile, type ExecFileException } from 'child_process';
import { parseCpuCache, type CpuProbeDeps } from './cpuFeatures';

const SYSCTL = '/usr/sbin/sysctl';
const SYSCTL_TIMEOUT_MS = 3000;

export interface NodeProbeOptions {
  /** Whether an x64 process is running under ARM translation; Node itself cannot tell, so the caller (Electron) provides it */
  translated: boolean;
  /** Cache file for Windows probe results; null disables caching */
  cacheFile: string | null;
}

/** Compress an execFile failure into one line: timeout, non-zero exit (with first line of stderr), or launch failure. */
export function describeCommandFailure(
  error: ExecFileException,
  stderr: unknown,
  timeoutMs: number,
): string {
  if (error.killed) return `timed out after ${timeoutMs} ms`;
  if (typeof error.code === 'number') {
    const line = String(stderr ?? '')
      .split(/\r?\n/)
      .map((text) => text.trim())
      .find(Boolean);
    return `exit code ${error.code}${line ? `: ${line.slice(0, 200)}` : ''}`;
  }
  return `could not start (${error.code ?? error.message})`;
}

/** Run an external command and return stdout; throw with reason on failure (timeout, non-zero exit, launch error). Suppresses console window. */
export function runCommandOrThrow(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) return resolve(String(stdout));
          reject(new Error(describeCommandFailure(error, stderr, timeoutMs)));
        },
      );
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Run an external command and return stdout; return null on failure, timeout, or non-zero exit. Suppresses console window. */
export function runCommand(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  return runCommandOrThrow(file, args, timeoutMs).catch(() => null);
}

export function createNodeProbeDeps(options: NodeProbeOptions): CpuProbeDeps {
  const { cacheFile } = options;
  return {
    platform: process.platform,
    arch: process.arch,
    translated: options.translated,
    osRelease: os.release(),
    cpuModel: os.cpus()[0]?.model?.trim() || null,
    readFile: async (file) => {
      try {
        return await fs.promises.readFile(file, 'utf8');
      } catch {
        return null;
      }
    },
    sysctl: async (key) => {
      const out = await runCommand(SYSCTL, ['-n', key], SYSCTL_TIMEOUT_MS);
      return out === null ? null : out.trim();
    },
    // The probe report's note records failure reasons, so use the throwing variant here (sysctl still uses runCommand returning null)
    run: runCommandOrThrow,
    ...(cacheFile
      ? {
          cache: {
            read: () => {
              try {
                return parseCpuCache(fs.readFileSync(cacheFile, 'utf8'));
              } catch {
                return null;
              }
            },
            write: (entry) => {
              fs.writeFileSync(cacheFile, JSON.stringify(entry));
            },
          },
        }
      : {}),
    now: Date.now,
    systemRoot: process.env.SystemRoot,
  };
}
