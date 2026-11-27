import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  KEEP_SYSTEM_CORE_ENV,
  describeCoreDumpShrink,
  shrinkOwnCoreDump,
  writeCoreDumpFilter,
} from '../../main/helpers/crash/coreDump';
import { assert, finish, test } from './testkit';

/** Mock writer that records writeFile calls; throws fail on every call when provided. */
function fakeWriter(fail?: unknown) {
  const calls: Array<{ file: string; data: string }> = [];
  return {
    calls,
    writeFile: (file: string, data: string) => {
      calls.push({ file, data });
      if (fail !== undefined) throw fail;
    },
  };
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function main() {
  await test('Linux without opt-out env: writes 0 to process coredump_filter (once) and returns applied', () => {
    const w = fakeWriter();
    const result = shrinkOwnCoreDump({
      platform: 'linux',
      env: {},
      writeFile: w.writeFile,
    });
    assert.deepEqual(result, { status: 'applied' });
    assert.deepEqual(w.calls, [
      { file: '/proc/self/coredump_filter', data: '0' },
    ]);
  });

  await test('Windows and macOS: do nothing', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const w = fakeWriter();
      const result = shrinkOwnCoreDump({
        platform,
        env: {},
        writeFile: w.writeFile,
      });
      assert.deepEqual(result, { status: 'skipped', reason: 'not-linux' });
      assert.equal(w.calls.length, 0);
    }
  });

  await test(`${KEEP_SYSTEM_CORE_ENV}=true keeps system default: skips writing; other values do not disable shrinking`, () => {
    const off = fakeWriter();
    assert.deepEqual(
      shrinkOwnCoreDump({
        platform: 'linux',
        env: { [KEEP_SYSTEM_CORE_ENV]: 'true' },
        writeFile: off.writeFile,
      }),
      { status: 'skipped', reason: 'kept-by-env' },
    );
    assert.equal(off.calls.length, 0);

    // Consistent with other flags in the repo: only exact 'true' counts
    for (const value of ['false', '1', '', 'TRUE', undefined]) {
      const w = fakeWriter();
      const result = shrinkOwnCoreDump({
        platform: 'linux',
        env: { [KEEP_SYSTEM_CORE_ENV]: value },
        writeFile: w.writeFile,
      });
      assert.deepEqual(result, { status: 'applied' }, String(value));
      assert.equal(w.calls.length, 1, String(value));
    }
  });

  await test('Write failure: does not throw, returns failed with reason (errno code first, first line of message)', () => {
    const cases: Array<[unknown, string]> = [
      [errnoError('EACCES', 'EACCES: permission denied, open ...'), 'EACCES'],
      [errnoError('EROFS', 'read-only file system'), 'EROFS'],
      [new Error('first line\nsecond line'), 'first line'],
      [new Error(''), 'write failed'],
      ['plain string', 'plain string'],
      [undefined, 'write failed'],
      [null, 'write failed'],
    ];
    for (const [thrown, expected] of cases) {
      // In fakeWriter, fail === undefined means "do not throw", so use an explicit throwing function here
      const result = shrinkOwnCoreDump({
        platform: 'linux',
        env: {},
        writeFile: () => {
          throw thrown;
        },
      });
      assert.deepEqual(
        result,
        { status: 'failed', reason: expected },
        String(thrown),
      );
    }
  });

  await test('writeCoreDumpFilter: formats path from pid or self, always writes 0; returns null on success, reason on failure', () => {
    const w = fakeWriter();
    assert.equal(writeCoreDumpFilter(4242, w.writeFile), null);
    assert.equal(writeCoreDumpFilter('self', w.writeFile), null);
    assert.deepEqual(w.calls, [
      { file: '/proc/4242/coredump_filter', data: '0' },
      { file: '/proc/self/coredump_filter', data: '0' },
    ]);

    const failing = fakeWriter(errnoError('ESRCH', 'no such process'));
    assert.equal(writeCoreDumpFilter(4242, failing.writeFile), 'ESRCH');
  });

  await test('writeCoreDumpFilter default implementation: returns reason text instead of throwing when target does not exist', () => {
    // Process does not exist (or /proc does not exist at all): every platform should get a non-null reason
    const reason = writeCoreDumpFilter(0x7fffffff);
    assert.equal(typeof reason, 'string');
    assert.ok(reason && reason.length > 0);
  });

  await test('Startup log: applied and kept-by-env are info, failed is warning with reason, non-Linux logs nothing', () => {
    const applied = describeCoreDumpShrink({ status: 'applied' });
    assert.equal(applied?.level, 'info');
    assert.ok(applied?.message.includes('coredump_filter'));

    const kept = describeCoreDumpShrink({
      status: 'skipped',
      reason: 'kept-by-env',
    });
    assert.equal(kept?.level, 'info');
    assert.ok(kept?.message.includes(KEEP_SYSTEM_CORE_ENV));

    const failed = describeCoreDumpShrink({
      status: 'failed',
      reason: 'EACCES',
    });
    assert.equal(failed?.level, 'warning');
    assert.ok(failed?.message.includes('EACCES'));

    assert.equal(
      describeCoreDumpShrink({ status: 'skipped', reason: 'not-linux' }),
      null,
    );
  });

  if (process.platform === 'linux') {
    const filterOf = (target: number | 'self') =>
      parseInt(
        fs.readFileSync(`/proc/${target}/coredump_filter`, 'utf8').trim(),
        16,
      );
    const spawnIdleChild = async () => {
      const child = spawn(process.execPath, [
        '-e',
        'setInterval(() => {}, 1000)',
      ]);
      await new Promise((resolve) => child.once('spawn', resolve));
      return child;
    };

    await test("Linux host: writeCoreDumpFilter sets another process's coredump_filter to 0", async () => {
      const child = await spawnIdleChild();
      try {
        assert.equal(writeCoreDumpFilter(child.pid as number), null);
        assert.equal(filterOf(child.pid as number), 0);
      } finally {
        child.kill();
      }
    });

    await test('Linux host: after writing in this process, spawned child processes inherit coredump_filter=0', async () => {
      const original = fs
        .readFileSync('/proc/self/coredump_filter', 'utf8')
        .trim();
      const result = shrinkOwnCoreDump({ env: {} });
      if (result.status !== 'applied') {
        // Some restricted environments disallow writing /proc/self: logic is covered by the mock above; verify in real Electron smoke test
        console.log(
          `  (This host does not allow writing /proc/self/coredump_filter, skipping: ${JSON.stringify(result)})`,
        );
        return;
      }
      let child: Awaited<ReturnType<typeof spawnIdleChild>> | null = null;
      try {
        assert.equal(filterOf('self'), 0);
        child = await spawnIdleChild();
        assert.equal(filterOf(child.pid as number), 0, 'Child processes should inherit 0');
      } finally {
        child?.kill();
        // Restore original value to avoid affecting subsequent operations in this process
        fs.writeFileSync('/proc/self/coredump_filter', original);
      }
    });
  }

  finish('core-dump');
}

void main();
