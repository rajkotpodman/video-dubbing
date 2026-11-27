import {
  WINDOWS_MIN_BUILD_FOR_AVX_PROBE,
  WINDOWS_PROBE_TIMEOUT_MS,
  buildWindowsProbeCommand,
  detectCpuFeatures,
  featuresFromProcFlags,
  parseCpuCache,
  parseSysctlBool,
  parseWindowsProbeOutput,
  toAdvisory,
  unknownFeatures,
  windowsBuildOf,
  type CpuFeatureCacheEntry,
  type CpuProbeDeps,
} from '../../main/helpers/crash/cpuFeatures';
import { assert, finish, test } from './testkit';

const FULL_FLAGS = 'fpu sse4_2 avx avx2 fma f16c bmi2 avx512f';
// Ivy Bridge profile: has AVX / F16C, lacks AVX2 / FMA / BMI2 (measured crash in QEMU)
const IVY_FLAGS = 'fpu sse4_2 avx f16c';
// Low-end CPU profile without AVX
const CELERON_FLAGS = 'fpu sse4_2 aes';

const cpuinfo = (flags: string) =>
  `processor\t: 0\nmodel name\t: Test CPU @ 3.00GHz\nflags\t\t: ${flags}\n`;

interface Calls {
  readFile: string[];
  sysctl: string[];
  run: Array<{ file: string; args: string[]; timeoutMs: number }>;
  cacheWrites: CpuFeatureCacheEntry[];
}

function makeDeps(
  overrides: Partial<CpuProbeDeps> = {},
  state: { cache?: CpuFeatureCacheEntry | null; clock?: number[] } = {},
): { deps: CpuProbeDeps; calls: Calls } {
  const calls: Calls = { readFile: [], sysctl: [], run: [], cacheWrites: [] };
  const clock = state.clock ?? [1000, 1000, 1000, 1000];
  const deps: CpuProbeDeps = {
    platform: 'linux',
    arch: 'x64',
    translated: false,
    osRelease: '6.8.0',
    cpuModel: 'Test CPU',
    readFile: async (file) => {
      calls.readFile.push(file);
      return null;
    },
    sysctl: async (key) => {
      calls.sysctl.push(key);
      return null;
    },
    run: async (file, args, timeoutMs) => {
      calls.run.push({ file, args, timeoutMs });
      return null;
    },
    cache: {
      read: () => state.cache ?? null,
      write: (entry) => {
        calls.cacheWrites.push(entry);
      },
    },
    now: () => clock.shift() ?? 1000,
    ...overrides,
  };
  return { deps, calls };
}

async function main() {
  await test('Linux: maps /proc/cpuinfo flags one-to-one; all true when all present', async () => {
    const { deps } = makeDeps({ readFile: async () => cpuinfo(FULL_FLAGS) });
    const report = await detectCpuFeatures(deps);
    assert.equal(report.source, 'proc-cpuinfo');
    assert.deepEqual(report.features, {
      avx: true,
      avx2: true,
      fma: true,
      f16c: true,
      bmi2: true,
    });
    assert.deepEqual(toAdvisory(report, 'linux').missing, []);
  });

  await test('Linux: Ivy Bridge profile clearly lacks AVX2 / FMA / BMI2 while having the others', async () => {
    const { deps } = makeDeps({ readFile: async () => cpuinfo(IVY_FLAGS) });
    const advisory = toAdvisory(await detectCpuFeatures(deps), 'linux');
    assert.deepEqual(advisory.missing, ['avx2', 'fma', 'bmi2']);
    assert.deepEqual(advisory.unknown, []);
  });

  await test('Linux: CPU without AVX lacks all five features', async () => {
    const { deps } = makeDeps({ readFile: async () => cpuinfo(CELERON_FLAGS) });
    const advisory = toAdvisory(await detectCpuFeatures(deps), 'linux');
    assert.deepEqual(advisory.missing, ['avx', 'avx2', 'fma', 'f16c', 'bmi2']);
  });

  await test('Linux: unreadable /proc/cpuinfo or missing flags line yields unknown, never assumes false', async () => {
    for (const read of [
      async () => null,
      async () => 'processor\t: 0\nmodel name\t: X\n',
      async () => {
        throw new Error('EACCES');
      },
    ]) {
      const { deps } = makeDeps({ readFile: read });
      const report = await detectCpuFeatures(deps);
      assert.deepEqual(report.features, unknownFeatures());
      assert.ok(report.note);
      const advisory = toAdvisory(report, 'linux');
      assert.deepEqual(advisory.missing, []);
      assert.equal(advisory.unknown.length, 5);
    }
  });

  await test('featuresFromProcFlags: empty list gives all unknown; flags match exact name (avx2 does not match avx)', () => {
    assert.deepEqual(featuresFromProcFlags([]), unknownFeatures());
    const only = featuresFromProcFlags(['avx']);
    assert.equal(only.avx, true);
    assert.equal(only.avx2, false);
  });

  await test('macOS Intel: sysctl 1 / 0 / missing map to true / false / unknown', async () => {
    const values: Record<string, string | null> = {
      'hw.optional.avx1_0': '1',
      'hw.optional.avx2_0': '0',
      'hw.optional.fma': '1',
      'hw.optional.f16c': null,
      'hw.optional.bmi2': 'garbage',
    };
    const asked: string[] = [];
    const { deps } = makeDeps({
      platform: 'darwin',
      sysctl: async (key) => {
        asked.push(key);
        return values[key] ?? null;
      },
    });
    const report = await detectCpuFeatures(deps);
    assert.equal(report.source, 'sysctl');
    assert.deepEqual(report.features, {
      avx: true,
      avx2: false,
      fma: true,
      f16c: null,
      bmi2: null,
    });
    const advisory = toAdvisory(report, 'darwin');
    assert.deepEqual(advisory.missing, ['avx2']);
    assert.deepEqual(advisory.unknown, ['f16c', 'bmi2']);
    assert.deepEqual(asked.sort(), Object.keys(values).sort());
  });

  await test("macOS: sysctl cannot read it at all; unknown with explanation, no mistake", async () => {
    const { deps } = makeDeps({
      platform: 'darwin',
      sysctl: async () => {
        throw new Error('spawn failed');
      },
    });
    const report = await detectCpuFeatures(deps);
    assert.deepEqual(report.features, unknownFeatures());
    assert.ok(report.note);
  });

  await test('parseSysctlBool: only 1 and 0 are meaningful', () => {
    assert.equal(parseSysctlBool('1\n'), true);
    assert.equal(parseSysctlBool('0'), false);
    assert.equal(parseSysctlBool('2'), null);
    assert.equal(parseSysctlBool(''), null);
    assert.equal(parseSysctlBool(null), null);
  });

  await test('arm64: gate not applicable, reads and runs nothing', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const { deps, calls } = makeDeps({ platform, arch: 'arm64' });
      const report = await detectCpuFeatures(deps);
      assert.equal(report.applicable, false);
      assert.equal(report.source, 'not-applicable');
      assert.deepEqual(calls.readFile, []);
      assert.deepEqual(calls.sysctl, []);
      assert.deepEqual(calls.run, []);
      const advisory = toAdvisory(report, platform);
      assert.deepEqual(advisory.missing, []);
      assert.deepEqual(advisory.unknown, []);
    }
  });

  await test('x64 process translated on ARM: skips probing and missing checks, marks translated only', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { deps, calls } = makeDeps({
        platform,
        translated: true,
        osRelease: '10.0.22631',
        // Cannot trust results even if read: deliberately return "none" here; conclusion must report no missing features
        readFile: async () => cpuinfo(CELERON_FLAGS),
        sysctl: async () => '0',
        run: async () => '39=False\n40=False\n',
      });
      const report = await detectCpuFeatures(deps);
      assert.equal(report.translated, true);
      assert.equal(report.source, 'translated');
      assert.deepEqual(calls.readFile, []);
      assert.deepEqual(calls.sysctl, []);
      assert.deepEqual(calls.run, []);
      const advisory = toAdvisory(report, platform);
      assert.equal(advisory.translated, true);
      assert.deepEqual(advisory.missing, []);
    }
  });

  await test('Windows: parses PowerShell output; AVX2=False is missing, FMA / F16C / BMI2 are unknown', async () => {
    const { deps, calls } = makeDeps(
      {
        platform: 'win32',
        osRelease: '10.0.19045',
        run: async (file, args, timeoutMs) => {
          calls.run.push({ file, args, timeoutMs });
          return 'some compiler warning\r\n39=True\r\n40=False\r\n';
        },
      },
      { clock: [100, 2100, 2100] },
    );
    const report = await detectCpuFeatures(deps);
    assert.equal(report.source, 'win32-ipf');
    assert.equal(report.detectMs, 2000);
    assert.deepEqual(report.features, {
      avx: true,
      avx2: false,
      fma: null,
      f16c: null,
      bmi2: null,
    });
    const advisory = toAdvisory(report, 'win32');
    assert.deepEqual(advisory.missing, ['avx2']);
    assert.deepEqual(advisory.unknown, ['fma', 'f16c', 'bmi2']);
    assert.equal(calls.run.length, 1);
    assert.equal(calls.run[0].timeoutMs, WINDOWS_PROBE_TIMEOUT_MS);
  });

  await test('Windows: AVX2=True means no missing features, does not warn just because FMA cannot be probed', async () => {
    const { deps } = makeDeps({
      platform: 'win32',
      osRelease: '10.0.22631',
      run: async () => '39=True\n40=True\n',
    });
    const advisory = toAdvisory(await detectCpuFeatures(deps), 'win32');
    assert.deepEqual(advisory.missing, []);
    assert.deepEqual(advisory.unknown, ['fma', 'f16c', 'bmi2']);
  });

  await test('Windows: build below 19041 (or unreadable) may not recognize AVX constants, skips probing and missing checks', async () => {
    for (const osRelease of ['10.0.19040', '10.0.18363', '6.1.7601', 'weird']) {
      const { deps, calls } = makeDeps({
        platform: 'win32',
        osRelease,
        run: async () => '39=False\n40=False\n',
      });
      const report = await detectCpuFeatures(deps);
      assert.deepEqual(report.features, unknownFeatures(), osRelease);
      assert.deepEqual(calls.run, [], osRelease);
      assert.deepEqual(toAdvisory(report, 'win32').missing, [], osRelease);
    }
    const boundary = makeDeps({
      platform: 'win32',
      osRelease: `10.0.${WINDOWS_MIN_BUILD_FOR_AVX_PROBE}`,
      run: async () => '39=True\n40=True\n',
    });
    const report = await detectCpuFeatures(boundary.deps);
    assert.equal(report.features.avx2, true);
  });

  await test('Windows: probe failure note includes reason (timeout / spawn error), falls back to default message when unavailable', async () => {
    const cases: Array<[() => Promise<string | null>, string]> = [
      [
        async () => {
          throw new Error('timed out after 30000 ms');
        },
        'powershell probe failed: timed out after 30000 ms',
      ],
      [
        async () => {
          throw new Error('exit code 1:\r\n  Add-Type : blocked  ');
        },
        'powershell probe failed: exit code 1: Add-Type : blocked',
      ],
      [async () => null, 'powershell probe failed or timed out'],
    ];
    for (const [run, note] of cases) {
      const { deps } = makeDeps({
        platform: 'win32',
        osRelease: '10.0.19045',
        run,
      });
      const report = await detectCpuFeatures(deps);
      assert.equal(report.source, 'unavailable');
      assert.equal(report.note, note);
    }
    // Very long reason is truncated to a short excerpt since the report goes into the diagnostic bundle
    const long = makeDeps({
      platform: 'win32',
      osRelease: '10.0.19045',
      run: async () => {
        throw new Error('x'.repeat(5000));
      },
    });
    const note = (await detectCpuFeatures(long.deps)).note ?? '';
    assert.ok(note.length < 300, `note length ${note.length}`);
  });

  await test('Windows: probe failure, timeout, or garbled output yields unknown without caching or throwing', async () => {
    for (const run of [
      async () => null,
      async () => {
        throw new Error('spawn ENOENT');
      },
      async () => 'Add-Type : constrained language mode',
    ]) {
      const { deps, calls } = makeDeps({
        platform: 'win32',
        osRelease: '10.0.19045',
        run,
      });
      const report = await detectCpuFeatures(deps);
      assert.deepEqual(report.features, unknownFeatures());
      assert.equal(report.source, 'unavailable');
      assert.ok(report.note);
      assert.deepEqual(calls.cacheWrites, []);
      assert.deepEqual(toAdvisory(report, 'win32').missing, []);
    }
  });

  await test('Windows: caches result by "CPU model + OS version" and skips launching PowerShell on cache hit', async () => {
    const first = makeDeps({
      platform: 'win32',
      osRelease: '10.0.19045',
      cpuModel: 'Old CPU',
      run: async () => '39=True\n40=False\n',
    });
    await detectCpuFeatures(first.deps);
    assert.equal(first.calls.cacheWrites.length, 1);
    const entry = first.calls.cacheWrites[0];
    assert.equal(entry.key, 'Old CPU|10.0.19045');

    const hit = makeDeps(
      {
        platform: 'win32',
        osRelease: '10.0.19045',
        cpuModel: 'Old CPU',
        run: async () => {
          throw new Error('must not run');
        },
      },
      { cache: entry },
    );
    const report = await detectCpuFeatures(hit.deps);
    assert.equal(report.fromCache, true);
    assert.equal(report.features.avx2, false);
    assert.deepEqual(hit.calls.cacheWrites, []);
  });

  await test('Windows: cache invalidates and re-probes when CPU changes or OS upgrades', async () => {
    const entry: CpuFeatureCacheEntry = {
      key: 'Old CPU|10.0.19045',
      features: { ...unknownFeatures(), avx: true, avx2: false },
      detectedAt: 1,
    };
    for (const change of [
      { cpuModel: 'New CPU', osRelease: '10.0.19045' },
      { cpuModel: 'Old CPU', osRelease: '10.0.22631' },
    ]) {
      const { deps, calls } = makeDeps(
        {
          platform: 'win32',
          ...change,
          run: async () => '39=True\n40=True\n',
        },
        { cache: entry },
      );
      const report = await detectCpuFeatures(deps);
      assert.equal(report.features.avx2, true, JSON.stringify(change));
      assert.equal(report.fromCache, undefined);
      assert.equal(calls.cacheWrites.length, 1);
    }
  });

  await test('Windows: cache read/write errors are treated as cache miss', async () => {
    const { deps } = makeDeps({
      platform: 'win32',
      osRelease: '10.0.19045',
      run: async () => '39=True\n40=True\n',
      cache: {
        read: () => {
          throw new Error('EPERM');
        },
        write: () => {
          throw new Error('EPERM');
        },
      },
    });
    const report = await detectCpuFeatures(deps);
    assert.equal(report.features.avx2, true);
  });

  await test('probe command: plain -Command, absolute path, no -EncodedCommand', () => {
    const { file, args } = buildWindowsProbeCommand('D:\\Win');
    assert.equal(
      file,
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    assert.ok(args.includes('-NoProfile'));
    assert.ok(args.includes('-NonInteractive'));
    assert.ok(!args.some((a) => /^-e(nc|ncodedcommand)?$/i.test(a)));
    const script = args[args.indexOf('-Command') + 1];
    assert.match(script, /IsProcessorFeaturePresent/);
    assert.match(script, /39,40/);
    assert.equal(
      buildWindowsProbeCommand().file.startsWith('C:\\Windows'),
      true,
    );
  });

  await test('parseWindowsProbeOutput: only recognizes number=True/False lines', () => {
    assert.deepEqual(
      parseWindowsProbeOutput('x\r\n39=True\r\n 40=false \r\n41=maybe\r\n'),
      { 39: true, 40: false },
    );
    assert.deepEqual(parseWindowsProbeOutput(null), {});
  });

  await test('windowsBuildOf: extracts third segment of os.release(), returns null for legacy OS or invalid strings', () => {
    assert.equal(windowsBuildOf('10.0.19045'), 19045);
    assert.equal(windowsBuildOf('10.0.22631'), 22631);
    assert.equal(windowsBuildOf('6.1.7601'), null);
    assert.equal(windowsBuildOf('10.0'), null);
    assert.equal(windowsBuildOf(''), null);
  });

  await test('Cache file contents: invalid format is treated as cache miss without throwing', () => {
    const good = JSON.stringify({
      key: 'k',
      detectedAt: 5,
      features: { avx: true, avx2: false },
    });
    assert.deepEqual(parseCpuCache(good), {
      key: 'k',
      detectedAt: 5,
      features: { avx: true, avx2: false, fma: null, f16c: null, bmi2: null },
    });
    for (const bad of [
      '',
      'not json',
      '{}',
      JSON.stringify({ key: 'k', detectedAt: 5, features: { avx2: 'yes' } }),
      JSON.stringify({ key: 1, detectedAt: 5 }),
    ]) {
      assert.equal(parseCpuCache(bad), null, bad);
    }
  });

  await test('Unknown platform: returns unknown with note', async () => {
    const { deps } = makeDeps({ platform: 'freebsd' as NodeJS.Platform });
    const report = await detectCpuFeatures(deps);
    assert.equal(report.source, 'unavailable');
    assert.deepEqual(report.features, unknownFeatures());
  });

  finish('cpu-features');
}

void main();
