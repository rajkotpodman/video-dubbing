/**
 * Types for passing CPU instruction set probe results between the main and renderer processes.
 *
 * The built-in whisper precompiled x64 acceleration bundle is compiled for AVX / AVX2 / F16C / FMA / BMI2;
 * if the CPU lacks any of them, loading or transcribing will crash with an "illegal instruction" error.
 * Probing is advisory only and never blocks: unreadable values are reported as unknown, which does not mean "unsupported".
 */

export const REQUIRED_X64_FEATURES = [
  'avx',
  'avx2',
  'fma',
  'f16c',
  'bmi2',
] as const;

export type RequiredCpuFeature = (typeof REQUIRED_X64_FEATURES)[number];

/** true = present; false = explicitly absent; null = unable to detect (does not mean absent) */
export type CpuFeatureValue = boolean | null;

export type CpuFeatureSource =
  /** Linux: /proc/cpuinfo flags */
  | 'proc-cpuinfo'
  /** macOS Intel: sysctl hw.optional.* */
  | 'sysctl'
  /** Windows: IsProcessorFeaturePresent (PowerShell) */
  | 'win32-ipf'
  /** x64 process running under ARM translation: probe values are unreliable, skip judgment */
  | 'translated'
  /** arm64, etc.: no x86 instruction set requirement */
  | 'not-applicable'
  /** Unsupported platform or probe failed */
  | 'unavailable';

export interface CpuFeatureReport {
  /** Whether the x86 instruction set requirement applies (not applicable on arm64) */
  applicable: boolean;
  /** Whether the x64 process is running under ARM translation (Rosetta, or x64 emulation on Windows) */
  translated: boolean;
  source: CpuFeatureSource;
  cpuModel: string | null;
  features: Record<RequiredCpuFeature, CpuFeatureValue>;
  /** Probe duration (ms), populated only for external command probes */
  detectMs?: number;
  /** Result served from cache (not re-probed) */
  fromCache?: boolean;
  /** Why certain items are unknown, for troubleshooting */
  note?: string;
}

/** Summary for the UI: only "explicitly absent" counts as missing. */
export interface CpuAdvisory {
  applicable: boolean;
  translated: boolean;
  platform: string;
  /** Instruction sets explicitly absent; empty = no confirmed missing features (all may be present, or probing failed) */
  missing: RequiredCpuFeature[];
  /** Instruction sets that could not be detected */
  unknown: RequiredCpuFeature[];
  source: CpuFeatureSource;
  cpuModel: string | null;
}
