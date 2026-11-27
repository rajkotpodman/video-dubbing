import type { CpuAdvisory } from '../../types/cpuAdvisory';

/** Release page for the legacy CPU (non-AVX2) compatibility pack: which file to download and how to import it are documented here */
export const LEGACY_CPU_PACK_URL =
  'https://github.com/buxuku/whisper.cpp/releases/tag/legacy-cpu';

/**
 * Whether this computer should be directed to the compatibility pack.
 *
 * The compatibility pack is only available for Windows / Linux x64, with an SSE4.2 + AVX instruction baseline (without AVX2 / FMA / F16C / BMI):
 * - There must be explicitly missing instruction sets; do not prompt when detection is unknown;
 * - When AVX itself is missing, the compatibility pack cannot run either and is not recommended;
 * - No corresponding pack exists for macOS, ARM, or translated environments.
 */
export function canUseLegacyCpuPack(advisory: CpuAdvisory): boolean {
  if (!advisory.applicable || advisory.translated) return false;
  if (advisory.platform !== 'win32' && advisory.platform !== 'linux') {
    return false;
  }
  return advisory.missing.length > 0 && !advisory.missing.includes('avx');
}
