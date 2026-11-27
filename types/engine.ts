export type TranscriptionEngine =
  | 'builtin'
  | 'fasterWhisper'
  | 'funasr'
  | 'qwen'
  | 'fireRedAsr'
  | 'parakeet'
  | 'localCli'
  /** Cloud dictation (online ASR): single adapter dispatched to a specific service by `asrProviderId` instance. */
  | 'cloud';

export type EngineStatusState =
  | 'ready'
  | 'not_installed'
  | 'downloading'
  | 'error'
  | 'checking';

export interface EngineStatus {
  state: EngineStatusState;
  version?: string;
  message?: string;
  /** Installed runtime variant: `cpu` = default package, `cuda` = Full GPU package (Windows/Linux only). */
  variant?: PyEngineVariant;
  /**
   * Parked alternate variant (retained when switching variants), enabling instant download-free switching;
   * at most one (always the opposite of the installed variant), omitted when no parked copy exists.
   */
  parkedVariant?: PyEngineVariant;
}

/**
 * Runtime variant:
 * - cpu: default package (original artifact name without suffix), available on all platforms;
 * - cuda: Full GPU (CUDA 12) package (artifact name has `-cuda` suffix, bundles cuBLAS/cuDNN), Windows-x64 / Linux-x64 only.
 */
export type PyEngineVariant = 'cpu' | 'cuda';

export interface PyEngineManifest {
  version: string; // Legacy compatibility (may be 'latest')
  platform: string;
  sha256: string;
  installedAt: string;
  engineVersion?: string;
  protocolVersion?: number;
  builtAt?: string;
  gitSha?: string;
  engineId?: string; // 'faster-whisper' (runtime directories are separated by engine)
  pythonAbi?: string; // 'cp312', matching the embedded PBS interpreter ABI
  /** Installed variant; falls back to 'cpu' when missing in older installations (the original artifact is CPU-only). */
  variant?: PyEngineVariant;
}

export interface RemoteEngineArtifact {
  sizeBytes: number;
  sha256: string;
}

/**
 * Single self-contained runtime info (embedded PBS interpreter + site-packages + main.py), per (os, arch) platform.
 * Replaces the legacy two-part artifacts (downloadable base package + relocatable engine package).
 */
export interface RemoteRuntimeInfo {
  /** Naming template (e.g., smartsub-faster-whisper-runtime-<suffix>.tar.gz), for display/troubleshooting only. */
  artifactPattern?: string;
  /** Maps platform suffix (macos-arm64 / windows-x64 ...) to artifact size and hash. */
  artifacts: Record<string, RemoteEngineArtifact>;
}

export interface RemoteEngineManifest {
  engineVersion: string;
  protocolVersion: number;
  builtAt: string;
  gitSha?: string;
  engines: string[];
  pythonVersion?: string;
  pythonAbi?: string;
  engineId?: string;
  /** Single self-contained runtime artifact (per platform). Older releases may omit this; consumers should tolerate undefined. */
  runtime?: RemoteRuntimeInfo;
}

/** Independently downloadable Python engine runtime ID. `faster-whisper` is the only Python engine (other local ASR engines use built-in sherpa-onnx). */
export type PyEngineId = 'faster-whisper';

export interface PyEngineUpdateInfo {
  installed: boolean;
  hasUpdate: boolean;
  localManifest: PyEngineManifest | null;
  remoteManifest: RemoteEngineManifest | null;
  remoteHash: string | null;
  protocolSupported: boolean;
  /** Variant targeted by this update check (defaults to the installed variant, or 'cpu' if not installed). */
  variant?: PyEngineVariant;
}

export type PyEngineDownloadSource = 'github' | 'ghproxy' | 'gitcode';

export interface PyEngineDownloadProgress {
  status:
    | 'idle'
    | 'downloading'
    | 'extracting'
    | 'verifying'
    | 'completed'
    | 'error';
  progress: number;
  downloaded: number;
  total: number;
  speed: number;
  eta: number;
  error?: string;
  /** Identifies which engine runtime is downloading during multi-engine downloads (used by the renderer to route progress). */
  engineId?: PyEngineId;
}
