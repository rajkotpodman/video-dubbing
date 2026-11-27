/**
 * Pure parsing of CPU info (no electron dependency, and does not read the OS directly).
 *
 * - Linux: `model name` and `flags` from /proc/cpuinfo (`Features` on ARM)
 * - macOS Intel: sysctl machdep.cpu.features / leaf7_features / extfeatures are space-separated uppercase lists
 *
 * Diagnostic bundles include these flags verbatim to help triage "crash due to missing instruction set" issues (such as #493).
 */

export interface ProcCpuInfo {
  model: string | null;
  /** All lowercase, preserved verbatim */
  flags: string[];
}

/** Parse /proc/cpuinfo: take model and flags from the first processor block (flags are consistent across cores in practice). */
export function parseProcCpuinfo(text: string): ProcCpuInfo {
  let model: string | null = null;
  let flags: string[] | null = null;
  for (const line of text.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (model === null && key === 'model name' && value) model = value;
    if (flags === null && (key === 'flags' || key === 'features') && value) {
      flags = value.split(/\s+/).filter(Boolean);
    }
    if (model !== null && flags !== null) break;
  }
  return { model, flags: flags ?? [] };
}

/** Parse space-separated feature list from sysctl output; return empty array if unavailable. */
export function parseSysctlFeatureList(
  value: string | null | undefined,
): string[] {
  if (!value) return [];
  return value.trim().split(/\s+/).filter(Boolean);
}
