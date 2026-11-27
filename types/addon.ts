/**
 * CUDA acceleration package type definitions
 */

/**
 * Available CUDA acceleration package versions
 */
export const AVAILABLE_CUDA_VERSIONS = [
  '11.8.0',
  '12.2.0',
  '12.4.0',
  '13.0.2',
] as const;

export type CudaVersion = (typeof AVAILABLE_CUDA_VERSIONS)[number];

/**
 * All acceleration package variants: CUDA versions + Vulkan
 */
export const ALL_ADDON_VARIANTS = [
  ...AVAILABLE_CUDA_VERSIONS,
  'vulkan',
] as const;

export type AddonVariant = (typeof ALL_ADDON_VARIANTS)[number];

/**
 * GPU acceleration mode (replaces the useCuda boolean toggle; effective on win/linux only)
 */
export type GpuMode = 'auto' | 'gpu-only' | 'cpu-only';

/**
 * macOS (Apple Silicon) transcription acceleration mode:
 * auto = prefer CoreML (ANE, requires model encoder to exist), falling back to Metal when unavailable; metal = always use Metal GPU.
 * Not available on Intel Macs (CPU only).
 */
export type MacAccelMode = 'auto' | 'metal';

/**
 * GPU vendor
 */
export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'apple' | 'unknown';

export interface GpuInfo {
  name: string;
  vendor: GpuVendor;
  /** OS-reported driver version; Windows includes AMD, Intel and virtual adapters. */
  driverVersion?: string;
  /** CUDA device index reported by nvidia-smi (NVIDIA only). */
  index?: number;
  /** Stable NVIDIA GPU UUID used by CUDA_VISIBLE_DEVICES. */
  uuid?: string;
  /** CUDA compute capability such as 6.1 or 8.9; absent when the driver cannot report it. */
  computeCapability?: number;
}

/**
 * Actually loaded whisper backend
 */
export type WhisperBackend =
  | 'cuda'
  | 'vulkan'
  | 'cpu'
  | 'metal'
  | 'coreml'
  | 'custom';

export type AddonSource = 'custom' | 'userData' | 'builtin';

/**
 * Record of a single failed candidate load attempt
 */
export interface AddonLoadAttempt {
  backend: WhisperBackend;
  path: string;
  error: string;
  timestamp: string;
}

/**
 * Result of a successful load (excludes function body; persistable and IPC-serializable)
 */
export interface AddonLoadResultInfo {
  backend: WhisperBackend;
  variant: AddonVariant | null;
  source: AddonSource;
  path: string;
  /** Whether a non-preferred candidate was used (fallback occurred) */
  fallback: boolean;
  failedAttempts: AddonLoadAttempt[];
  loadedAt: string;
}

/**
 * Load history entry (10-entry ring buffer; data source for diagnostics panel)
 */
export interface AddonLoadHistoryEntry {
  backend: WhisperBackend;
  path: string;
  success: boolean;
  error?: string;
  timestamp: string;
}

/**
 * Fallback event (pushed from main process to renderer)
 */
export interface AddonFallbackEvent {
  expected: WhisperBackend;
  actual: WhisperBackend;
  reason: string;
}

/**
 * CUDA Toolkit detection result
 */
export interface CudaToolkitInfo {
  /** Whether CUDA Toolkit is installed */
  installed: boolean;
  /** CUDA Toolkit version (e.g., "12.4.0") */
  version: string | null;
}

/**
 * GPU CUDA support detection result
 */
export interface GpuCudaSupport {
  /** Whether the GPU supports CUDA */
  supported: boolean;
  /** GPU driver version */
  driverVersion: string | null;
  /** Maximum CUDA version supported by the GPU */
  maxCudaVersion: string | null;
  /** GPU name */
  gpuName?: string;
}

/**
 * Acceleration package recommendation info
 */
export interface AddonRecommendation {
  /** Whether CUDA acceleration can be used */
  canUseCuda: boolean;
  /** Recommended acceleration package version */
  recommendedVersion: CudaVersion | null;
  /** Whether the full package including DLLs needs to be downloaded */
  needsDlls: boolean;
  /** Recommended download package type */
  downloadType: 'node.gz' | 'tar.gz' | null;
  /** Recommendation reason description (for logs/diagnostics; use reasonKey in UI) */
  reason?: string;
  /** i18n key for the recommendation reason */
  reasonKey?:
    | 'cudaNotSupported'
    | 'cudaVersionTooOld'
    | 'maxCudaUnknown'
    | 'toolkitInstalled'
    | 'toolkitIncompatible'
    | 'toolkitMissing';
}

/**
 * Full CUDA environment detection result
 */
export interface CudaEnvironment {
  /** CUDA Toolkit info */
  cudaToolkit: CudaToolkitInfo;
  /** GPU CUDA support info */
  gpuSupport: GpuCudaSupport;
  /** Acceleration package recommendation */
  recommendation: AddonRecommendation;
}

/**
 * Full GPU environment detection result (cross-vendor)
 */
export interface GpuEnvironment {
  /** Effective platform (including dev simulation) */
  platform: string;
  /** Whether Apple Silicon (darwin+arm64; used by renderer to distinguish macOS acceleration capabilities) */
  appleSilicon: boolean;
  /** Enumerated GPUs; NVIDIA entries include nvidia-smi index and UUID when available */
  gpus: GpuInfo[];
  /** Whether the Vulkan runtime is present (meaningful on win/linux only) */
  vulkanRuntime: boolean;
  /** Whether the built-in vulkan addon is bundled with the app */
  builtinVulkanAvailable: boolean;
  /** Full NVIDIA detection result (null when no NVIDIA GPU is detected) */
  nvidia: CudaEnvironment | null;
}

/**
 * Verified installation identity; URLs exclude credentials and query strings.
 */
export interface AddonInstallProvenance {
  formatVersion: 1;
  source: DownloadSource;
  packageType: 'node.gz' | 'tar.gz';
  packageUrl: string;
  manifestUrl: string;
  /** Identity from the same mirror's manifest, captured before downloading. */
  releaseVersion: string;
  updateNotes: string;
  expectedSha256: string;
  packageSha256: string;
  /** Hash of the extracted addon.node; distinct from the compressed package. */
  addonSha256: string;
  verifiedAt: string;
}

export interface AddonDownloadResult {
  directory: string;
  provenance: AddonInstallProvenance;
}

export interface InstalledAddon {
  /** Installation timestamp */
  installedAt: string;
  /** Remote version at download time (used for update checks) */
  remoteVersion: string;
  /** Whether DLLs/SO files are included */
  hasDlls: boolean;
  /** File size (bytes) */
  size: number;
  /** SHA-256 of the downloaded archive (not the extracted addon.node) */
  checksum?: string;
  /** Older installations have no verified provenance. */
  provenance?: AddonInstallProvenance;
}

/**
 * Acceleration package configuration
 */
export interface AddonConfig {
  /** Currently selected version */
  selectedVersion: AddonVariant | null;
  /** Installed acceleration packages */
  installed: Record<string, InstalledAddon>;
  /** Custom addon.node file path */
  customAddonPath?: string | null;
}

/**
 * Remote acceleration package version info
 */
export interface RemoteAddonVersion {
  /** Version date (used for update checks) */
  version: string;
  /** Update notes */
  updateNotes: string;
  /** Checksum info */
  checksum?: {
    'windows-tar'?: string;
    'windows-node'?: string;
    'linux-tar'?: string;
    'linux-node'?: string;
  };
  /** Package sizes per platform (bytes), from addon-versions.json */
  sizes?: {
    'windows-tar'?: number;
    'windows-node'?: number;
    'linux-tar'?: number;
    'linux-node'?: number;
  };
}

/**
 * Remote version manifest structure
 */
export type RemoteAddonVersions = Partial<
  Record<AddonVariant, RemoteAddonVersion>
>;

/**
 * Download status
 */
export type DownloadStatus =
  | 'idle'
  | 'downloading'
  | 'paused'
  | 'extracting'
  | 'verifying'
  | 'completed'
  | 'error';

/**
 * Download progress info
 */
export interface DownloadProgress {
  /** Download status */
  status: DownloadStatus;
  /** Download progress percentage (0-100) */
  progress: number;
  /** Bytes downloaded */
  downloaded: number;
  /** Total bytes */
  total: number;
  /** Download speed (bytes/sec) */
  speed: number;
  /** Estimated time remaining (seconds) */
  eta: number;
  /** Error message */
  error?: string;
}

/**
 * Download source type
 */
export type DownloadSource = 'github' | 'ghproxy' | 'gitcode';

/**
 * Download configuration
 */
export interface DownloadConfig {
  /** Download source */
  source: DownloadSource;
  /** Acceleration package variant */
  variant: AddonVariant;
  /** Download type */
  type: 'node.gz' | 'tar.gz';
}

/**
 * Update check result
 */
export interface AddonUpdateInfo {
  /** Acceleration package variant */
  variant: AddonVariant;
  /** Whether an update is available */
  hasUpdate: boolean;
  /** Current local version */
  localVersion: string;
  /** Latest remote version */
  remoteVersion: string;
  /** Update notes */
  updateNotes?: string;
}

/**
 * Persisted download state (for resumable downloads)
 */
export interface DownloadState {
  /** Download URL */
  url: string;
  /** Bind resumed bytes to the manifest's artifact, even when latest changes. */
  expectedChecksum?: string;
  /** Destination path */
  destPath: string;
  /** Temporary file path */
  tempPath: string;
  /** Bytes downloaded */
  downloaded: number;
  /** Total bytes */
  total: number;
  /** Acceleration package variant */
  variant: AddonVariant;
  /** Download type */
  downloadType: 'node.gz' | 'tar.gz';
  /** Start time */
  startedAt: string;
  /** Last updated time */
  lastUpdatedAt: string;
}

/**
 * Development mode simulation configuration
 */
export interface DevSimulationConfig {
  /** Whether simulation is enabled */
  enabled: boolean;
  /** Simulated platform */
  platform: 'win32' | 'linux';
  /** Whether CUDA Toolkit is installed */
  hasToolkit: boolean;
  /** CUDA Toolkit version */
  toolkitVersion: string | null;
  /** Maximum CUDA version supported by the GPU */
  gpuCudaVersion: string;
  /** GPU name */
  gpuName: string;
}
