/**
 * CPU instruction set probing (advisory warning only, never blocks execution).
 *
 * The built-in whisper prebuilt x64 acceleration package is compiled with AVX / AVX2 / F16C / FMA / BMI2;
 * missing any of them causes an "illegal instruction" crash on load or transcription (reproduced in QEMU; see crash-protection verification notes).
 * This provides an early warning before a crash occurs:
 *
 * - Tri-state: true = present, false = definitely absent, null = could not probe. Only an explicit false triggers a warning;
 *   null is always treated as "unknown", never as "absent".
 * - Linux reads /proc/cpuinfo; macOS Intel reads sysctl hw.optional.*;
 *   Windows can only query AVX / AVX2 via PowerShell's IsProcessorFeaturePresent (no constants exist for FMA, F16C, BMI2).
 * - When an x64 process runs under ARM translation (Rosetta, Windows x64 emulation), probe values are unreliable, so no check is performed.
 * - All external access goes through dependency injection (CpuProbeDeps) with fakes in unit tests; any failure resolves to "unknown" without throwing.
 */
import {
  REQUIRED_X64_FEATURES,
  type CpuAdvisory,
  type CpuFeatureReport,
  type CpuFeatureValue,
  type RequiredCpuFeature,
} from '../../../types/cpuAdvisory';
import { parseProcCpuinfo } from './cpuInfo';

export { REQUIRED_X64_FEATURES };

/**
 * Timeout for the external command (PowerShell cold start + Add-Type compilation).
 * Most real-machine CI runs take 0.3 to 2.3s, but on the very first run one machine didn't finish within 10s (the next three runs were fine; never reproduced,
 * likely an occasional slow PowerShell cold start on that VM). Probing runs in the background without blocking startup or UI, so we allow up to 30s;
 * a timeout simply yields "unknown" and emits no warning.
 */
export const WINDOWS_PROBE_TIMEOUT_MS = 30_000;

/**
 * On Windows, IsProcessorFeaturePresent recognizes AVX (39) and AVX2 (40) only on Windows 10 2004 (build 19041) and later.
 * Earlier OS versions return FALSE for unrecognized constants, which must not be treated as "CPU lacks the feature".
 */
export const WINDOWS_MIN_BUILD_FOR_AVX_PROBE = 19041;

const WINDOWS_FEATURE_IDS = { avx: 39, avx2: 40 } as const;

const MAC_OIDS: Record<RequiredCpuFeature, string> = {
  avx: 'hw.optional.avx1_0',
  avx2: 'hw.optional.avx2_0',
  fma: 'hw.optional.fma',
  f16c: 'hw.optional.f16c',
  bmi2: 'hw.optional.bmi2',
};

export type CpuFeatures = Record<RequiredCpuFeature, CpuFeatureValue>;

export interface CpuFeatureCacheEntry {
  /** Key composed of CPU model + OS version; changing either invalidates the cache */
  key: string;
  features: CpuFeatures;
  detectedAt: number;
}

export interface CpuProbeDeps {
  platform: NodeJS.Platform;
  arch: string;
  /** Whether an x64 process is running under ARM translation (Electron's app.runningUnderARM64Translation) */
  translated: boolean;
  /** os.release(); on Windows looks like 10.0.19045 */
  osRelease: string;
  cpuModel: string | null;
  /** Read a text file; return null if missing or failed */
  readFile: (file: string) => Promise<string | null>;
  /** Read a sysctl value; return null if the OID does not exist or failed */
  sysctl: (key: string) => Promise<string | null>;
  /**
   * Run an external command and return stdout; return null on failure/timeout/non-zero exit, or throw an error with a reason
   * (the reason is written into the probe report's note so diagnostic bundles show whether it timed out or failed to launch).
   */
  run: (
    file: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<string | null>;
  /** Windows probing is relatively slow, so results are cached by CPU model + OS version; omit to disable caching */
  cache?: {
    read: () => CpuFeatureCacheEntry | null;
    write: (entry: CpuFeatureCacheEntry) => void;
  };
  now: () => number;
  /** Windows %SystemRoot%, used to locate powershell.exe (avoiding hijacking by a same-named binary in PATH) */
  systemRoot?: string;
}

export function unknownFeatures(): CpuFeatures {
  return { avx: null, avx2: null, fma: null, f16c: null, bmi2: null };
}

/** Linux: derive features from /proc/cpuinfo flags; failing to read flags must not be treated as "all absent". */
export function featuresFromProcFlags(flags: string[]): CpuFeatures {
  if (flags.length === 0) return unknownFeatures();
  const set = new Set(flags);
  return {
    avx: set.has('avx'),
    avx2: set.has('avx2'),
    fma: set.has('fma'),
    f16c: set.has('f16c'),
    bmi2: set.has('bmi2'),
  };
}

/** sysctl boolean OID: 1 = present, 0 = absent; missing or unreadable OID is unknown, not "absent". */
export function parseSysctlBool(value: string | null): CpuFeatureValue {
  const text = value?.trim();
  if (text === '1') return true;
  if (text === '0') return false;
  return null;
}

/** Build number from os.release() (10.0.19045); returns null if unparseable. */
export function windowsBuildOf(release: string): number | null {
  const [major, , build] = release.split('.');
  if (Number(major) < 10) return null;
  const parsed = Number(build);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Windows probe command. Intentionally avoids -EncodedCommand: that pattern is commonly flagged as suspicious by antivirus software;
 * the plain-text script is only two lines and doesn't need encoding to dodge quotes.
 */
export function buildWindowsProbeCommand(systemRoot = 'C:\\Windows'): {
  file: string;
  args: string[];
} {
  const script =
    `Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint f);' -Name Cpu -Namespace VideoDubbing; ` +
    `foreach ($id in ${WINDOWS_FEATURE_IDS.avx},${WINDOWS_FEATURE_IDS.avx2}) { "$id=" + [VideoDubbing.Cpu]::IsProcessorFeaturePresent($id) }`;
  return {
    file: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
  };
}

/** Parse probe command output: each line looks like `40=True`; ignore everything else (compiler warnings, etc.). */
export function parseWindowsProbeOutput(
  output: string | null,
): Partial<Record<number, boolean>> {
  const got: Partial<Record<number, boolean>> = {};
  for (const line of (output ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)=(true|false)$/i);
    if (match) got[Number(match[1])] = match[2].toLowerCase() === 'true';
  }
  return got;
}

function isFeatureValue(value: unknown): value is CpuFeatureValue {
  return value === null || typeof value === 'boolean';
}

/** Read cache file contents; treat any invalid format as a cache miss. */
export function parseCpuCache(text: string): CpuFeatureCacheEntry | null {
  try {
    const data = JSON.parse(text);
    if (typeof data?.key !== 'string' || typeof data?.detectedAt !== 'number') {
      return null;
    }
    const features = unknownFeatures();
    for (const name of REQUIRED_X64_FEATURES) {
      const value = data.features?.[name];
      if (value !== undefined && !isFeatureValue(value)) return null;
      features[name] = value ?? null;
    }
    return { key: data.key, features, detectedAt: data.detectedAt };
  } catch {
    return null;
  }
}

function cacheKey(deps: CpuProbeDeps): string {
  return `${deps.cpuModel ?? ''}|${deps.osRelease}`;
}

/** Compress an error reason into a short single-line string for the report's note (included in diagnostic bundles). */
function failureText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

async function attempt<T>(run: () => Promise<T> | T): Promise<T | null> {
  try {
    return await run();
  } catch {
    return null;
  }
}

async function detectLinux(deps: CpuProbeDeps): Promise<CpuFeatureReport> {
  const text = await attempt(() => deps.readFile('/proc/cpuinfo'));
  const flags = text ? parseProcCpuinfo(text).flags : [];
  const features = featuresFromProcFlags(flags);
  return {
    applicable: true,
    translated: false,
    source: 'proc-cpuinfo',
    cpuModel: deps.cpuModel,
    features,
    ...(flags.length === 0
      ? { note: '/proc/cpuinfo has no readable flags line' }
      : {}),
  };
}

async function detectMac(deps: CpuProbeDeps): Promise<CpuFeatureReport> {
  const features = unknownFeatures();
  await Promise.all(
    REQUIRED_X64_FEATURES.map(async (name) => {
      features[name] = parseSysctlBool(
        await attempt(() => deps.sysctl(MAC_OIDS[name])),
      );
    }),
  );
  const anyKnown = REQUIRED_X64_FEATURES.some(
    (name) => features[name] !== null,
  );
  return {
    applicable: true,
    translated: false,
    source: 'sysctl',
    cpuModel: deps.cpuModel,
    features,
    ...(anyKnown ? {} : { note: 'sysctl hw.optional.* is not readable' }),
  };
}

async function detectWindows(deps: CpuProbeDeps): Promise<CpuFeatureReport> {
  const base = {
    applicable: true,
    translated: false,
    cpuModel: deps.cpuModel,
  };
  const build = windowsBuildOf(deps.osRelease);
  if (build === null || build < WINDOWS_MIN_BUILD_FOR_AVX_PROBE) {
    return {
      ...base,
      source: 'unavailable',
      features: unknownFeatures(),
      note: `Windows build ${build ?? 'unknown'} is older than ${WINDOWS_MIN_BUILD_FOR_AVX_PROBE}; IsProcessorFeaturePresent cannot report AVX / AVX2 reliably`,
    };
  }

  const key = cacheKey(deps);
  const cached = deps.cache ? await attempt(() => deps.cache!.read()) : null;
  if (cached && cached.key === key) {
    return {
      ...base,
      source: 'win32-ipf',
      features: cached.features,
      fromCache: true,
    };
  }

  const { file, args } = buildWindowsProbeCommand(deps.systemRoot);
  const startedAt = deps.now();
  let output: string | null = null;
  let failure: string | null = null;
  try {
    output = await deps.run(file, args, WINDOWS_PROBE_TIMEOUT_MS);
  } catch (error) {
    failure = failureText(error);
  }
  const detectMs = deps.now() - startedAt;
  const parsed = parseWindowsProbeOutput(output);
  const features: CpuFeatures = {
    ...unknownFeatures(),
    avx: parsed[WINDOWS_FEATURE_IDS.avx] ?? null,
    avx2: parsed[WINDOWS_FEATURE_IDS.avx2] ?? null,
  };
  const known = features.avx !== null || features.avx2 !== null;

  if (known && deps.cache) {
    const entry: CpuFeatureCacheEntry = {
      key,
      features,
      detectedAt: deps.now(),
    };
    await attempt(() => deps.cache!.write(entry));
  }
  return {
    ...base,
    source: known ? 'win32-ipf' : 'unavailable',
    features,
    detectMs,
    note: known
      ? 'FMA, F16C and BMI2 have no IsProcessorFeaturePresent constant'
      : output === null
        ? `powershell probe failed${failure ? `: ${failure}` : ' or timed out'}`
        : 'powershell probe output could not be parsed',
  };
}

export async function detectCpuFeatures(
  deps: CpuProbeDeps,
): Promise<CpuFeatureReport> {
  if (deps.arch !== 'x64') {
    return {
      applicable: false,
      translated: false,
      source: 'not-applicable',
      cpuModel: deps.cpuModel,
      features: unknownFeatures(),
    };
  }
  if (deps.translated) {
    return {
      applicable: true,
      translated: true,
      source: 'translated',
      cpuModel: deps.cpuModel,
      features: unknownFeatures(),
      note: 'x64 process under ARM translation; the reported CPU features are not reliable',
    };
  }
  if (deps.platform === 'linux') return detectLinux(deps);
  if (deps.platform === 'darwin') return detectMac(deps);
  if (deps.platform === 'win32') return detectWindows(deps);
  return {
    applicable: true,
    translated: false,
    source: 'unavailable',
    cpuModel: deps.cpuModel,
    features: unknownFeatures(),
    note: `no probe for platform ${deps.platform}`,
  };
}

/** Advisory result for the UI: only definitely missing features appear in missing; no missing judgment is made under translation or on arm64. */
export function toAdvisory(
  report: CpuFeatureReport,
  platform: string,
): CpuAdvisory {
  const judged = report.applicable && !report.translated;
  const missing: RequiredCpuFeature[] = [];
  const unknown: RequiredCpuFeature[] = [];
  if (report.applicable) {
    for (const name of REQUIRED_X64_FEATURES) {
      const value = judged ? report.features[name] : null;
      if (value === false) missing.push(name);
      else if (value === null) unknown.push(name);
    }
  }
  return {
    applicable: report.applicable,
    translated: report.translated,
    platform,
    missing,
    unknown,
    source: report.source,
    cpuModel: report.cpuModel,
  };
}
