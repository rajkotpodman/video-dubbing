/**
 * Real-machine GPU enumeration check (runs on CI Windows runners; can also be run directly on your own machine).
 *
 * Unit tests for Windows detection use a Node child process to simulate PowerShell; here the real powershell.exe
 * runs the Win32_VideoController query to confirm real command-line escaping, output encoding, that all output
 * formats can be parsed, that timing is within expectations, and that there are no uncaught exceptions from start
 * to finish (systeminformation writing EPIPE on Windows looks like an uncaught exception).
 * Linux / macOS use systeminformation.graphics(), which is run here with the real library to confirm it still works.
 *
 * Usage: tsx scripts/gpu/probe-gpu.ts
 * Exit code: 0 pass; 1 assertion failed. Having no GPU on the machine (common on CI VMs) is not considered a failure;
 * only a notice is printed.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import * as si from 'systeminformation';
import {
  buildWindowsGpuProbeCommand,
  enumerateGenericGpus,
  parseWindowsGpuProbeOutput,
  WINDOWS_GPU_PROBE_TIMEOUT_MS,
} from '../../main/helpers/gpuEnumeration';
import { runCommandOrThrow } from '../../main/helpers/runCommand';

/** Slower than this only prints a warning and is not treated as a failure (slow PowerShell cold start is an environment issue, not a detection bug) */
const WINDOWS_SLOW_PROBE_MS = 5_000;

const failures: string[] = [];
function expect(condition: unknown, message: string): void {
  if (condition) {
    console.log(`  ✓ ${message}`);
  } else {
    failures.push(message);
    console.error(`  ✗ ${message}`);
  }
}

interface Captured {
  code: number | string;
  killed: boolean;
  stdout: string;
  stderr: string;
  ms: number;
}

/** Same parameters as the production path, but also keep stderr so we can see if PowerShell writes anything to stderr on a real machine. */
function capture(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<Captured> {
  return new Promise((resolve) => {
    const started = Date.now();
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
        resolve({
          code: error ? ((error as { code?: number | string }).code ?? 1) : 0,
          killed: !!(error && error.killed),
          stdout: String(stdout),
          stderr: String(stderr),
          ms: Date.now() - started,
        });
      },
    );
  });
}

async function probeWindows(): Promise<void> {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const { file, args } = buildWindowsGpuProbeCommand(systemRoot);
  console.log(`command: ${file}`);
  console.log(`script: ${args[3]}`);

  let run = await capture(file, args, WINDOWS_GPU_PROBE_TIMEOUT_MS);
  let retried = false;
  const report = (label: string, result: Captured) => {
    console.log(
      `\n${label} (${result.ms} ms): exit=${result.code}${result.killed ? ' (killed by timeout)' : ''}`,
    );
    console.log(`  stdout: ${JSON.stringify(result.stdout)}`);
    console.log(`  stderr: ${JSON.stringify(result.stderr)}`);
  };
  report('first run', run);
  // Cold-start duration is the basis for budget tuning: the first run on a real machine has exceeded 10 seconds, while subsequent runs take tenths of a second to a few seconds.
  // Log it regardless of success or failure so we don't have to dig through raw logs.
  console.log(
    `::notice::Windows PowerShell GPU probe first run took ${run.ms} ms (budget ${WINDOWS_GPU_PROBE_TIMEOUT_MS} ms, ${run.code === 0 ? 'succeeded' : 'failed'})`,
  );

  if (run.code !== 0) {
    // Cold starts can occasionally be very slow: retry once to distinguish "occasional slow cold start" from "command itself does not work".
    // The app itself does not retry: if it fails, it falls back, logs the reason, and keeps the degraded result for the session.
    console.log('\nFirst run did not succeed, retrying...');
    run = await capture(file, args, WINDOWS_GPU_PROBE_TIMEOUT_MS);
    retried = true;
    report('retry', run);
  }
  if (run.code === 0 && (retried || run.ms > WINDOWS_SLOW_PROBE_MS)) {
    console.log(
      `::warning::Windows PowerShell GPU probe was slow or failed on first run (${retried ? 'after retry' : 'total'} ${run.ms} ms): slow cold start is an environment factor`,
    );
  }
  if (run.stderr.trim()) {
    // systeminformation kills the child process on any stderr output, causing queued stdin writes to fail with EPIPE
    console.log(
      `::notice::PowerShell produced output on stderr (systeminformation would kill the child process): ${JSON.stringify(run.stderr.slice(0, 300))}`,
    );
  }

  console.log('\nassertions:');
  expect(run.code === 0, 'Windows: PowerShell probe command exited cleanly (exit 0)');
  const gpus = parseWindowsGpuProbeOutput(run.stdout);
  console.log(`  parsed result: ${JSON.stringify(gpus)}`);
  expect(
    gpus.length > 0 || run.stdout.trim() === '',
    'Windows: at least one GPU is parsed when stdout is non-empty (no GPU= lines indicates bad format or encoding)',
  );
  expect(
    gpus.every((gpu) => gpu.model.length > 0),
    'Windows: every GPU has a model name',
  );
  if (run.code === 0 && gpus.length === 0) {
    console.log(
      '::warning::No GPUs were enumerated on this machine (common on CI VMs): the probe command works, but there is no comparison data',
    );
  }

  // Production entry point (enumerateGenericGpus → probeWindowsGpus → runCommandOrThrow) should match the direct run above.
  // If it throws, record it as a failure rather than letting an exception abort the rest of the check.
  const started = Date.now();
  try {
    const viaApi = await enumerateGenericGpus({
      platform: 'win32',
      siGraphics: () =>
        Promise.reject(new Error('Windows should not call si.graphics()')),
      run: runCommandOrThrow,
      systemRoot,
    });
    console.log(`\nRun production entry point (${Date.now() - started} ms)`);
    expect(
      JSON.stringify(viaApi) === JSON.stringify(gpus),
      'Windows: production entry point matches direct parsing result',
    );
  } catch (error) {
    expect(
      false,
      `Windows: production entry point did not throw (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

async function probeOthers(): Promise<void> {
  const started = Date.now();
  const gpus = await enumerateGenericGpus({
    platform: process.platform,
    siGraphics: () => si.graphics(),
    run: runCommandOrThrow,
  });
  console.log(
    `\nsysteminformation.graphics() (${Date.now() - started} ms): ${JSON.stringify(gpus)}`,
  );
  console.log('\nassertions:');
  expect(Array.isArray(gpus), `${process.platform}: returns an array without throwing`);
  expect(
    gpus.every((gpu) => gpu.model.length > 0 || gpu.vendor.length > 0),
    `${process.platform}: entries with neither model nor vendor are filtered out`,
  );
  if (gpus.length === 0) {
    console.log(
      '::warning::No GPUs were enumerated on this machine (common on CI VMs): flow works, but there is no comparison data',
    );
  }
}

async function main() {
  // Throughout the check, any uncaught exception is treated as a failure (this matches the production dialog)
  const uncaught: Error[] = [];
  process.on('uncaughtException', (error) => uncaught.push(error));
  process.on('unhandledRejection', (reason) =>
    uncaught.push(reason instanceof Error ? reason : new Error(String(reason))),
  );

  const cpus = os.cpus();
  console.log(
    `GPU enumeration real-machine check · ${process.platform}/${process.arch} · ${os.release()} · ${cpus[0]?.model?.trim()} x${cpus.length}`,
  );

  try {
    if (process.platform === 'win32') {
      await probeWindows();
    } else {
      await probeOthers();
    }
  } catch (error) {
    // Any unexpected error must fail the check: never exit quietly and let CI think it passed
    expect(
      false,
      `Exception thrown during check: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  }

  // Allow time for any late async 'error' events to surface
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(uncaught.length === 0, 'No uncaught exceptions throughout the process');
  if (uncaught.length > 0) {
    console.error(uncaught.map((error) => error.stack).join('\n'));
  }

  if (failures.length > 0) {
    console.error(
      `\nProbe check failed (${failures.length}):\n  - ${failures.join('\n  - ')}`,
    );
    process.exit(1);
  }
  console.log('\nProbe check passed');
}

// Rejections in main must also exit non-zero instead of being silently dropped
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
