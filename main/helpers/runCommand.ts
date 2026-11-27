import { execFile, type ExecFileException } from 'child_process';

/** Collapse execFile failure reason to a single line: timeout, non-zero exit (with first line of stderr), or failed to start. */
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

/**
 * Run an external command and return stdout; throw with reason on failure (timeout, non-zero exit, or failed to start). Hides console window.
 *
 * Arguments are passed only via argv: nothing is written to child stdin (EPIPE on stdin is an async
 * event that caller try/catch cannot catch), and the child process is not killed merely because stderr has output.
 */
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
