import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  UtilityHost,
  buildSherpaWorkerEnv,
  describeHostExit,
  resetUtilityHostStateForTest,
  type HostExitInfo,
  type HostLogLevel,
  type SpawnHostOptions,
  type UtilityExitRecord,
} from '../../main/helpers/crash/utilityHost';
import { assert, finish, test } from './testkit';

/** Fake utilityProcess: implements only the parts used by UtilityHost. */
class FakeProc extends EventEmitter {
  pid: number | undefined = 4242;
  stderr = new PassThrough();
  posted: unknown[] = [];
  killCalls = 0;
  throwOnKill = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  kill() {
    this.killCalls++;
    if (this.throwOnKill) throw new Error('already dead');
    return true;
  }
}

interface Harness {
  host: UtilityHost;
  proc: FakeProc;
  logs: Array<{ message: string; level: HostLogLevel }>;
  records: UtilityExitRecord[];
  kills: string[];
  limitCalls: number[];
  /** Call sequence of coredump_filter and prlimit, e.g. ['filter:4242', 'limit:4242'] */
  coreSteps: string[];
  forkArgs: { file: string; args: string[]; options: any } | null;
  exits: HostExitInfo[];
  order: string[];
}

/**
 * filterResult: result of the coredump_filter step (null = success, string = failure reason, Error = throw directly).
 */
function setup(
  overrides: Partial<SpawnHostOptions> = {},
  platform: NodeJS.Platform = 'linux',
  limitResult: string | null = null,
  filterResult: string | null | Error = null,
): Harness {
  const proc = new FakeProc();
  const logs: Harness['logs'] = [];
  const records: UtilityExitRecord[] = [];
  const kills: string[] = [];
  const limitCalls: number[] = [];
  const coreSteps: string[] = [];
  const exits: HostExitInfo[] = [];
  const order: string[] = [];
  const harness = { forkArgs: null } as Harness;
  const host = new UtilityHost({
    workerFile: '/app/worker.js',
    serviceName: 'smartsub-test-worker',
    logLabel: 'test worker',
    env: { A: '1' },
    log: (message, level) => logs.push({ message, level }),
    recordExit: (record) => {
      order.push('record');
      records.push(record);
    },
    expectKill: (name) => kills.push(name),
    deps: {
      fork: (file, args, options) => {
        harness.forkArgs = { file, args, options };
        return proc as any;
      },
      platform,
      shrinkCoreDump: (pid) => {
        coreSteps.push(`filter:${pid}`);
        if (filterResult instanceof Error) throw filterResult;
        return filterResult;
      },
      limitCore: async (pid) => {
        coreSteps.push(`limit:${pid}`);
        limitCalls.push(pid);
        return limitResult;
      },
    },
    ...overrides,
  });
  host.onExit((info) => {
    order.push('listener');
    exits.push(info);
  });
  return Object.assign(harness, {
    host,
    proc,
    logs,
    records,
    kills,
    limitCalls,
    coreSteps,
    exits,
    order,
  });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function main() {
  await test('sherpa worker env: prepend native library dir to PATH and LD_LIBRARY_PATH, keep the rest', () => {
    const env = buildSherpaWorkerEnv(
      '/lib/sherpa',
      { PATH: '/usr/bin', LD_LIBRARY_PATH: '/old', KEEP: 'x' },
      ':',
    );
    assert.equal(env.SHERPA_ONNX_LIB_DIR, '/lib/sherpa');
    assert.equal(env.PATH, '/lib/sherpa:/usr/bin');
    assert.equal(env.LD_LIBRARY_PATH, '/lib/sherpa:/old');
    assert.equal(env.KEEP, 'x');
    // Matches the original behavior across three call sites when vars are missing: "dir + separator + empty string"
    const bare = buildSherpaWorkerEnv('C:\\sherpa', {}, ';');
    assert.equal(bare.PATH, 'C:\\sherpa;');
    assert.equal(bare.LD_LIBRARY_PATH, 'C:\\sherpa;');
  });

  await test('fork options: serviceName, stdio pipe, env, and script path passed through as-is', () => {
    const h = setup();
    assert.equal(h.forkArgs?.file, '/app/worker.js');
    assert.deepEqual(h.forkArgs?.args, []);
    assert.equal(h.forkArgs?.options.serviceName, 'smartsub-test-worker');
    assert.equal(h.forkArgs?.options.stdio, 'pipe');
    assert.deepEqual(h.forkArgs?.options.env, { A: '1' });
  });

  await test('stderr: log warning per chunk (preserving original text), skip blank chunks', async () => {
    const h = setup();
    h.proc.stderr.write('onnxruntime: bad model\n');
    h.proc.stderr.write('   \n');
    await tick();
    assert.deepEqual(h.logs, [
      {
        message: 'test worker stderr: onnxruntime: bad model',
        level: 'warning',
      },
    ]);
  });

  await test('stderr: onStderrLine invokes per line (joins across chunks, handles CRLF, ignores empty lines), full chunk logging unchanged', async () => {
    const lines: string[] = [];
    const h = setup({ onStderrLine: (line) => lines.push(line) });
    h.proc.stderr.write('first\nsecond ');
    await tick();
    assert.deepEqual(lines, ['first']); // Leave the half line without a newline ending first.
    h.proc.stderr.write('half\r\n\r\n  third  \n');
    await tick();
    assert.deepEqual(lines, ['first', 'second half', 'third']);
    assert.deepEqual(
      h.logs.map((log) => log.message),
      [
        'test worker stderr: first\nsecond',
        'test worker stderr: half\r\n\r\n  third',
      ],
    );
  });

  await test('stderr: trailing line without newline is flushed on exit', async () => {
    const lines: string[] = [];
    const h = setup({ onStderrLine: (line) => lines.push(line) });
    h.proc.stderr.write('complete line\nlast words without newline');
    await tick();
    assert.deepEqual(lines, ['complete line']);
    h.proc.emit('exit', 0);
    assert.deepEqual(lines, ['complete line', 'last words without newline']);
  });

  await test('stderr: error thrown in onStderrLine does not break logging, tail capture, or exit handling', async () => {
    const h = setup({
      onStderrLine: () => {
        throw new Error('listener bug');
      },
    });
    h.proc.stderr.write('boom\n');
    await tick();
    assert.equal(h.logs.length, 1);
    h.proc.emit('exit', 11);
    assert.ok(h.records[0].stderrTail?.includes('boom'));
    assert.equal(h.exits.length, 1);
  });

  await test('stderr: long output without newlines does not buffer unboundedly (flushed as one line past limit)', async () => {
    const lines: string[] = [];
    const h = setup({ onStderrLine: (line) => lines.push(line) });
    h.proc.stderr.write('x'.repeat(20_000));
    await tick();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].length, 20_000);
    h.proc.stderr.write('tail\n');
    await tick();
    assert.deepEqual(lines.slice(1), ['tail']);
  });

  await test('Abnormal exit: record first (with stderr tail and classification), then notify host', async () => {
    const h = setup();
    h.proc.stderr.write('last words before crash');
    await tick();
    h.proc.emit('exit', 11); // Linux: exit code is signal number, 11 = SIGSEGV
    assert.deepEqual(h.order, ['record', 'listener']);
    assert.equal(h.records.length, 1);
    assert.equal(h.records[0].name, 'smartsub-test-worker');
    assert.equal(h.records[0].exitCode, 11);
    assert.equal(h.records[0].classification.kind, 'access-violation');
    assert.ok(h.records[0].stderrTail?.includes('last words before crash'));
    assert.equal(h.exits[0].code, 11);
    assert.equal(h.exits[0].killedByUs, false);
    assert.equal(h.exits[0].classification.isCrash, true);
    assert.equal(
      describeHostExit(h.exits[0]),
      'access-violation (SIGSEGV), code 11',
    );
  });

  await test('Illegal instruction (Windows NTSTATUS) classified as ISA issue', () => {
    const h = setup({}, 'win32');
    h.proc.emit('exit', -1073741795);
    assert.equal(h.exits[0].classification.isIsa, true);
    assert.equal(h.records[0].classification.kind, 'illegal-instruction');
  });

  await test('Windows: exit event crash code with lost low bits (observed 18446744072635810000 on windows-latest): marked as crash, not ISA issue', () => {
    const h = setup({}, 'win32');
    h.proc.stderr.write('about to crash');
    h.proc.emit('exit', 18446744072635810000);
    assert.equal(h.exits[0].classification.isCrash, true);
    assert.equal(h.exits[0].classification.isIsa, false);
    assert.equal(h.exits[0].classification.realCodeLost, true);
    assert.equal(h.records.length, 1);
    assert.equal(h.records[0].classification.kind, 'crash-unknown');
    assert.equal(
      describeHostExit(h.exits[0]),
      'crash-unknown (NTSTATUS_ERROR ~0xC0000000), code 18446744072635810000',
    );
  });

  await test('Normal exit does not record crash, but still notifies host', () => {
    const h = setup();
    h.proc.emit('exit', 0);
    assert.equal(h.records.length, 0);
    assert.equal(h.exits.length, 1);
    assert.equal(h.exits[0].classification.kind, 'clean');
  });

  await test('Non-zero exit (non-crash) is recorded as exit-nonzero', () => {
    const h = setup();
    h.proc.emit('exit', 1);
    assert.equal(h.records.length, 1);
    assert.equal(h.records[0].classification.kind, 'exit-nonzero');
    assert.equal(h.records[0].classification.isCrash, false);
  });

  await test('Intentional kill: register expected kill before killing; subsequent garbage exit code not treated as failure or recorded', () => {
    const h = setup();
    h.host.kill();
    assert.deepEqual(h.kills, ['smartsub-test-worker']);
    assert.equal(h.proc.killCalls, 1);
    h.proc.emit('exit', 0x6b0e7680); // garbage exit value on signal termination (see per-host comments)
    assert.equal(h.exits[0].killedByUs, true);
    assert.equal(h.exits[0].classification.kind, 'killed-by-us');
    assert.equal(h.records.length, 0);
  });

  await test('kill when process already exited (proc.kill throws) does not propagate', () => {
    const h = setup();
    h.proc.throwOnKill = true;
    assert.doesNotThrow(() => h.host.kill());
    assert.deepEqual(h.kills, ['smartsub-test-worker']);
  });

  await test('it does not affect the host\'s own exit handling even if the disk or registration fails', () => {
    const h = setup({
      recordExit: () => {
        throw new Error('disk full');
      },
      expectKill: () => {
        throw new Error('monitor gone');
      },
    });
    assert.doesNotThrow(() => h.host.kill());
    h.proc.emit('exit', 11);
    assert.equal(h.exits.length, 1);
  });

  await test('Forward messages as-is: postMessage and onMessage', () => {
    const h = setup();
    const received: unknown[] = [];
    h.host.onMessage((m) => received.push(m));
    h.proc.emit('message', { type: 'ready' });
    h.host.postMessage({ type: 'load' });
    assert.deepEqual(received, [{ type: 'ready' }]);
    assert.deepEqual(h.proc.posted, [{ type: 'load' }]);
  });

  await test('Linux: shrink child core on spawn (write coredump_filter synchronously first, then prlimit); skipped on other platforms or missing pid', async () => {
    const linux = setup({}, 'linux');
    linux.proc.emit('spawn');
    // Sync step runs inside spawn handler without awaiting async; prlimit starts immediately after
    assert.deepEqual(linux.coreSteps, ['filter:4242', 'limit:4242']);
    await tick();
    assert.deepEqual(linux.limitCalls, [4242]);

    for (const platform of ['win32', 'darwin'] as const) {
      const other = setup({}, platform);
      other.proc.emit('spawn');
      await tick();
      assert.deepEqual(other.coreSteps, []);
    }

    const noPid = setup({}, 'linux');
    noPid.proc.pid = undefined;
    noPid.proc.emit('spawn');
    await tick();
    assert.deepEqual(noPid.coreSteps, []);
  });

  await test('coredump_filter step throws: does not propagate, prlimit still runs', async () => {
    resetUtilityHostStateForTest();
    const h = setup({}, 'linux', null, new Error('EPERM: denied'));
    assert.doesNotThrow(() => h.proc.emit('spawn'));
    await tick();
    assert.deepEqual(h.coreSteps, ['filter:4242', 'limit:4242']);
    // prlimit succeeded, so no warning logged
    assert.equal(h.logs.length, 0);
  });

  await test('Only one layer fails (no prlimit or coredump_filter unwritable): no warning when the other layer succeeds', async () => {
    resetUtilityHostStateForTest();
    const noPrlimit = setup({}, 'linux', 'spawn prlimit ENOENT', null);
    noPrlimit.proc.emit('spawn');
    await tick();
    assert.equal(noPrlimit.logs.length, 0);

    const noFilter = setup({}, 'linux', null, 'EACCES');
    noFilter.proc.emit('spawn');
    await tick();
    assert.equal(noFilter.logs.length, 0);
  });

  await test('Both layers unavailable: warn only once per app lifetime (with both reasons), subsequent processes unaffected', async () => {
    resetUtilityHostStateForTest();
    const first = setup({}, 'linux', 'spawn prlimit ENOENT', 'EACCES');
    first.proc.emit('spawn');
    await tick();
    const warnings = first.logs.filter((l) =>
      l.message.includes('RLIMIT_CORE'),
    );
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].level, 'warning');
    assert.ok(warnings[0].message.includes('ENOENT'));
    assert.ok(warnings[0].message.includes('EACCES'));

    const second = setup({}, 'linux', 'spawn prlimit ENOENT', 'EACCES');
    second.proc.emit('spawn');
    await tick();
    assert.equal(
      second.logs.filter((l) => l.message.includes('RLIMIT_CORE')).length,
      0,
    );
    // After prompting, the host still works as usual.
    second.proc.emit('exit', 11);
    assert.equal(second.exits.length, 1);

    // No prompt will appear when both layers are successful.
    resetUtilityHostStateForTest();
    const ok = setup({}, 'linux', null, null);
    ok.proc.emit('spawn');
    await tick();
    assert.equal(ok.logs.length, 0);
  });

  finish('utilityHost');
}

main();
