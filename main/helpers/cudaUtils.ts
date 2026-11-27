import { execSync, exec, execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as si from 'systeminformation';
import { logMessage } from './storeManager';
import { getExtraResourcesPath, isAppleSilicon } from './utils';
import { enumerateGenericGpus } from './gpuEnumeration';
import { runCommandOrThrow } from './runCommand';
import { createSingleFlightCache } from './singleFlightCache';

/**
 * Execute external commands asynchronously (without blocking the main process event loop).
 * Cold-starting GPU/CUDA probes (nvcc / nvidia-smi) can take several seconds and must run
 * asynchronously; otherwise synchronous execSync blocks the main process and stalls all
 * concurrent IPC (engine/model status, etc.), freezing the UI.
 */
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import type {
  CudaEnvironment,
  CudaToolkitInfo,
  GpuCudaSupport,
  AddonRecommendation,
  CudaVersion,
  DevSimulationConfig,
  GpuEnvironment,
  GpuInfo,
  GpuVendor,
} from '../../types/addon';
import { AVAILABLE_CUDA_VERSIONS } from '../../types/addon';
import { isCudaToolkitCompatible } from '../../types/cudaToolkitCompatibility';
import { parseNvidiaSmiGpuList } from '../../types/gpuDevice';
import {
  attachComputeCapabilities,
  parseNvidiaSmiComputeCaps,
} from './crash/cudaCompat';

/**
 * Development-mode simulation configuration.
 * Controlled via environment variables and active only in development mode.
 */
export function getDevSimulationConfig(): DevSimulationConfig | null {
  // Enable simulation only in development mode
  if (process.env.NODE_ENV === 'production') {
    return null;
  }

  if (process.env.DEV_SIMULATE_CUDA !== 'true') {
    return null;
  }

  return {
    enabled: true,
    platform:
      (process.env.DEV_SIMULATE_PLATFORM as 'win32' | 'linux') || 'win32',
    hasToolkit: process.env.DEV_SIMULATE_HAS_TOOLKIT === 'true',
    toolkitVersion: process.env.DEV_SIMULATE_CUDA_TOOLKIT || null,
    gpuCudaVersion: process.env.DEV_SIMULATE_GPU_CUDA_VERSION || '12.6',
    gpuName:
      process.env.DEV_SIMULATE_GPU_NAME ||
      'NVIDIA GeForce RTX 3080 (Simulated)',
  };
}

/**
 * Detect CUDA Toolkit installation status
 * by checking the nvcc command.
 */
export async function getCudaToolkitInfo(): Promise<CudaToolkitInfo> {
  // Check dev simulation mode
  const simConfig = getDevSimulationConfig();
  if (simConfig?.enabled) {
    logMessage('[Dev Simulation] Using simulated CUDA Toolkit info', 'info');
    return {
      installed: simConfig.hasToolkit,
      version: simConfig.toolkitVersion,
    };
  }

  // Only Windows and Linux platforms are supported
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return { installed: false, version: null };
  }

  try {
    const { stdout: nvccOutput } = await execAsync('nvcc --version', {
      encoding: 'utf8',
      timeout: 5000,
    });

    // Parse nvcc output to extract the version number
    // Example output: "Cuda compilation tools, release 12.4, V12.4.99"
    const versionMatch = nvccOutput.match(/release (\d+\.\d+)/i);
    if (versionMatch) {
      const majorMinor = versionMatch[1];
      // Supplement with the full version number
      const fullVersionMatch = nvccOutput.match(/V(\d+\.\d+\.\d+)/);
      const version = fullVersionMatch
        ? fullVersionMatch[1]
        : `${majorMinor}.0`;

      logMessage(`CUDA Toolkit detected: ${version}`, 'info');
      return { installed: true, version };
    }

    return { installed: true, version: null };
  } catch {
    logMessage('CUDA Toolkit not detected (nvcc not found)', 'info');
    return { installed: false, version: null };
  }
}

/**
 * Detect GPU CUDA support
 * using the nvidia-smi command.
 */
export async function getGpuCudaSupport(): Promise<GpuCudaSupport> {
  // Check dev simulation mode
  const simConfig = getDevSimulationConfig();
  if (simConfig?.enabled) {
    logMessage('[Dev Simulation] Using simulated GPU CUDA support', 'info');
    return {
      supported: true,
      driverVersion: '535.104.05',
      maxCudaVersion: simConfig.gpuCudaVersion,
      gpuName: simConfig.gpuName,
    };
  }

  // Only Windows and Linux platforms are supported
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return { supported: false, driverVersion: null, maxCudaVersion: null };
  }

  // Prefer machine-readable query for GPU name and driver version:
  // most reliable across driver versions and locales, avoiding false matches on process rows when parsing tables
  let gpuName: string | undefined;
  let driverVersion: string | null = null;
  try {
    const queryOutput = (
      await execAsync(
        'nvidia-smi --query-gpu=name,driver_version --format=csv,noheader,nounits',
        { encoding: 'utf8', timeout: 10000 },
      )
    ).stdout.trim();
    const firstLine = queryOutput.split('\n').find((line) => line.trim());
    if (firstLine) {
      const [queriedName, queriedDriver] = firstLine
        .split(',')
        .map((field) => field.trim());
      gpuName = queriedName || undefined;
      driverVersion = queriedDriver || null;
    }
  } catch {
    // Fall back to parsing nvidia-smi text output below if the query interface is unavailable
  }

  // Parse the maximum CUDA version supported by the GPU (--query-gpu lacks this field; must read from nvidia-smi header)
  let maxCudaVersion: string | null = null;
  try {
    const { stdout: nsmiResult } = await execAsync('nvidia-smi', {
      encoding: 'utf8',
      timeout: 10000,
    });

    // Driver series 600+ renamed "CUDA Version" to "CUDA UMD Version"; support both
    const cudaVersionMatch = nsmiResult.match(
      /CUDA(?:\s+UMD)?\s+Version\s*:\s*(\d+(?:\.\d+)?)/i,
    );
    maxCudaVersion = cudaVersionMatch ? cudaVersionMatch[1] : null;

    // Fallback to parsing driver version from the table if the query interface fails:
    // supports both newer "KMD Version" and older "Driver Version", allowing 2-3 version segments (e.g., 610.47)
    if (!driverVersion) {
      const driverVersionMatch = nsmiResult.match(
        /(?:KMD|Driver)\s+Version\s*:\s*(\d+(?:\.\d+)+)/i,
      );
      driverVersion = driverVersionMatch ? driverVersionMatch[1] : null;
    }

    // Fallback to parsing GPU name from the table if the query interface fails: require NVIDIA prefix to avoid matching process rows
    if (!gpuName) {
      const gpuNameMatch = nsmiResult.match(
        /\|\s*\d+\s+(NVIDIA[^|]+?)\s+(?:On|Off|N\/A)/i,
      );
      gpuName = gpuNameMatch ? gpuNameMatch[1].trim() : undefined;
    }
  } catch {
    // If bare nvidia-smi is unavailable, keep maxCudaVersion as null
  }

  // Treat CUDA as supported whenever an NVIDIA GPU is detected (name or driver version found),
  // so output format changes that break CUDA version parsing do not falsely report "unsupported"
  const hasNvidiaGpu = !!gpuName || !!driverVersion;
  const supported = !!maxCudaVersion || hasNvidiaGpu;

  if (!supported) {
    logMessage(
      'GPU CUDA support not detected (no NVIDIA GPU found via nvidia-smi)',
      'info',
    );
    return { supported: false, driverVersion: null, maxCudaVersion: null };
  }

  logMessage(
    `GPU CUDA support detected: maxCuda=${maxCudaVersion}, driver=${driverVersion}, gpu=${gpuName}`,
    'info',
  );

  return {
    supported,
    driverVersion,
    maxCudaVersion,
    gpuName,
  };
}

/**
 * Compare version numbers.
 * @returns Negative if v1 < v2, 0 if equal, positive if v1 > v2
 */
function compareVersions(v1: string, v2: string): number {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);

  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 !== p2) {
      return p1 - p2;
    }
  }
  return 0;
}

/**
 * Extract the major.minor portion of a version string.
 * For example, "13.0.2" -> "13.0", "12.4.0" -> "12.4"
 */
function getMajorMinor(version: string): string {
  const parts = version.split('.');
  return `${parts[0] || '0'}.${parts[1] || '0'}`;
}

/**
 * Get the recommended addon version.
 * Finds the best available version for the user's CUDA version.
 *
 * The CUDA version reported by nvidia-smi (e.g. "13.0") indicates the highest CUDA runtime
 * family supported by the driver, meaning patch releases in the 13.0.x series are compatible.
 * Therefore, matching compares only major.minor and ignores patch.
 *
 * Additionally, newer GPU architectures (such as Blackwell) may not be supported by older
 * CUDA toolkits, so the highest compatible version is preferred.
 *
 * @param userCudaVersion User's CUDA version (e.g. "12.6" or "13.0")
 * @returns Recommended addon version, or null if none is suitable
 */
export function getRecommendedAddonVersion(
  userCudaVersion: string,
): CudaVersion | null {
  const userMajorMinor = getMajorMinor(userCudaVersion);

  // Iterate available versions from highest to lowest and pick the first whose major.minor does not exceed the user's
  // so patch versions in the same series (e.g. 13.0.2 for driver 13.0) match properly
  for (const version of [...AVAILABLE_CUDA_VERSIONS].reverse()) {
    const addonMajorMinor = getMajorMinor(version);
    if (compareVersions(addonMajorMinor, userMajorMinor) <= 0) {
      return version;
    }
  }

  return null;
}

/**
 * Get addon recommendation details.
 */
function getAddonRecommendation(
  toolkit: CudaToolkitInfo,
  gpuSupport: GpuCudaSupport,
): AddonRecommendation {
  // Acceleration is unavailable when no NVIDIA GPU is detected
  if (!gpuSupport.supported) {
    return {
      canUseCuda: false,
      recommendedVersion: null,
      needsDlls: false,
      downloadType: null,
      reason: 'GPU does not support CUDA or no NVIDIA GPU detected',
      reasonKey: 'cudaNotSupported',
    };
  }

  // Fallback: if an NVIDIA GPU is detected but max CUDA version could not be parsed (e.g. newer driver output format),
  // recommend the highest available addon version instead of marking unavailable; users can manually select a lower version if needed
  const effectiveCudaVersion =
    gpuSupport.maxCudaVersion ||
    AVAILABLE_CUDA_VERSIONS[AVAILABLE_CUDA_VERSIONS.length - 1];

  // Get recommended version
  const recommendedVersion = getRecommendedAddonVersion(effectiveCudaVersion);

  if (!recommendedVersion) {
    return {
      canUseCuda: false,
      recommendedVersion: null,
      needsDlls: false,
      downloadType: null,
      reason: `Maximum CUDA version supported by GPU (${gpuSupport.maxCudaVersion}) is below the minimum requirement (11.8.0)`,
      reasonKey: 'cudaVersionTooOld',
    };
  }

  // Driver capability determines the addon version; local Toolkit must match it to omit runtime libraries.
  const needsDlls = !isCudaToolkitCompatible(toolkit, recommendedVersion);
  const downloadType = needsDlls ? 'tar.gz' : 'node.gz';

  let reason: string;
  let reasonKey: AddonRecommendation['reasonKey'];
  if (!gpuSupport.maxCudaVersion) {
    reason = `Could not identify maximum CUDA version supported by GPU; recommending latest addon version. Please manually select a lower version if issues occur`;
    reasonKey = 'maxCudaUnknown';
  } else if (toolkit.installed && needsDlls) {
    reason = `CUDA Toolkit ${toolkit.version || 'unknown version'} does not match addon ${recommendedVersion} or compatibility could not be confirmed; full addon package with runtime libraries recommended`;
    reasonKey = 'toolkitIncompatible';
  } else if (toolkit.installed) {
    reason = `CUDA Toolkit ${toolkit.version} detected; lightweight addon package recommended`;
    reasonKey = 'toolkitInstalled';
  } else {
    reason = `CUDA Toolkit not detected; full addon package with runtime libraries recommended`;
    reasonKey = 'toolkitMissing';
  }

  return {
    canUseCuda: true,
    recommendedVersion,
    needsDlls,
    downloadType,
    reason,
    reasonKey,
  };
}

/**
 * Get complete CUDA environment information.
 * This is the primary public interface.
 */
export async function getCudaEnvironment(): Promise<CudaEnvironment> {
  const cudaToolkit = await getCudaToolkitInfo();
  const gpuSupport = await getGpuCudaSupport();
  const recommendation = getAddonRecommendation(cudaToolkit, gpuSupport);

  logMessage(
    `CUDA Environment: toolkit=${JSON.stringify(cudaToolkit)}, gpu=${JSON.stringify(gpuSupport)}, recommendation=${JSON.stringify(recommendation)}`,
    'info',
  );

  return {
    cudaToolkit,
    gpuSupport,
    recommendation,
  };
}

/**
 * Check whether the system supports CUDA and return the supported version.
 * @deprecated Use getCudaEnvironment() for more detailed information
 */
export async function checkCudaSupport(): Promise<string | false> {
  const env = await getCudaEnvironment();

  if (!env.recommendation.canUseCuda) {
    return false;
  }

  return env.recommendation.recommendedVersion || false;
}

/**
 * Check whether the current platform can potentially support CUDA.
 */
export function isPlatformCudaCapable(): boolean {
  // Check dev simulation mode
  const simConfig = getDevSimulationConfig();
  if (simConfig?.enabled) {
    return simConfig.platform === 'win32' || simConfig.platform === 'linux';
  }

  return process.platform === 'win32' || process.platform === 'linux';
}

/**
 * Get the currently effective platform.
 * Returns the simulated platform when dev simulation is active.
 */
export function getEffectivePlatform(): NodeJS.Platform {
  const simConfig = getDevSimulationConfig();
  if (simConfig?.enabled) {
    return simConfig.platform;
  }
  return process.platform;
}

/**
 * Normalize GPU vendor name.
 */
function normalizeGpuVendor(vendor: string, model: string): GpuVendor {
  const s = `${vendor} ${model}`.toLowerCase();
  if (
    s.includes('nvidia') ||
    s.includes('geforce') ||
    s.includes('quadro') ||
    s.includes('tesla')
  ) {
    return 'nvidia';
  }
  if (
    s.includes('amd') ||
    s.includes('radeon') ||
    s.includes('advanced micro')
  ) {
    return 'amd';
  }
  if (s.includes('intel')) {
    return 'intel';
  }
  if (s.includes('apple')) {
    return 'apple';
  }
  return 'unknown';
}

const NVIDIA_GPU_QUERY_ARGS = [
  '--query-gpu=index,uuid,name',
  '--format=csv,noheader,nounits',
];

/**
 * Query each GPU's compute capability separately. Intentionally kept out of the
 * index,uuid,name query above: older drivers do not recognize compute_cap and would
 * fail the entire query, breaking GPU enumeration and device selection.
 * Returns an empty map on failure so callers treat compute capability as unknown
 * (and do not filter out any addon based on it).
 */
async function queryNvidiaComputeCaps(
  timeoutMs = 5000,
): Promise<Map<string, number>> {
  if (!isPlatformCudaCapable()) return new Map();
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=uuid,compute_cap', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: timeoutMs },
    );
    return parseNvidiaSmiComputeCaps(String(stdout));
  } catch {
    return new Map();
  }
}

export interface NvidiaGpuEnumerationResult {
  status: 'success' | 'failed';
  gpus: GpuInfo[];
}

function getSimulatedNvidiaGpus(): GpuInfo[] | null {
  const simConfig = getDevSimulationConfig();
  if (!simConfig?.enabled) return null;

  const requestedCount = Number(process.env.DEV_SIMULATE_GPU_COUNT || '1');
  const count = Math.max(
    1,
    Math.min(8, Number.isInteger(requestedCount) ? requestedCount : 1),
  );
  return Array.from({ length: count }, (_, index) => ({
    name:
      count === 1 ? simConfig.gpuName : `${simConfig.gpuName} #${index + 1}`,
    vendor: 'nvidia' as const,
    index,
    uuid: `GPU-SIMULATED-${index}`,
  }));
}

/**
 * Query only the stable NVIDIA UUID list. Unlike the full GPU environment
 * probe, this has a caller-controlled short timeout and reports command
 * failure separately from a successful result containing zero cards.
 */
export async function enumerateNvidiaGpus(
  timeoutMs = 3000,
): Promise<NvidiaGpuEnumerationResult> {
  const simulatedGpus = getSimulatedNvidiaGpus();
  if (simulatedGpus) return { status: 'success', gpus: simulatedGpus };
  if (!isPlatformCudaCapable()) return { status: 'success', gpus: [] };

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      NVIDIA_GPU_QUERY_ARGS,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
      },
    );
    return {
      status: 'success',
      gpus: parseNvidiaSmiGpuList(String(stdout)),
    };
  } catch {
    return { status: 'failed', gpus: [] };
  }
}

/**
 * Enumerate GPUs: uses a single PowerShell probe on Windows (cannot use systeminformation;
 * see gpuEnumeration.ts) and systeminformation.graphics() (10s timeout) on other platforms,
 * with dev simulation support. NVIDIA devices prefer nvidia-smi for CUDA indices and
 * reboot-stable UUIDs.
 */
async function detectGpus(): Promise<GpuInfo[]> {
  const simulatedGpus = getSimulatedNvidiaGpus();
  if (simulatedGpus) return simulatedGpus;

  if (
    process.env.NODE_ENV === 'development' &&
    process.env.DEV_SIMULATE_GPU_VENDOR
  ) {
    const vendor = process.env.DEV_SIMULATE_GPU_VENDOR as GpuVendor;
    return [{ name: `Simulated ${vendor.toUpperCase()} GPU`, vendor }];
  }

  const nvidiaGpusPromise = enumerateNvidiaGpus(10000).then(async (result) => {
    if (result.gpus.length === 0) return result.gpus;
    const caps = await queryNvidiaComputeCaps();
    const gpus = attachComputeCapabilities(result.gpus, caps);
    logMessage(
      caps.size > 0
        ? `NVIDIA compute capability: ${gpus
            .map((gpu) => `${gpu.name}=${gpu.computeCapability ?? 'unknown'}`)
            .join(', ')}`
        : 'NVIDIA compute capability unavailable (driver does not report compute_cap)',
      'info',
    );
    return gpus;
  });
  try {
    // Cannot use si.graphics() on Windows: it triggers an unhandled write EPIPE in the main process; see gpuEnumeration.ts
    const rawGpus = await enumerateGenericGpus({
      platform: process.platform,
      siGraphics: () => si.graphics(),
      run: runCommandOrThrow,
      systemRoot: process.env.SystemRoot || process.env.windir,
    });
    const genericGpus = rawGpus.map((gpu) => ({
      name: gpu.model || gpu.vendor || 'Unknown GPU',
      vendor: normalizeGpuVendor(gpu.vendor, gpu.model),
      ...(gpu.driverVersion ? { driverVersion: gpu.driverVersion } : {}),
    }));
    const nvidiaGpus = await nvidiaGpusPromise;
    if (nvidiaGpus.length === 0) return genericGpus;
    return [
      ...nvidiaGpus,
      ...genericGpus.filter((gpu) => gpu.vendor !== 'nvidia'),
    ];
  } catch (error) {
    logMessage(`GPU enumeration failed: ${error}`, 'warning');
    return nvidiaGpusPromise;
  }
}

/**
 * Detect whether the Vulkan runtime library exists (file-only check, millisecond-level, does not invoke vulkaninfo).
 */
export function detectVulkanRuntime(): boolean {
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.DEV_SIMULATE_VULKAN
  ) {
    return process.env.DEV_SIMULATE_VULKAN === 'true';
  }
  // Local file checks are meaningless during dev platform simulation; assume available by default (override with DEV_SIMULATE_VULKAN=false)
  if (getDevSimulationConfig()?.enabled) {
    return true;
  }

  const platform = getEffectivePlatform();
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    return fs.existsSync(path.join(systemRoot, 'System32', 'vulkan-1.dll'));
  }
  if (platform === 'linux') {
    const commonPaths = [
      '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
      '/usr/lib64/libvulkan.so.1',
      '/usr/lib/libvulkan.so.1',
    ];
    if (commonPaths.some((p) => fs.existsSync(p))) {
      return true;
    }
    try {
      const out = execSync('ldconfig -p', { encoding: 'utf8', timeout: 5000 });
      return out.includes('libvulkan.so.1');
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Built-in Vulkan addon path (pre-bundled in CI; usually absent on macOS / dev environments).
 */
export function getBuiltinVulkanAddonPath(): string {
  return path.join(getExtraResourcesPath(), 'addons', 'addon.vulkan.node');
}

async function probeGpuEnvironment(): Promise<GpuEnvironment> {
  const platform = getEffectivePlatform();
  const gpus = await detectGpus();
  const vulkanRuntime = isPlatformCudaCapable() ? detectVulkanRuntime() : false;
  const builtinVulkanAvailable =
    isPlatformCudaCapable() && fs.existsSync(getBuiltinVulkanAddonPath());

  // Detailed NVIDIA detection: run when an NVIDIA GPU is detected, enumeration fails (empty list, nvidia-smi fallback), or dev simulation is active
  const hasNvidia = gpus.some((g) => g.vendor === 'nvidia');
  const shouldProbeNvidia =
    isPlatformCudaCapable() &&
    (hasNvidia || gpus.length === 0 || !!getDevSimulationConfig()?.enabled);
  const nvidia = shouldProbeNvidia ? await getCudaEnvironment() : null;

  const environment: GpuEnvironment = {
    platform,
    appleSilicon: isAppleSilicon(),
    gpus,
    vulkanRuntime,
    builtinVulkanAvailable,
    nvidia,
  };
  logMessage(
    `GPU Environment: ${JSON.stringify({ ...environment, nvidia: nvidia ? 'detected' : null })}`,
    'info',
  );
  return environment;
}

/**
 * Session-level cache + single-flight: multiple callers request the GPU environment nearly
 * simultaneously at startup (main-process warmup, renderer IPCs, addonLoader at task start);
 * they share one probe instead of each spawning a full set of external processes.
 */
const gpuEnvironmentCache = createSingleFlightCache(probeGpuEnvironment);

/**
 * Get the full GPU environment (cross-vendor). Results are cached per session; pass forceRefresh to re-probe.
 */
export async function getGpuEnvironment(
  forceRefresh = false,
): Promise<GpuEnvironment> {
  return gpuEnvironmentCache.get(forceRefresh);
}

export function clearGpuEnvironmentCache(): void {
  gpuEnvironmentCache.clear();
}
