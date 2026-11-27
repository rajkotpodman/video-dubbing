import {
  CUDA_PACKAGE_MIN_COMPUTE_CAPABILITY,
  attachComputeCapabilities,
  findCudaIncompatibility,
  parseNvidiaSmiComputeCaps,
  partitionByCudaCompat,
} from '../../main/helpers/crash/cudaCompat';
import type { GpuInfo } from '../../types/addon';
import { assert, finish, test } from './testkit';

const PASCAL = 'GPU-abcdef01-1111-1111-1111-111111111111';
const AMPERE = 'GPU-22222222-2222-2222-2222-222222222222';
const MYSTERY = 'GPU-33333333-3333-3333-3333-333333333333';

function nvidia(
  name: string,
  uuid: string,
  computeCapability?: number,
): GpuInfo {
  return {
    name,
    vendor: 'nvidia',
    index: 0,
    uuid,
    ...(computeCapability === undefined ? {} : { computeCapability }),
  };
}

const GTX_1060 = nvidia('NVIDIA GeForce GTX 1060', PASCAL, 6.1);
const RTX_3060 = nvidia('NVIDIA GeForce RTX 3060', AMPERE, 8.6);
const UNKNOWN_CARD = nvidia('NVIDIA Some Card', MYSTERY);

async function main() {
  await test('13.0.2 minimum compute capability verified from build config is 7.5; unverified legacy packages are not in the table', () => {
    assert.equal(CUDA_PACKAGE_MIN_COMPUTE_CAPABILITY['13.0.2'], 7.5);
    for (const unverified of ['11.8.0', '12.2.0', '12.4.0', 'vulkan']) {
      assert.equal(
        CUDA_PACKAGE_MIN_COMPUTE_CAPABILITY[unverified],
        undefined,
        unverified,
      );
    }
  });

  await test('GTX 1060 (6.1) is judged incompatible with 13.0.2 package; description includes GPU name, compute capability, and requirement', () => {
    const result = findCudaIncompatibility('13.0.2', [GTX_1060]);
    assert.ok(result);
    assert.equal(result.minComputeCapability, 7.5);
    assert.equal(
      result.reason,
      'CUDA 13.0.2 addon needs compute capability >= 7.5; GPU: NVIDIA GeForce GTX 1060 (6.1)',
    );
  });

  await test('GPUs meeting minimum (7.5) or higher are unaffected', () => {
    for (const cap of [7.5, 8.0, 8.6, 8.9, 9.0, 10.0, 12.0]) {
      assert.equal(
        findCudaIncompatibility('13.0.2', [nvidia('X', PASCAL, cap)]),
        null,
        String(cap),
      );
    }
    assert.ok(findCudaIncompatibility('13.0.2', [nvidia('X', PASCAL, 7.4)]));
    assert.ok(findCudaIncompatibility('13.0.2', [nvidia('X', PASCAL, 7.0)]));
  });

  await test('Do not draw conclusions when compute capability is unknown: keep if any GPU has unknown compute capability', () => {
    assert.equal(findCudaIncompatibility('13.0.2', [UNKNOWN_CARD]), null);
    assert.equal(
      findCudaIncompatibility('13.0.2', [GTX_1060, UNKNOWN_CARD]),
      null,
    );
  });

  await test("Multiple GPUs: keep if at least one meets requirement (cannot tell which one will be used)", () => {
    assert.equal(findCudaIncompatibility('13.0.2', [GTX_1060, RTX_3060]), null);
  });

  await test('User selected GPU in settings: only check the selected one', () => {
    const gpus = [GTX_1060, RTX_3060];
    assert.ok(findCudaIncompatibility('13.0.2', gpus, PASCAL));
    assert.equal(findCudaIncompatibility('13.0.2', gpus, AMPERE), null);
    // UUID hex part is case-insensitive (GPU- prefix is fixed format)
    assert.ok(
      findCudaIncompatibility(
        '13.0.2',
        gpus,
        'GPU-ABCDEF01-1111-1111-1111-111111111111',
      ),
    );
  });

  await test('Selected GPU no longer exists or selected value is invalid: treat as unselected to avoid false rejection', () => {
    const gpus = [GTX_1060, RTX_3060];
    assert.equal(
      findCudaIncompatibility('13.0.2', gpus, 'GPU-gone-0000'),
      null,
    );
    assert.equal(findCudaIncompatibility('13.0.2', gpus, 'not a uuid'), null);
    assert.ok(findCudaIncompatibility('13.0.2', [GTX_1060], 'not a uuid'));
  });

  await test('No NVIDIA GPU, no variant, or unlisted variant: never mark incompatible', () => {
    assert.equal(findCudaIncompatibility('13.0.2', []), null);
    assert.equal(
      findCudaIncompatibility('13.0.2', [
        { name: 'AMD Radeon', vendor: 'amd', computeCapability: 1 },
      ]),
      null,
    );
    assert.equal(findCudaIncompatibility(null, [GTX_1060]), null);
    assert.equal(findCudaIncompatibility('12.4.0', [GTX_1060]), null);
    assert.equal(findCudaIncompatibility('11.8.0', [GTX_1060]), null);
  });

  await test('Parse nvidia-smi uuid,compute_cap: multiline, spaces, Windows newlines; skip [N/A] and malformed lines', () => {
    const caps = parseNvidiaSmiComputeCaps(
      [
        `${PASCAL}, 6.1`,
        `${AMPERE.toUpperCase()},8.6\r`,
        `${MYSTERY}, [N/A]`,
        'garbage line',
        '',
        `GPU-44444444-4444-4444-4444-444444444444, 12.0`,
      ].join('\n'),
    );
    assert.equal(caps.get(PASCAL.toLowerCase()), 6.1);
    assert.equal(caps.get(AMPERE.toLowerCase()), 8.6);
    assert.equal(caps.has(MYSTERY.toLowerCase()), false);
    assert.equal(caps.get('gpu-44444444-4444-4444-4444-444444444444'), 12);
    assert.equal(caps.size, 3);
  });

  await test('Error output and empty output from older drivers parse into empty map (all unknown)', () => {
    assert.equal(
      parseNvidiaSmiComputeCaps('Field "compute_cap" is not a valid field')
        .size,
      0,
    );
    assert.equal(parseNvidiaSmiComputeCaps('').size, 0);
  });

  await test('attachComputeCapabilities: match by UUID (case-insensitive), leave unmatched as unknown, do not mutate input objects', () => {
    const caps = new Map([[PASCAL.toLowerCase(), 6.1]]);
    const input = [
      nvidia('A', 'GPU-ABCDEF01-1111-1111-1111-111111111111'),
      nvidia('B', AMPERE),
      { name: 'No uuid', vendor: 'nvidia' as const },
    ];
    const out = attachComputeCapabilities(input, caps);
    assert.equal(out[0].computeCapability, 6.1);
    assert.equal(out[1].computeCapability, undefined);
    assert.equal(out[2].computeCapability, undefined);
    assert.equal(input[0].computeCapability, undefined);
  });

  await test('partitionByCudaCompat: only eliminate CUDA packages with insufficient compute capability; Vulkan, CPU, and custom are kept in original order', () => {
    const candidates = [
      { backend: 'custom', variant: null, tag: 'custom' },
      { backend: 'cuda', variant: '13.0.2', tag: 'cuda13' },
      { backend: 'cuda', variant: '12.4.0', tag: 'cuda12' },
      { backend: 'vulkan', variant: 'vulkan', tag: 'vulkan' },
      { backend: 'cpu', variant: null, tag: 'cpu' },
    ];
    const { kept, incompatible } = partitionByCudaCompat(candidates, [
      GTX_1060,
    ]);
    assert.deepEqual(
      kept.map((c) => c.tag),
      ['custom', 'cuda12', 'vulkan', 'cpu'],
    );
    assert.deepEqual(
      incompatible.map((i) => i.candidate.tag),
      ['cuda13'],
    );
    assert.match(incompatible[0].incompatibility.reason, /GTX 1060 \(6\.1\)/);
  });

  await test('partitionByCudaCompat: skip checks when GPU info is missing', () => {
    const candidates = [{ backend: 'cuda', variant: '13.0.2' }];
    const { kept, incompatible } = partitionByCudaCompat(candidates, []);
    assert.equal(kept.length, 1);
    assert.equal(incompatible.length, 0);
  });

  finish('cuda-compat');
}

void main();
