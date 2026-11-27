import {
  classifyExit,
  describeExit,
  formatNtStatus,
} from '../../main/helpers/crash/exitClassifier';
import { assert, finish, test } from './testkit';

// Exit code samples measured from PoC on windows-latest / ubuntu-24.04 / macOS arm64,
// and the two ways Electron reports NTSTATUS on Windows: child-process-gone uses a signed 32-bit integer,
// while utilityProcess's exit event sign-extends it into a 64-bit double (low bits are lost, see test case below).

async function main() {
  await test('Windows: signed and unsigned representations of NTSTATUS are equivalent', () => {
    assert.equal(formatNtStatus(-1073741795), '0xC000001D');
    assert.equal(formatNtStatus(0xc000001d), '0xC000001D');
    for (const exitCode of [-1073741795, 0xc000001d]) {
      const c = classifyExit({
        platform: 'win32',
        exitCode,
        reason: 'crashed',
      });
      assert.equal(c.kind, 'illegal-instruction');
      assert.equal(c.isIsa, true);
      assert.equal(c.isCrash, true);
      assert.equal(c.code, '0xC000001D');
      assert.equal(c.label, 'ILLEGAL_INSTRUCTION');
    }
  });

  await test('Windows: access violation, fast-fail, stack overflow, and heap corruption map to distinct kinds (not ISA issues)', () => {
    const cases: [number, string][] = [
      [-1073741819, 'access-violation'],
      [-1073740791, 'fast-fail'],
      [-1073741571, 'stack-overflow'],
      [-1073740940, 'heap-corruption'],
    ];
    for (const [exitCode, kind] of cases) {
      const c = classifyExit({
        platform: 'win32',
        exitCode,
        reason: 'crashed',
      });
      assert.equal(c.kind, kind, `exitCode ${exitCode}`);
      assert.equal(c.isIsa, false);
      assert.equal(c.isCrash, true);
    }
  });

  await test('Windows: 0xFFFF7003 when crashReporter is disabled is marked realCodeLost, not ISA', () => {
    // 0xFFFF7003 = 4294930435, reported as -36861 when signed 32-bit
    assert.equal((-36861 >>> 0).toString(16), 'ffff7003');
    for (const exitCode of [0xffff7003, -36861]) {
      const c = classifyExit({
        platform: 'win32',
        exitCode,
        reason: 'crashed',
      });
      assert.equal(c.kind, 'crashpad-lost-code');
      assert.equal(c.realCodeLost, true);
      assert.equal(c.isCrash, true);
      assert.equal(c.isIsa, false);
    }
  });

  await test('Windows: utilityProcess exit event loses low bits of crash code (2^64 - 2^30): recognized as crash without guessing specific exception', () => {
    // Measured on windows-latest + Electron 30.5.1: illegal instruction and access violation produce the same number.
    const measured = 18446744072635810000;
    assert.equal(measured, 2 ** 64 - 2 ** 30);
    for (const exitCode of [
      measured,
      2 ** 64 - 2048,
      2 ** 64 - 2 ** 30 + 2 ** 20,
    ]) {
      const c = classifyExit({ platform: 'win32', exitCode });
      assert.equal(c.kind, 'crash-unknown', `exitCode ${exitCode}`);
      assert.equal(c.isCrash, true);
      assert.equal(c.abnormal, true);
      assert.equal(c.isIsa, false, 'Low bits were lost, cannot be treated as an ISA issue');
      assert.equal(c.realCodeLost, true);
      assert.equal(c.label, 'NTSTATUS_ERROR');
      assert.equal(c.code, '~0xC0000000');
    }
    assert.equal(
      describeExit(classifyExit({ platform: 'win32', exitCode: measured })),
      'crash-unknown (NTSTATUS_ERROR ~0xC0000000)',
    );

    // Values below 0xC0000000 error severity, or not near 2^64 at all: handled as normal non-zero exit
    for (const exitCode of [
      2 ** 64 - 2 ** 31, // corresponds to 0x80000000, warning level
      2 ** 64 - 2 ** 30 - 4096, // corresponds to 0xBFFFF000, non-error level
      2 ** 64, // exact 2^64
      4294967296 + 5, // garbage value just past 32-bit range
      1e10,
    ]) {
      const c = classifyExit({ platform: 'win32', exitCode });
      assert.equal(c.kind, 'exit-nonzero', `exitCode ${exitCode}`);
      assert.equal(c.isCrash, false);
    }
    // Exact 32-bit values are unaffected
    assert.equal(
      classifyExit({ platform: 'win32', exitCode: -1073741795 }).kind,
      'illegal-instruction',
    );
  });

  await test('Windows: Node process.abort exits with _exit(134), classified as abort', () => {
    const c = classifyExit({ platform: 'win32', exitCode: 134 });
    assert.equal(c.kind, 'abort');
    assert.equal(c.label, 'NODE_ABORT');
  });

  await test('Windows: clean exit, non-zero exit, OOM, and external kill', () => {
    assert.equal(
      classifyExit({ platform: 'win32', exitCode: 0, reason: 'clean-exit' })
        .kind,
      'clean',
    );
    const nonzero = classifyExit({
      platform: 'win32',
      exitCode: 1,
      reason: 'abnormal-exit',
    });
    assert.equal(nonzero.kind, 'exit-nonzero');
    assert.equal(nonzero.isCrash, false);
    assert.equal(nonzero.abnormal, true);
    assert.equal(
      classifyExit({ platform: 'win32', reason: 'oom' }).kind,
      'oom',
    );
    const killed = classifyExit({
      platform: 'win32',
      exitCode: 0xc000013a,
      reason: 'killed',
    });
    assert.equal(killed.kind, 'killed');
    assert.equal(killed.isCrash, false);
  });

  await test('Processes killed by us are never classified as crashes regardless of exit code (macOS parent kill leaves garbage exit code)', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const c = classifyExit({ platform, exitCode: 4, killedByUs: true });
      assert.equal(c.kind, 'killed-by-us');
      assert.equal(c.isCrash, false);
      assert.equal(c.abnormal, false);
    }
  });

  await test('Linux: bare signal numbers', () => {
    const cases: [number, string, string][] = [
      [4, 'illegal-instruction', 'SIGILL'],
      [11, 'access-violation', 'SIGSEGV'],
      [7, 'access-violation', 'SIGBUS'],
      [6, 'abort', 'SIGABRT'],
      [8, 'arithmetic', 'SIGFPE'],
    ];
    for (const [exitCode, kind, signal] of cases) {
      const c = classifyExit({
        platform: 'linux',
        exitCode,
        reason: 'crashed',
      });
      assert.equal(c.kind, kind, signal);
      assert.equal(c.signal, signal);
      assert.equal(c.isCrash, true);
      assert.equal(c.isIsa, signal === 'SIGILL');
      assert.equal(c.core, undefined);
    }
  });

  await test('Linux: core dump produces raw wait status (bit 7) and still decodes the signal', () => {
    const abrt = classifyExit({
      platform: 'linux',
      exitCode: 134,
      reason: 'crashed',
    });
    assert.equal(abrt.signal, 'SIGABRT');
    assert.equal(abrt.core, true);
    const segv = classifyExit({
      platform: 'linux',
      exitCode: 139,
      reason: 'crashed',
    });
    assert.equal(segv.signal, 'SIGSEGV');
    assert.equal(segv.core, true);
    const ill = classifyExit({
      platform: 'linux',
      exitCode: 132,
      reason: 'crashed',
    });
    assert.equal(ill.signal, 'SIGILL');
    assert.equal(ill.isIsa, true);
  });

  await test('POSIX: killed does not count as crash; non-zero exit is not misread as signal', () => {
    const killed = classifyExit({
      platform: 'linux',
      exitCode: 9,
      reason: 'killed',
    });
    assert.equal(killed.kind, 'killed');
    assert.equal(killed.isCrash, false);
    // Chromium abnormal-exit means the process itself exited non-zero, not killed by a signal
    const exited = classifyExit({
      platform: 'linux',
      exitCode: 4,
      reason: 'abnormal-exit',
    });
    assert.equal(exited.kind, 'exit-nonzero');
    assert.equal(exited.isCrash, false);
    assert.equal(
      classifyExit({ platform: 'darwin', exitCode: 0, reason: 'clean-exit' })
        .kind,
      'clean',
    );
  });

  await test("POSIX: falls back to signal table when gone event is absent (no reason)", () => {
    const ill = classifyExit({ platform: 'linux', exitCode: 4 });
    assert.equal(ill.kind, 'illegal-instruction');
    assert.equal(ill.isIsa, true);
    const term = classifyExit({ platform: 'linux', exitCode: 15 });
    assert.equal(term.kind, 'killed');
    assert.equal(term.isCrash, false);
    const kill = classifyExit({ platform: 'linux', exitCode: 9 });
    assert.equal(kill.kind, 'killed'); // SIGKILL
    // 1 and 2 are both SIGHUP / SIGINT numbers and the most common exit codes (process.exit(1)), indistinguishable without reason;
    // treat as normal non-zero exit rather than misclassifying as "killed"
    for (const exitCode of [1, 2, 42]) {
      const c = classifyExit({ platform: 'linux', exitCode });
      assert.equal(c.kind, 'exit-nonzero', `exitCode ${exitCode}`);
      assert.equal(c.isCrash, false);
      assert.equal(c.abnormal, true);
    }
    // With explicit reason: killed, still decode as signal
    assert.equal(
      classifyExit({ platform: 'linux', exitCode: 1, reason: 'killed' }).label,
      'SIGHUP',
    );
  });

  await test('Linux and macOS have different meanings for signals 7 / 10', () => {
    assert.equal(
      classifyExit({ platform: 'linux', exitCode: 7, reason: 'crashed' })
        .signal,
      'SIGBUS',
    );
    assert.equal(
      classifyExit({ platform: 'darwin', exitCode: 7, reason: 'crashed' })
        .signal,
      'SIGEMT',
    );
    assert.equal(
      classifyExit({ platform: 'darwin', exitCode: 10, reason: 'crashed' })
        .signal,
      'SIGBUS',
    );
    assert.equal(
      classifyExit({ platform: 'darwin', exitCode: 4, reason: 'crashed' })
        .isIsa,
      true,
    );
  });

  await test('OOM, launch-failed, integrity-failure', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      assert.equal(classifyExit({ platform, reason: 'oom' }).kind, 'oom');
      assert.equal(
        classifyExit({ platform, reason: 'launch-failed' }).kind,
        'launch-failed',
      );
      assert.equal(
        classifyExit({ platform, reason: 'integrity-failure' }).kind,
        'integrity-failure',
      );
    }
  });

  await test('describeExit produces a human-readable description', () => {
    assert.equal(
      describeExit(
        classifyExit({
          platform: 'win32',
          exitCode: -1073741795,
          reason: 'crashed',
        }),
      ),
      'illegal-instruction (ILLEGAL_INSTRUCTION 0xC000001D)',
    );
    assert.equal(
      describeExit(
        classifyExit({ platform: 'linux', exitCode: 134, reason: 'crashed' }),
      ),
      'abort (SIGABRT core-dumped)',
    );
  });

  finish('exitClassifier');
}

main();
