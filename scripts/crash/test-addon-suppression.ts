import type { Suppression } from '../../main/helpers/crash/breaker';
import { FAMILY_KEY } from '../../main/helpers/crash/breaker';
import {
  WhisperUnavailableError,
  buildAllSuppressedError,
  candidateKeyOf,
  describeSuppressed,
  gpuFingerprint,
  partitionCandidates,
  type LoaderCandidateLike,
} from '../../main/helpers/crash/addonSuppression';
import { assert, finish, test } from './testkit';

const VULKAN: LoaderCandidateLike = {
  backend: 'vulkan',
  variant: 'vulkan',
  source: 'builtin',
  path: '/app/addons/addon.vulkan.node',
};
const CUDA: LoaderCandidateLike = {
  backend: 'cuda',
  variant: '12.4.0',
  source: 'userData',
  path: '/data/addons/12.4.0/addon.node',
};
const CPU: LoaderCandidateLike = {
  backend: 'cpu',
  variant: null,
  source: 'builtin',
  path: '/app/addons/addon.node',
};
const CUSTOM: LoaderCandidateLike = {
  backend: 'custom',
  variant: null,
  source: 'custom',
  path: '/x/custom.node',
};

function suppression(extra: Partial<Suppression> = {}): Suppression {
  return {
    scope: 'candidate',
    key: 'builtin:vulkan',
    reason: 'crash',
    evidence: 'strong',
    since: 1,
    fingerprint: {},
    ...extra,
  };
}

const FAMILY = suppression({
  scope: 'family',
  key: FAMILY_KEY,
  reason: 'isa',
  detail: 'illegal-instruction (ILLEGAL_INSTRUCTION 0xC000001D)',
});

async function main() {
  await test('Candidate keys and circuit breaker tables use the same set of names', () => {
    assert.equal(candidateKeyOf(VULKAN), 'builtin:vulkan');
    assert.equal(candidateKeyOf(CUDA), 'userData:cuda:12.4.0');
    assert.equal(candidateKeyOf(CPU), 'builtin:cpu');
    assert.equal(candidateKeyOf(CUSTOM), 'custom:custom');
  });

  await test('Filter: exclude suppressed candidates and preserve original priority order for the rest', () => {
    const lookup = (key: string) =>
      key === 'builtin:vulkan' ? suppression() : null;
    const { usable, skipped } = partitionCandidates(
      [CUSTOM, CUDA, VULKAN, CPU],
      lookup,
    );
    assert.deepEqual(usable, [CUSTOM, CUDA, CPU]);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].candidate, VULKAN);
  });

  await test('Return unchanged without any suppression', () => {
    const list = [VULKAN, CPU];
    const { usable, skipped } = partitionCandidates(list, () => null);
    assert.deepEqual(usable, list);
    assert.deepEqual(skipped, []);
  });

  await test('Suppression description: distinguish instruction set, single strong evidence, and two consecutive weak evidences; include crash details; omit paths', () => {
    assert.match(describeSuppressed(FAMILY), /instruction set/);
    assert.match(describeSuppressed(FAMILY), /0xC000001D/);
    assert.match(describeSuppressed(suppression()), /crashed the app/);
    assert.match(
      describeSuppressed(suppression({ evidence: 'weak' })),
      /abnormally twice in a row/,
    );
    for (const s of [FAMILY, suppression()]) {
      assert.ok(!describeSuppressed(s).includes('/'), describeSuppressed(s));
    }
  });

  await test('GPU fingerprint: sorted and concatenated names plus NVIDIA driver version; produces stable results even when info is missing', () => {
    assert.equal(
      gpuFingerprint({
        gpus: [{ name: 'NVIDIA GeForce GTX 1060' }, { name: 'Intel UHD 630' }],
        nvidia: { gpuSupport: { driverVersion: '551.23' } },
      }),
      'Intel UHD 630 / NVIDIA GeForce GTX 1060@551.23',
    );
    assert.equal(
      gpuFingerprint({ gpus: [{ name: 'AMD Radeon RX 6600' }], nvidia: null }),
      'AMD Radeon RX 6600@',
    );
    assert.equal(gpuFingerprint({}), '@');
    // The same group of graphics cards with different orders have the same fingerprints
    assert.equal(
      gpuFingerprint({ gpus: [{ name: 'B' }, { name: 'A' }] }),
      gpuFingerprint({ gpus: [{ name: 'A' }, { name: 'B' }] }),
    );
  });

  await test('Entire family suppressed due to instruction set: error guides user to cloud transcription, and type/reason are identifiable to caller', () => {
    const skipped = [VULKAN, CPU].map((candidate) => ({
      candidate,
      suppression: FAMILY,
    }));
    const zh = buildAllSuppressedError(skipped, {
      language: 'zh',
      gpuOnly: false,
    });
    assert.ok(zh instanceof WhisperUnavailableError);
    assert.equal(zh.code, 'WHISPER_SUPPRESSED');
    assert.equal(zh.reason, 'isa');
    assert.match(zh.message, /cloud transcription/);
    assert.match(zh.message, /0xC000001D/);
    assert.match(zh.message, /Retry disabled backends/);

    const en = buildAllSuppressedError(skipped, {
      language: 'en',
      gpuOnly: false,
    });
    assert.match(en.message, /cloud transcription/);
    assert.match(en.message, /instruction set/);
    assert.match(en.message, /Retry disabled backends/);
    assert.ok(!/[\u4e00-\u9fff]/.test(en.message), en.message);
  });

  await test('All suppressed in GPU-only mode: still throws an error instead of silently falling back to CPU, and explains switching to auto mode', () => {
    const skipped = [
      { candidate: VULKAN, suppression: suppression() },
      {
        candidate: CUDA,
        suppression: suppression({ key: 'userData:cuda:12.4.0' }),
      },
    ];
    const en = buildAllSuppressedError(skipped, {
      language: 'en',
      gpuOnly: true,
    });
    assert.equal(en.reason, 'crash');
    assert.match(en.message, /GPU-only mode/);
    assert.match(en.message, /vulkan/);
    assert.match(en.message, /cuda 12\.4\.0/);
    assert.match(en.message, /Auto mode/);
    const zh = buildAllSuppressedError(skipped, {
      language: 'zh',
      gpuOnly: true,
    });
    assert.match(zh.message, /GPU-only mode/);
    assert.match(zh.message, /Auto mode/);
  });

  await test('All suppressed in auto mode (non-ISA): lists disabled backends and guides to cloud transcription; deduplicates backends with the same name', () => {
    const skipped = [
      { candidate: VULKAN, suppression: suppression() },
      { candidate: VULKAN, suppression: suppression() },
      { candidate: CPU, suppression: suppression({ key: 'builtin:cpu' }) },
    ];
    const error = buildAllSuppressedError(skipped, {
      language: 'en',
      gpuOnly: false,
    });
    assert.equal(error.reason, 'crash');
    assert.match(error.message, /\(vulkan, cpu\)/);
    assert.match(error.message, /cloud transcription/);
  });

  await test('Error message contains no file paths (backend names only)', () => {
    const skipped = [VULKAN, CUDA, CPU].map((candidate) => ({
      candidate,
      suppression: suppression(),
    }));
    for (const language of ['zh', 'en'] as const) {
      const { message } = buildAllSuppressedError(skipped, {
        language,
        gpuOnly: false,
      });
      assert.ok(!message.includes('/app/'), message);
      assert.ok(!message.includes('/data/'), message);
    }
  });

  finish('addon-suppression');
}

main();
