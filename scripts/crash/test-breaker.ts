import {
  DUMP_CLOCK_SLACK_MS,
  FAMILY_KEY,
  WEAK_STRIKE_LIMIT,
  adoptGpu,
  candidateKey,
  emptyBreaker,
  findSuppression,
  fingerprintHolds,
  isFamilyKey,
  parseBreaker,
  pruneBreaker,
  recordSuccess,
  reconcileBreaker,
  usesGpu,
  type BreakerEnv,
  type BreakerTable,
} from '../../main/helpers/crash/breaker';
import { classifyExit } from '../../main/helpers/crash/exitClassifier';
import type {
  NewDumpEvidence,
  PreviousRunAssessment,
} from '../../main/helpers/crash/previousRun';
import type { InFlightMark } from '../../main/helpers/crash/runState';
import { assert, finish, test } from './testkit';

const NOW = 1_000_000;
const ADDON_VULKAN = '/app/addons/addon.vulkan.node';
const ADDON_CPU = '/app/addons/addon.node';

type Files = Record<string, { size: number; mtimeMs: number }>;

function makeEnv(extra: Partial<BreakerEnv> = {}, files?: Files): BreakerEnv {
  const table: Files = files ?? {
    [ADDON_VULKAN]: { size: 100, mtimeMs: 5000 },
    [ADDON_CPU]: { size: 200, mtimeMs: 6000 },
  };
  return {
    platform: 'win32',
    arch: 'x64',
    cpuModel: 'Intel Core i7-3770',
    osRelease: '10.0.22631',
    appVersion: '2.2.0',
    statFile: (p) => table[p] ?? null,
    ...extra,
  };
}

function mark(extra: Partial<InFlightMark> = {}): InFlightMark {
  return {
    callId: 'c1',
    engine: 'whisper',
    backend: 'vulkan',
    candidateKey: 'builtin:vulkan',
    candidatePath: ADDON_VULKAN,
    startedAt: NOW - 5000,
    ...extra,
  };
}

function dump(
  mtimeMs: number,
  windowsCode: number | null = 0xc0000005,
): NewDumpEvidence {
  return {
    file: `/d/${mtimeMs}.dmp`,
    name: `${mtimeMs}.dmp`,
    mtimeMs,
    summary: null,
    classification:
      windowsCode === null
        ? null
        : classifyExit({
            platform: 'win32',
            exitCode: windowsCode,
            reason: 'crashed',
          }),
  };
}

function abnormal(
  inFlight: InFlightMark[],
  newDumps: NewDumpEvidence[] = [],
): Pick<PreviousRunAssessment, 'status' | 'inFlight' | 'newDumps'> {
  return { status: 'abnormal', inFlight, newDumps };
}

function reconcile(
  table: BreakerTable,
  assessment: ReturnType<typeof abnormal>,
  env = makeEnv(),
) {
  return reconcileBreaker(table, assessment, env, NOW);
}

async function main() {
  await test('Candidate key: source:backend[:variant], without path; custom does not belong to prebuilt family', () => {
    assert.equal(candidateKey('builtin', 'vulkan', 'vulkan'), 'builtin:vulkan');
    assert.equal(
      candidateKey('userData', 'cuda', '12.4.0'),
      'userData:cuda:12.4.0',
    );
    assert.equal(candidateKey('builtin', 'cpu', null), 'builtin:cpu');
    assert.equal(candidateKey('custom', 'custom'), 'custom:custom');
    assert.equal(isFamilyKey('builtin:cpu'), true);
    assert.equal(isFamilyKey('userData:cuda:12.4.0'), true);
    assert.equal(isFamilyKey('custom:custom'), false);
    assert.equal(usesGpu('builtin:vulkan'), true);
    assert.equal(usesGpu('userData:cuda:12.4.0'), true);
    assert.equal(usesGpu('builtin:cpu'), false);
    assert.equal(usesGpu('builtin:metal'), false);
    assert.equal(usesGpu('custom:custom'), false);
  });

  await test('Strong evidence: in-flight mark + subsequent dump suppresses the candidate immediately', () => {
    const { table, changes } = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000)]),
    );
    assert.equal(table.suppressions.length, 1);
    const s = table.suppressions[0];
    assert.equal(s.scope, 'candidate');
    assert.equal(s.key, 'builtin:vulkan');
    assert.equal(s.reason, 'crash');
    assert.equal(s.evidence, 'strong');
    assert.deepEqual(table.strikes, []);
    assert.equal(changes[0].kind, 'suppressed');
    // Recorded fingerprint for suppression: CPU, OS version, addon file; candidate-level is not bound to app version
    assert.deepEqual(s.fingerprint, {
      cpuModel: 'Intel Core i7-3770',
      osRelease: '10.0.22631',
      addon: { path: ADDON_VULKAN, size: 100, mtimeMs: 5000 },
    });
    assert.match(s.detail ?? '', /access-violation/);
    // Suppresses only itself without affecting other candidates
    assert.ok(findSuppression(table, 'builtin:vulkan', makeEnv()));
    assert.equal(findSuppression(table, 'builtin:cpu', makeEnv()), null);
  });

  await test('Illegal instruction (x64 prebuilt package): suppresses entire family (vulkan, cuda, cpu); custom is unaffected', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000, 0xc000001d)]),
    );
    assert.equal(table.suppressions.length, 1);
    const s = table.suppressions[0];
    assert.equal(s.scope, 'family');
    assert.equal(s.key, FAMILY_KEY);
    assert.equal(s.reason, 'isa');
    assert.match(s.detail ?? '', /illegal-instruction/);
    assert.match(s.detail ?? '', /0xC000001D/);
    // Family-level fingerprint: CPU model + app version + crashing addon; excludes OS version
    assert.equal(s.fingerprint.osRelease, undefined);
    assert.equal(s.fingerprint.appVersion, '2.2.0');
    assert.equal(s.fingerprint.cpuModel, 'Intel Core i7-3770');

    const env = makeEnv();
    for (const key of [
      'builtin:vulkan',
      'builtin:cpu',
      'userData:cuda:12.4.0',
      'userData:vulkan',
    ]) {
      assert.equal(findSuppression(table, key, env)?.scope, 'family', key);
    }
    assert.equal(findSuppression(table, 'custom:custom', env), null);
    // arm64 is not affected by family-level suppression (that is specific to x64 prebuilt packages)
    assert.equal(
      findSuppression(table, 'builtin:metal', makeEnv({ arch: 'arm64' })),
      null,
    );
  });

  await test('Illegal instruction outside x64 prebuilt package: suppresses only this candidate with reason recorded as isa', () => {
    const arm = reconcile(
      emptyBreaker(),
      abnormal(
        [mark({ candidateKey: 'builtin:metal', backend: 'metal' })],
        [dump(NOW - 1000, 0xc000001d)],
      ),
      makeEnv({ arch: 'arm64' }),
    ).table;
    assert.equal(arm.suppressions[0].scope, 'candidate');
    assert.equal(arm.suppressions[0].reason, 'isa');

    const custom = reconcile(
      emptyBreaker(),
      abnormal(
        [mark({ candidateKey: 'custom:custom', backend: 'custom' })],
        [dump(NOW - 1000, 0xc000001d)],
      ),
    ).table;
    assert.equal(custom.suppressions[0].scope, 'candidate');
    assert.equal(custom.suppressions[0].key, 'custom:custom');
    // If the user's own custom addon crashed, do not disable prebuilt packages because of it
    assert.equal(findSuppression(custom, 'builtin:cpu', makeEnv()), null);
  });

  await test('Weak evidence: in-flight mark without dump records a strike on the 1st occurrence and suppresses after 2 consecutive occurrences', () => {
    const first = reconcile(emptyBreaker(), abnormal([mark()]));
    assert.deepEqual(first.table.suppressions, []);
    assert.equal(first.table.strikes.length, 1);
    assert.equal(first.table.strikes[0].count, 1);
    assert.deepEqual(first.changes, [
      { kind: 'strike', key: 'builtin:vulkan', count: 1 },
    ]);
    assert.equal(WEAK_STRIKE_LIMIT, 2);

    const second = reconcile(first.table, abnormal([mark({ callId: 'c2' })]));
    assert.equal(second.table.suppressions.length, 1);
    assert.equal(second.table.suppressions[0].evidence, 'weak');
    assert.equal(second.table.suppressions[0].reason, 'crash');
    assert.deepEqual(second.table.strikes, []);
  });

  await test('Weak evidence strike count clears after a successful call; success of other candidates does not affect it', () => {
    const first = reconcile(emptyBreaker(), abnormal([mark()])).table;
    assert.equal(recordSuccess(first, 'builtin:cpu'), first);
    const cleared = recordSuccess(first, 'builtin:vulkan');
    assert.deepEqual(cleared.strikes, []);
    // After clearing it, try it again and it will be the third time. 1 times
    const again = reconcile(cleared, abnormal([mark()]));
    assert.deepEqual(again.table.suppressions, []);
    assert.equal(again.table.strikes[0].count, 1);
  });

  await test('Dump earlier than in-flight mark: not counted as evidence for this crash (falls back to weak evidence)', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 5000 - 2001)]),
    );
    assert.deepEqual(table.suppressions, []);
    assert.equal(table.strikes.length, 1);
  });

  await test('Clock slack margin: dump mtime within 2 seconds earlier than mark (FAT precision) still counts as strong evidence', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 5000 - 1999)]),
    );
    assert.equal(table.suppressions.length, 1);
    assert.equal(table.suppressions[0].evidence, 'strong');
    assert.equal(DUMP_CLOCK_SLACK_MS, 2000);
  });

  await test('Unparseable dump still counts as a dump: strong evidence with reason crash and no detail', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000, null)]),
    );
    assert.equal(table.suppressions[0].evidence, 'strong');
    assert.equal(table.suppressions[0].reason, 'crash');
    assert.equal(table.suppressions[0].detail, undefined);
  });

  await test('Only process whisper marks: other engines and marks without candidateKey are ignored', () => {
    const { table, changes } = reconcile(
      emptyBreaker(),
      abnormal(
        [
          mark({ engine: 'sherpa-tts' }),
          mark({ callId: 'x', candidateKey: undefined }),
        ],
        [dump(NOW - 1000)],
      ),
    );
    assert.deepEqual(table, emptyBreaker());
    assert.deepEqual(changes, []);
  });

  await test('dlopen phase marks also take effect (engine is whisper-load)', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal(
        [mark({ engine: 'whisper-load', phase: 'dlopen' })],
        [dump(NOW - 1000, 0xc000001d)],
      ),
    );
    assert.equal(table.suppressions[0].scope, 'family');
  });

  await test('Previous exit was not abnormal: no new evidence is recorded (though stale records are still pruned)', () => {
    for (const status of ['clean', 'unknown'] as const) {
      const { table } = reconcileBreaker(
        emptyBreaker(),
        { status, inFlight: [mark()], newDumps: [dump(NOW)] },
        makeEnv(),
        NOW,
      );
      assert.deepEqual(table, emptyBreaker());
    }
  });

  await test('Once the entire family is suppressed, marks for other family members in the same batch are no longer recorded', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal(
        [
          mark(),
          mark({
            callId: 'c2',
            candidateKey: 'builtin:cpu',
            candidatePath: ADDON_CPU,
          }),
        ],
        [dump(NOW - 1000, 0xc000001d)],
      ),
    );
    assert.equal(table.suppressions.length, 1);
    assert.equal(table.suppressions[0].scope, 'family');
  });

  await test('Two concurrent calls in flight simultaneously: each is recorded under its own candidate', () => {
    const { table } = reconcile(
      emptyBreaker(),
      abnormal(
        [
          mark(),
          mark({
            callId: 'c2',
            candidateKey: 'userData:cuda:12.4.0',
            backend: 'cuda',
            candidatePath: ADDON_CPU,
          }),
        ],
        [dump(NOW - 1000)],
      ),
    );
    assert.deepEqual(table.suppressions.map((s) => s.key).sort(), [
      'builtin:vulkan',
      'userData:cuda:12.4.0',
    ]);
  });

  await test('Fingerprint invalidation (candidate-level): changes to CPU model, OS version, addon size/mtime, or deleted addon lift suppression', () => {
    const base = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000)]),
    ).table;
    const held = (env: BreakerEnv) =>
      findSuppression(pruneBreaker(base, env).table, 'builtin:vulkan', env) !==
      null;

    assert.equal(held(makeEnv()), true);
    assert.equal(held(makeEnv({ cpuModel: 'AMD Ryzen 7 5800X' })), false);
    assert.equal(held(makeEnv({ osRelease: '10.0.26100' })), false);
    // App version does not affect candidate-level suppression (same addon file is still the same binary)
    assert.equal(held(makeEnv({ appVersion: '2.3.0' })), true);
    assert.equal(
      held(
        makeEnv(
          {},
          {
            [ADDON_VULKAN]: { size: 101, mtimeMs: 5000 },
            [ADDON_CPU]: { size: 1, mtimeMs: 1 },
          },
        ),
      ),
      false,
    );
    assert.equal(
      held(makeEnv({}, { [ADDON_VULKAN]: { size: 100, mtimeMs: 5001 } })),
      false,
    );
    assert.equal(held(makeEnv({}, {})), false);
  });

  await test('Fingerprint invalidation (family-level): retry after changing CPU or upgrading app; OS version change does not affect it', () => {
    const base = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000, 0xc000001d)]),
    ).table;
    const held = (env: BreakerEnv) =>
      findSuppression(pruneBreaker(base, env).table, 'builtin:cpu', env) !==
      null;
    assert.equal(held(makeEnv()), true);
    assert.equal(held(makeEnv({ osRelease: '10.0.26100' })), true);
    assert.equal(held(makeEnv({ cpuModel: 'Intel Core i9-13900K' })), false);
    assert.equal(held(makeEnv({ appVersion: '2.3.0' })), false);
  });

  await test('Weak evidence strike counts are also bound to fingerprints: reset count after addon update', () => {
    const first = reconcile(emptyBreaker(), abnormal([mark()])).table;
    const updated = makeEnv(
      {},
      { [ADDON_VULKAN]: { size: 999, mtimeMs: 9000 } },
    );
    const { table, changes } = reconcileBreaker(
      first,
      abnormal([mark({ callId: 'c2' })]),
      updated,
      NOW,
    );
    assert.deepEqual(table.suppressions, []);
    assert.equal(table.strikes.length, 1);
    assert.equal(table.strikes[0].count, 1);
    assert.ok(changes.some((c) => c.kind === 'dropped' && c.what === 'strike'));
  });

  await test('GPU fingerprint: absent at startup, populated on load; invalidated if GPU or driver changes', () => {
    const base = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000)]),
    ).table;
    assert.equal(base.suppressions[0].fingerprint.gpu, undefined);
    // Do not draw conclusions while GPU is still unknown: keep suppression
    assert.equal(
      fingerprintHolds(base.suppressions[0].fingerprint, makeEnv()),
      true,
    );

    const adopted = adoptGpu(base, 'NVIDIA GeForce GTX 1060@551.23');
    assert.equal(
      adopted.suppressions[0].fingerprint.gpu,
      'NVIDIA GeForce GTX 1060@551.23',
    );
    const env = (gpu: string) => makeEnv({ gpu });
    assert.equal(
      fingerprintHolds(
        adopted.suppressions[0].fingerprint,
        env('NVIDIA GeForce GTX 1060@551.23'),
      ),
      true,
    );
    assert.equal(
      fingerprintHolds(
        adopted.suppressions[0].fingerprint,
        env('NVIDIA GeForce GTX 1060@560.94'),
      ),
      false,
    );
    // Those that already have fingerprints will not be overwritten.
    assert.equal(
      adoptGpu(adopted, 'other').suppressions[0].fingerprint.gpu,
      'NVIDIA GeForce GTX 1060@551.23',
    );
  });

  await test('Backfilling GPU fingerprint applies only to GPU candidates (cpu, custom, and family-level are not backfilled)', () => {
    const cpu = reconcile(
      emptyBreaker(),
      abnormal(
        [mark({ candidateKey: 'builtin:cpu', candidatePath: ADDON_CPU })],
        [dump(NOW - 1000)],
      ),
    ).table;
    assert.equal(
      adoptGpu(cpu, 'gpu').suppressions[0].fingerprint.gpu,
      undefined,
    );
    const family = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000, 0xc000001d)]),
    ).table;
    assert.equal(
      adoptGpu(family, 'gpu').suppressions[0].fingerprint.gpu,
      undefined,
    );
  });

  await test('Parse resilience: corrupted entries are dropped, valid ones kept; non-object input yields an empty table', () => {
    assert.deepEqual(parseBreaker(null), emptyBreaker());
    assert.deepEqual(parseBreaker('x'), emptyBreaker());
    assert.deepEqual(parseBreaker([]), emptyBreaker());
    const good = reconcile(
      emptyBreaker(),
      abnormal([mark()], [dump(NOW - 1000)]),
    ).table.suppressions[0];
    const parsed = parseBreaker({
      suppressions: [
        good,
        { ...good, scope: 'galaxy' },
        { ...good, reason: 'because' },
        { ...good, evidence: 'maybe' },
        { ...good, key: '' },
        { ...good, since: 'yesterday' },
        null,
        'oops',
      ],
      strikes: [
        { key: 'a', count: 1, lastAt: 1, fingerprint: {} },
        { key: 'b', count: 0, lastAt: 1 },
        { key: 'c', count: 'many', lastAt: 1 },
        { count: 1, lastAt: 1 },
      ],
    });
    assert.deepEqual(parsed.suppressions, [good]);
    assert.deepEqual(
      parsed.strikes.map((s) => s.key),
      ['a'],
    );
    // No information lost in round trip
    assert.deepEqual(parseBreaker(JSON.parse(JSON.stringify(parsed))), parsed);
  });

  await test('Corrupted fields in fingerprints are ignored without invalidating or crashing the entire record', () => {
    const parsed = parseBreaker({
      suppressions: [
        {
          scope: 'candidate',
          key: 'builtin:vulkan',
          reason: 'crash',
          evidence: 'strong',
          since: 1,
          fingerprint: {
            cpuModel: 5,
            osRelease: 'x',
            addon: { path: 'p', size: 'big', mtimeMs: 1 },
          },
        },
      ],
    });
    assert.deepEqual(parsed.suppressions[0].fingerprint, { osRelease: 'x' });
  });

  finish('breaker');
}

main();
