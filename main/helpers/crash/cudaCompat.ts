/**
 * Compatibility check between CUDA acceleration packages and GPU compute capability. Pure functions, no electron dependency.
 *
 * Why this exists: CUDA packages are compiled against a fixed list of GPU architectures; if a GPU's compute
 * capability is not in the list, loading may succeed, but running a kernel aborts the process with
 * "no kernel image is available". We filter out such candidates before loading so the fallback chain (Vulkan / CPU) takes over.
 *
 * Same principle as CPU instruction-set preflight: only exclude when "certain"--
 * require all relevant GPUs to have known compute capabilities and all to be below the package minimum;
 * keep the candidate if any GPU is unknown or meets the threshold.
 */
import type { GpuInfo } from '../../../types/addon';
import { sanitizeSelectedCudaDevice } from '../../../types/gpuDevice';

/**
 * Minimum compute capability supported by each CUDA acceleration package.
 *
 * Only includes packages whose build config was verified: in buxuku/whisper.cpp branch builder's
 * .github/workflows/builder.yml (read 2026-10-09), 13.0.2 sets CMAKE_CUDA_ARCHITECTURES to
 * 75;80;86;89;90;90-virtual; CUDA 13 dropped pre-Turing architectures, so the minimum is 7.5.
 *
 * 12.4.0 uses all-major (50 through 90 in CUDA 12.4), minimum 5.0; drivers for GPUs below 5.0 only
 * went up to the CUDA 11 era and wouldn't be recommended 12.x packages anyway, so it is omitted.
 * 11.8.0 and 12.2.0 are legacy packages no longer in the current build pipeline and are not filtered without verification.
 */
export const CUDA_PACKAGE_MIN_COMPUTE_CAPABILITY: Readonly<
  Record<string, number>
> = {
  '13.0.2': 7.5,
};

/**
 * Parse `nvidia-smi --query-gpu=uuid,compute_cap --format=csv,noheader,nounits`.
 * Older drivers do not recognize the compute_cap field (the whole query fails and callers treat all as unknown);
 * individual GPUs may report values like [N/A], which are likewise skipped.
 */
export function parseNvidiaSmiComputeCaps(output: string): Map<string, number> {
  const caps = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    const [uuidRaw, capRaw] = line.split(',').map((field) => field.trim());
    if (!uuidRaw || !capRaw || !/^\d+\.\d+$/.test(capRaw)) continue;
    caps.set(uuidRaw.toLowerCase(), Number(capRaw));
  }
  return caps;
}

/** Attach compute capabilities to matching GPUs (by UUID); unqueried GPUs remain unknown. */
export function attachComputeCapabilities(
  gpus: GpuInfo[],
  caps: Map<string, number>,
): GpuInfo[] {
  return gpus.map((gpu) => {
    const cap = gpu.uuid ? caps.get(gpu.uuid.toLowerCase()) : undefined;
    return cap === undefined ? gpu : { ...gpu, computeCapability: cap };
  });
}

export interface CudaIncompatibility {
  minComputeCapability: number;
  /** Human-readable explanation, written to both logs and load-failure records */
  reason: string;
}

/**
 * Whether this CUDA package can run on the given GPUs. Returns null if there is "no definite incompatibility" (including unknown).
 *
 * If the user selected a specific GPU in settings, only check that one (it becomes CUDA device 0);
 * otherwise check all NVIDIA GPUs--as long as one meets the threshold, we cannot conclude it will fail.
 */
export function findCudaIncompatibility(
  variant: string | null,
  gpus: readonly GpuInfo[],
  selectedDevice?: unknown,
): CudaIncompatibility | null {
  if (!variant) return null;
  const min = CUDA_PACKAGE_MIN_COMPUTE_CAPABILITY[variant];
  if (min === undefined) return null;

  const nvidia = gpus.filter((gpu) => gpu.vendor === 'nvidia');
  const selected = sanitizeSelectedCudaDevice(selectedDevice).toLowerCase();
  const relevant = selected
    ? nvidia.filter((gpu) => gpu.uuid?.toLowerCase() === selected)
    : nvidia;
  if (relevant.length === 0) return null;
  if (relevant.some((gpu) => typeof gpu.computeCapability !== 'number')) {
    return null;
  }
  if (relevant.some((gpu) => (gpu.computeCapability as number) >= min)) {
    return null;
  }

  const cards = relevant
    .map((gpu) => `${gpu.name} (${gpu.computeCapability})`)
    .join(', ');
  return {
    minComputeCapability: min,
    reason: `CUDA ${variant} addon needs compute capability >= ${min}; GPU: ${cards}`,
  };
}

export interface CudaCandidateLike {
  backend: string;
  variant: string | null;
}

/** Exclude CUDA packages with "insufficient GPU compute capability"; keep others (Vulkan, CPU, custom) as-is. */
export function partitionByCudaCompat<T extends CudaCandidateLike>(
  candidates: readonly T[],
  gpus: readonly GpuInfo[],
  selectedDevice?: unknown,
): {
  kept: T[];
  incompatible: Array<{ candidate: T; incompatibility: CudaIncompatibility }>;
} {
  const kept: T[] = [];
  const incompatible: Array<{
    candidate: T;
    incompatibility: CudaIncompatibility;
  }> = [];
  for (const candidate of candidates) {
    const incompatibility =
      candidate.backend === 'cuda'
        ? findCudaIncompatibility(candidate.variant, gpus, selectedDevice)
        : null;
    if (incompatibility) incompatible.push({ candidate, incompatibility });
    else kept.push(candidate);
  }
  return { kept, incompatible };
}
