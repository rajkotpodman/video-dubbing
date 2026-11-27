/**
 * Electron adapter layer for CPU instruction set probing: wires app info (translation status, userData directory) to the real dependencies.
 *
 * Probes once per run (result cached in memory); on Windows, also persists the result by CPU model + OS version
 * to userData/cpu-features.json so subsequent startups don't need to spawn PowerShell again.
 */
import path from 'path';
import { app } from 'electron';
import type { CpuAdvisory, CpuFeatureReport } from '../../../types/cpuAdvisory';
import { detectCpuFeatures, toAdvisory, unknownFeatures } from './cpuFeatures';
import { createNodeProbeDeps } from './cpuFeaturesNode';

let reportPromise: Promise<CpuFeatureReport> | null = null;

/** Full probe report (for diagnostic bundles and logs). Never throws and never hangs indefinitely (external commands have a timeout). */
export function getCpuFeatureReport(): Promise<CpuFeatureReport> {
  if (!reportPromise) {
    reportPromise = Promise.resolve()
      .then(() =>
        detectCpuFeatures(
          createNodeProbeDeps({
            translated: app.runningUnderARM64Translation === true,
            cacheFile: path.join(app.getPath('userData'), 'cpu-features.json'),
          }),
        ),
      )
      .catch(
        (): CpuFeatureReport => ({
          applicable: true,
          translated: false,
          source: 'unavailable',
          cpuModel: null,
          features: unknownFeatures(),
          note: 'cpu feature detection failed unexpectedly',
        }),
      );
  }
  return reportPromise;
}

/** Advisory result for the UI: only definitely missing instruction sets appear in missing. */
export async function getCpuAdvisory(): Promise<CpuAdvisory> {
  return toAdvisory(await getCpuFeatureReport(), process.platform);
}
