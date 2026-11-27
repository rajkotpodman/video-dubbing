/**
 * On-machine CPU instruction-set probe check (run once on each CI runner: windows / linux / macos).
 *
 * Unit tests fake PowerShell output for Windows detection; this runs with real Node deps
 * to confirm real /proc/cpuinfo, PowerShell IsProcessorFeaturePresent, and sysctl all yield parseable results,
 * with expected latency and working cache. This is the only on-machine verification for the riskiest part of the plan (Windows external-command detection).
 *
 * Usage: tsx scripts/crash/probe-cpu.ts
 * Exit code: 0 pass; 1 assertion failed. Missing hardware instruction sets are not a failure (printed as warnings only): that is what is being detected, not a detector bug.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectCpuFeatures,
  toAdvisory,
} from '../../main/helpers/crash/cpuFeatures';
import { createNodeProbeDeps } from '../../main/helpers/crash/cpuFeaturesNode';

/** Windows spawns PowerShell on the first probe; if slower than this, only print a warning rather than failing (slow cold start is an environment issue, not a detector bug) */
const WINDOWS_SLOW_PROBE_MS = 5_000;
/** External processes should not be restarted when cache is hit */
const CACHE_HIT_BUDGET_MS = 500;

const failures: string[] = [];
function expect(condition: unknown, message: string): void {
  if (condition) {
    console.log(`  ✓ ${message}`);
  } else {
    failures.push(message);
    console.error(`  ✗ ${message}`);
  }
}

async function main() {
  const cacheDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'smartsub-cpu-probe-'),
  );
  const cacheFile = path.join(cacheDir, 'cpu-features-cache.json');
  const cpus = os.cpus();
  console.log(
    `CPU Detection real machine inspection · ${process.platform}/${process.arch} · ${os.release()} · ${cpus[0]?.model?.trim()} x${cpus.length}`,
  );

  const started = Date.now();
  const report = await detectCpuFeatures(
    createNodeProbeDeps({ translated: false, cacheFile }),
  );
  const elapsed = Date.now() - started;
  console.log(`\nDetection results (${elapsed} ms):`);
  console.log(JSON.stringify(report, null, 2));
  const advisory = toAdvisory(report, process.platform);
  console.log(`\nConclusion: ${JSON.stringify(advisory)}`);

  const FEATURES = ['avx', 'avx2', 'fma', 'f16c', 'bmi2'] as const;
  console.log('\nAssertions:');

  if (process.arch !== 'x64') {
    expect(report.applicable === false, 'arm64: x86 instruction-set threshold does not apply');
    expect(report.source === 'not-applicable', 'arm64: source is not-applicable');
    expect(advisory.missing.length === 0, 'arm64: no missing-instruction-set warning emitted');
  } else if (process.platform === 'linux') {
    expect(report.source === 'proc-cpuinfo', 'Linux: source is /proc/cpuinfo');
    expect(
      FEATURES.every((f) => typeof report.features[f] === 'boolean'),
      'Linux: all five instruction sets have definite results (no unknown)',
    );
  } else if (process.platform === 'win32') {
    let final = report;
    let retried = false;
    if (report.source !== 'win32-ipf') {
      // Cold start is occasionally very slow: hit a 10s timeout once on the first real-machine CI run (all three machines finished in 0.3 to 2.3s afterwards, could not reproduce).
      // Retry once to distinguish "occasional slow cold start" from "broken detection method". The app itself does not retry and will re-probe on next launch.
      console.log(`\nFirst detection returned no result (${report.note}), retrying...`);
      const retryStart = Date.now();
      final = await detectCpuFeatures(
        createNodeProbeDeps({ translated: false, cacheFile }),
      );
      retried = true;
      console.log(
        `Retry result (${Date.now() - retryStart} ms): source=${final.source} detectMs=${final.detectMs} note=${final.note}`,
      );
    }
    const slow = retried || (final.detectMs ?? 0) > WINDOWS_SLOW_PROBE_MS;
    if (slow) {
      console.log(
        `::warning::PowerShell detection on Windows was slow or failed on the first try (first ${elapsed} ms, ${retried ? 'succeeded on retry' : 'eventually succeeded'}): slow cold start is an environment factor, probe itself works`,
      );
    }
    expect(
      final.source === 'win32-ipf',
      `Windows: source is IsProcessorFeaturePresent${retried ? ' (after retry)' : ''}`,
    );
    expect(
      typeof final.features.avx === 'boolean' &&
        typeof final.features.avx2 === 'boolean',
      'Windows: AVX / AVX2 have definite results',
    );
    expect(
      final.features.fma === null &&
        final.features.f16c === null &&
        final.features.bmi2 === null,
      'Windows: FMA / F16C / BMI2 cannot be queried, kept unknown (not misreported as missing)',
    );
    expect(
      typeof final.detectMs === 'number' && final.fromCache !== true,
      'Windows: actually spawned PowerShell (no cache hit) and recorded elapsed time',
    );
    const secondStart = Date.now();
    const second = await detectCpuFeatures(
      createNodeProbeDeps({ translated: false, cacheFile }),
    );
    const secondMs = Date.now() - secondStart;
    expect(
      second.fromCache === true && secondMs < CACHE_HIT_BUDGET_MS,
      `Windows: second call hits cache without spawning PowerShell (${secondMs} ms)`,
    );
    expect(
      FEATURES.every((f) => second.features[f] === final.features[f]),
      'Windows: cached result matches probed result',
    );
  } else if (process.platform === 'darwin') {
    expect(report.source === 'sysctl', 'macOS Intel: source is sysctl');
    expect(
      FEATURES.every((f) => typeof report.features[f] === 'boolean'),
      'macOS Intel: all five instruction sets have definite results',
    );
  }

  if (advisory.missing.length > 0) {
    // Not a detector bug: prebuilt whisper addon truly cannot run on this machine
    console.log(
      `\n::warning::This machine is missing ${advisory.missing.join(', ')}: prebuilt whisper addon will crash with "Illegal instruction" (detector itself is accurate)`,
    );
  }

  fs.rmSync(cacheDir, { recursive: true, force: true });
  if (failures.length > 0) {
    console.error(
      `\nProbe check failed ${failures.length} assertion(s):\n  - ${failures.join('\n  - ')}`,
    );
    process.exit(1);
  }
  console.log('\nProbe check passed');
}

void main();
