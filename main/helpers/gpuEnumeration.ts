/**
 * Generic GPU enumeration (name + vendor). Relies only on injected dependencies without touching Electron, making it easy to test in CI.
 *
 * Windows cannot use systeminformation.graphics() (pinned at 5.27.7 in this repo):
 *   - It spawns 7 PowerShell processes at once (powershell -NoProfile -NoLogo -InputFormat Text -NoExit
 *     -ExecutionPolicy Unrestricted -Command -), writes commands to each child's stdin
 *     (write -> write('exit') -> end()) without attaching an 'error' listener to stdin,
 *     and calls child.kill() on any output to PowerShell's stderr.
 *     Pipe writes on Windows are asynchronous: the first write is in flight while the second queues into the buffer
 *     and is flushed from clearBuffer only after the first completes.
 *     If the child exits before then (exits, gets killed, blocked by policy, etc.), that write hits EPIPE:
 *     an unhandled asynchronous 'error' event in the main process that manifests as a startup crash dialog:
 *     "A JavaScript error occurred in the main process: Error: write EPIPE".
 *     Caller-side try/catch, Promise.race, or .catch() cannot intercept it.
 *     Reproduced on windows-latest using a "PowerShell that exits on startup": in Electron 30.5.1 (Node 20.16.0),
 *     the crash stack matched user screenshots frame-for-frame (clearBuffer <- onwrite <- onWriteComplete).
 *     Why PowerShell exits prematurely on affected user machines is inconclusive (natural runs on windows-latest—idle,
 *     full CPU load, or 3x concurrent graphics()—did not trigger it, and PowerShell wrote nothing to stderr).
 *     Rather than relying on a specific root cause, we remove that dangerous code path entirely.
 *   - Spawning 7 processes sequentially plus synchronous execSync nvidia-smi starves the main thread of I/O for a long time;
 *     meanwhile multiple callers concurrently request GPU info during startup (see single-flight cache in cudaUtils.ts).
 *     On windows-latest, 3 concurrent graphics() calls take 5.5 to 12.9 seconds.
 * Here we spawn only a single PowerShell: pass the command via argv, never write to stdin, never kill on stderr, and always fall back on failure/timeout.
 */

/**
 * Run an external command and capture stdout. Returns null on failure, timeout, or non-zero exit, or throws a reasoned error
 * (runCommandOrThrow in runCommand.ts: timeout / exit code + first line of stderr / spawn failure), which gets logged.
 */
export type RunCommand = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<string | null>;

/** Raw GPU description: model maps to Win32_VideoController.Name, vendor maps to AdapterCompatibility. */
export interface RawGpu {
  model: string;
  vendor: string;
  /** Windows Win32_VideoController.DriverVersion (all vendors). */
  driverVersion?: string;
}

/**
 * Timeout for Windows probe: a cold-start PowerShell process can take over 10 seconds.
 * On windows-latest, the first probe run was aborted at 10 s (10137 ms), while a retry took 4.1 s;
 * on another runner the first run took 2.5 s and a repeat run took just 0.3 s.
 * Too short a budget causes slow machines to time out and fall back on the first probe, and the degraded result stays cached for the session.
 * The app pre-warms this on startup (background.ts) and concurrent calls share the same probe, so extra headroom rarely delays task startup.
 */
export const WINDOWS_GPU_PROBE_TIMEOUT_MS = 30_000;

const GPU_LINE = /^GPU=(.*)$/;

/**
 * Windows probe command: locates powershell.exe by absolute path (avoiding PATH hijacking) and intentionally omits
 * -EncodedCommand / -ExecutionPolicy (common malicious script patterns that trigger AV alerts).
 * Avoid double quotes inside the script: Windows command-line escaping corrupts them.
 */
export function buildWindowsGpuProbeCommand(systemRoot = 'C:\\Windows'): {
  file: string;
  args: string[];
} {
  const script =
    // Disable progress output to avoid extraneous noise when output is redirected
    `$ErrorActionPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'; ` +
    // Force UTF-8 output for localized GPU names; ignore failures in Constrained Language Mode (garbled text won't affect vendor detection)
    `try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ` +
    `Get-CimInstance Win32_VideoController | ForEach-Object { 'GPU2=' + $_.Name + '|' + $_.AdapterCompatibility + '|' + $_.DriverVersion }`;
  return {
    file: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
  };
}

/** Parse GPU2=name|vendor|driverVersion; supports legacy GPU=name|vendor and ignores BOM and noise lines. */
export function parseWindowsGpuProbeOutput(output: string | null): RawGpu[] {
  const gpus: RawGpu[] = [];
  for (const rawLine of (output ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '').trim();
    if (line.startsWith('GPU2=')) {
      const fields = line.slice(5).split('|');
      if (fields.length < 3) continue;
      const driverVersion = fields.pop()!.trim();
      const vendor = fields.pop()!.trim();
      const model = fields.join('|').trim();
      if (model || vendor)
        gpus.push({
          model,
          vendor,
          ...(driverVersion ? { driverVersion } : {}),
        });
      continue;
    }
    // Older probe output remains readable (including saved reports and test fixtures).
    const match = line.match(GPU_LINE);
    if (!match) continue;
    // Vendor names almost never contain '|', while model names occasionally do: split on the last '|'
    const body = match[1];
    const cut = body.lastIndexOf('|');
    const model = (cut < 0 ? body : body.slice(0, cut)).trim();
    const vendor = (cut < 0 ? '' : body.slice(cut + 1)).trim();
    if (model || vendor) gpus.push({ model, vendor });
  }
  return gpus;
}

/**
 * Probe Windows GPUs with a single PowerShell invocation.
 * Throws with reason if the command fails to run or times out; returns [] if it succeeds with no GPUs found.
 */
export async function probeWindowsGpus(
  run: RunCommand,
  systemRoot?: string,
  timeoutMs = WINDOWS_GPU_PROBE_TIMEOUT_MS,
): Promise<RawGpu[]> {
  const { file, args } = buildWindowsGpuProbeCommand(systemRoot);
  let output: string | null;
  try {
    output = await run(file, args, timeoutMs);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Windows GPU probe failed: ${reason}`);
  }
  if (output === null) {
    throw new Error('Windows GPU probe failed or timed out');
  }
  return parseWindowsGpuProbeOutput(output);
}

export interface GenericGpuDeps {
  platform: NodeJS.Platform;
  /** systeminformation.graphics(), used only on non-Windows platforms */
  siGraphics: () => Promise<{
    controllers?: Array<{ model?: string; vendor?: string }>;
  }>;
  run: RunCommand;
  /** Windows %SystemRoot% */
  systemRoot?: string;
  /** Timeout for non-Windows graphics(), defaults to 10s */
  timeoutMs?: number;
}

/**
 * Enumerate GPU names and vendors. Throws on failure so the caller can decide how to fall back (detectGpus falls back to nvidia-smi results).
 */
export async function enumerateGenericGpus(
  deps: GenericGpuDeps,
): Promise<RawGpu[]> {
  if (deps.platform === 'win32') {
    return probeWindowsGpus(deps.run, deps.systemRoot);
  }

  const timeoutMs = deps.timeoutMs ?? 10_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    const graphics = await Promise.race([
      deps.siGraphics(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('GPU detection timeout')),
          timeoutMs,
        );
      }),
    ]);
    return (graphics.controllers ?? [])
      .filter((controller) => controller.model || controller.vendor)
      .map((controller) => ({
        model: controller.model ?? '',
        vendor: controller.vendor ?? '',
      }));
  } finally {
    if (timer) clearTimeout(timer);
  }
}
