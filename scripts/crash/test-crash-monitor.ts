import {
  createCrashMonitor,
  formatCrashEventForLog,
  type CrashLogLevel,
  type CrashMonitorOptions,
} from '../../main/helpers/crash/crashMonitor';
import type { CrashEvent } from '../../main/helpers/crash/crashEvents';
import { classifyExit } from '../../main/helpers/crash/exitClassifier';
import { assert, finish, test } from './testkit';

interface Harness {
  monitor: ReturnType<typeof createCrashMonitor>;
  events: CrashEvent[];
  logs: Array<{ message: string; level: CrashLogLevel }>;
  clock: { now: number };
}

function setup(overrides: Partial<CrashMonitorOptions> = {}): Harness {
  const events: CrashEvent[] = [];
  const logs: Harness['logs'] = [];
  const clock = { now: 1_000_000 };
  const monitor = createCrashMonitor({
    platform: 'win32',
    arch: 'x64',
    appVersion: '3.0.0-test',
    append: (e) => events.push(e),
    snapshotContext: () => [
      {
        engine: 'whisper-builtin',
        backend: 'Vulkan',
        model: 'ggml-base.bin',
        phase: 'transcribe',
        startedAt: 1,
      },
    ],
    redact: (text) => text.replace(/C:\\Users\\Alice/gi, '~'),
    now: () => clock.now,
    ...overrides,
  });
  monitor.setLogSink((message, level) => logs.push({ message, level }));
  return { monitor, events, logs, clock };
}

const ILLEGAL = -1073741795; // 0xC000001D the signed form of

async function main() {
  await test('utilityProcess illegal instruction: records classification, context, and version info; logged as error', () => {
    const { monitor, events, logs } = setup();
    // In reality: serviceName is Chromium's Mojo service name, while our fork name is passed in name
    const event = monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: ILLEGAL,
      serviceName: 'node.mojom.NodeService',
      name: 'sherpa-funasr',
    });
    assert.ok(event);
    assert.equal(events.length, 1);
    assert.equal(event.source, 'child-process-gone');
    assert.equal(event.processType, 'Utility');
    assert.equal(event.name, 'sherpa-funasr');
    assert.equal(event.serviceName, 'node.mojom.NodeService');
    assert.equal(event.classification?.kind, 'illegal-instruction');
    assert.equal(event.classification?.isIsa, true);
    assert.equal(event.exitCode, ILLEGAL);
    assert.equal(event.appVersion, '3.0.0-test');
    assert.equal(event.platform, 'win32');
    assert.deepEqual(event.context?.[0].model, 'ggml-base.bin');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'error');
    assert.ok(logs[0].message.includes('ILLEGAL_INSTRUCTION'));
    // The log displays the name we set first, with Chromium's service name in parentheses
    assert.ok(
      logs[0].message.includes(
        'Utility sherpa-funasr (node.mojom.NodeService)',
      ),
      logs[0].message,
    );
    assert.ok(
      logs[0].message.includes(
        'whisper-builtin/Vulkan/ggml-base.bin/transcribe',
      ),
    );
  });

  await test('Clean exit without logging', () => {
    const { monitor, events, logs } = setup();
    assert.equal(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'clean-exit',
        exitCode: 0,
      }),
      null,
    );
    assert.equal(
      monitor.onRenderProcessGone({ reason: 'clean-exit', exitCode: 0 }),
      null,
    );
    assert.equal(events.length + logs.length, 0);
  });

  await test('killed externally: recorded as warning only; same for abnormal non-zero exit', () => {
    const { monitor, events, logs } = setup({ platform: 'linux' });
    monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'killed',
      exitCode: 9,
    });
    monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'abnormal-exit',
      exitCode: 1,
    });
    assert.equal(events.length, 2);
    assert.deepEqual(
      logs.map((l) => l.level),
      ['warning', 'warning'],
    );
    assert.equal(events[0].classification?.isCrash, false);
  });

  await test('After app confirms shutdown: no longer record "killed", but still record crashes', () => {
    const { monitor, events } = setup({ platform: 'linux' });
    monitor.markShuttingDown();
    assert.equal(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'killed',
        exitCode: 9,
      }),
      null,
    );
    const crashed = monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: 11,
    });
    assert.ok(crashed);
    assert.equal(events.length, 1);
    assert.equal(crashed.classification?.signal, 'SIGSEGV');
  });

  await test('Renderer process: crash and OOM recorded as Renderer; reason and exit code preserved', () => {
    const { monitor, events, logs } = setup();
    monitor.onRenderProcessGone({ reason: 'crashed', exitCode: -1073741819 });
    monitor.onRenderProcessGone({ reason: 'oom', exitCode: 0 });
    assert.equal(events.length, 2);
    assert.equal(events[0].processType, 'Renderer');
    assert.equal(events[0].classification?.kind, 'access-violation');
    assert.equal(events[1].classification?.kind, 'oom');
    assert.deepEqual(
      logs.map((l) => l.level),
      ['error', 'error'],
    );
  });

  await test('0xFFFF7003 without crashReporter enabled is also recorded, indicating the real exit code was lost', () => {
    const { monitor, events } = setup();
    monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: 0xffff7003,
    });
    assert.equal(events[0].classification?.kind, 'crashpad-lost-code');
    assert.equal(events[0].classification?.realCodeLost, true);
  });

  await test('Uncaught exception: message and stack redacted and truncated; source recorded in detail', () => {
    const { monitor, events, logs } = setup();
    const error = new Error('cannot open C:\\Users\\Alice\\video.mp4');
    error.stack =
      'Error: cannot open C:\\Users\\Alice\\video.mp4\n' +
      Array.from(
        { length: 20 },
        (_, i) => `    at fn${i} (C:\\Users\\Alice\\app.js:${i}:1)`,
      ).join('\n');
    const event = monitor.onUncaughtException(error, 'uncaughtException');
    assert.ok(event);
    assert.equal(event.source, 'uncaught-exception');
    assert.equal(event.errorName, 'Error');
    assert.ok(event.message?.includes('~\\video.mp4'));
    assert.ok(!event.message?.includes('Alice'));
    assert.ok(!event.stack?.includes('Alice'));
    assert.equal(event.stack?.split('\n').length, 8);
    assert.equal(event.detail, 'uncaughtException');
    assert.equal(logs[0].level, 'error');
    assert.ok(!logs[0].message.includes('Alice'));
  });

  await test('Uncaught exception: handles non-Error values and extremely long messages', () => {
    const { monitor } = setup();
    const a = monitor.onUncaughtException('plain string', 'unhandledRejection');
    assert.equal(a?.errorName, 'NonErrorThrown');
    assert.equal(a?.message, 'plain string');
    const b = monitor.onUncaughtException(new Error('x'.repeat(5000)));
    assert.ok((b?.message?.length ?? 0) <= 501);
  });

  await test('Same exception thrown repeatedly within 10 seconds is recorded once, then recorded again later; total count is capped', () => {
    const { monitor, events, clock } = setup();
    const make = () => new Error('same failure');
    assert.ok(monitor.onUncaughtException(make()));
    clock.now += 5_000;
    assert.equal(monitor.onUncaughtException(make()), null);
    clock.now += 6_000;
    assert.ok(monitor.onUncaughtException(make()));
    assert.equal(events.length, 2);

    // Different exceptions are most remembered 50 Article
    for (let i = 0; i < 100; i++)
      monitor.onUncaughtException(new Error(`distinct ${i}`));
    assert.equal(
      events.filter((e) => e.source === 'uncaught-exception').length,
      50,
    );
  });

  await test('Capped at 200 events in a single run to prevent abnormal loop writes from filling disk', () => {
    const { monitor, events } = setup();
    for (let i = 0; i < 300; i++) {
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'crashed',
        exitCode: ILLEGAL,
      });
    }
    assert.equal(events.length, 200);
  });

  await test('Logs before log channel is connected are buffered and flushed in order on connect; buffer is capped', () => {
    const logs: Array<{ message: string; level: CrashLogLevel }> = [];
    const monitor = createCrashMonitor({
      platform: 'win32',
      arch: 'x64',
      appVersion: 'x',
      append: () => undefined,
      snapshotContext: () => [],
    });
    for (let i = 0; i < 60; i++) {
      monitor.onChildProcessGone({
        type: 'GPU',
        reason: 'crashed',
        exitCode: 0xc0000005 | 0,
        name: `p${i}`,
      });
    }
    monitor.setLogSink((message, level) => logs.push({ message, level }));
    assert.equal(logs.length, 50);
    assert.ok(logs[0].message.includes('p10'));
    assert.ok(logs[49].message.includes('p59'));
    // Output directly after access
    monitor.onChildProcessGone({
      type: 'GPU',
      reason: 'crashed',
      exitCode: 0xc0000005 | 0,
      name: 'late',
    });
    assert.ok(logs[50].message.includes('late'));
  });

  await test('Monitor itself never throws: failed append, failed context snapshot, and failed logging are swallowed', () => {
    const monitor = createCrashMonitor({
      platform: 'win32',
      arch: 'x64',
      appVersion: 'x',
      append: () => {
        throw new Error('disk full');
      },
      snapshotContext: () => {
        throw new Error('no context');
      },
    });
    monitor.setLogSink(() => {
      throw new Error('log failed');
    });
    const event = monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: ILLEGAL,
    });
    assert.ok(event);
    assert.equal(event.context, undefined);
    assert.doesNotThrow(() => monitor.onUncaughtException(new Error('x')));
    assert.doesNotThrow(() =>
      monitor.onRenderProcessGone({ reason: 'crashed', exitCode: 1 }),
    );
  });

  await test('Log text is single-line without curly braces (log redactor treats curly braces as JSON)', () => {
    const { monitor, events } = setup();
    monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: ILLEGAL,
      serviceName: 's',
    });
    monitor.onUncaughtException(new Error('a {b} c'), 'uncaughtException');
    for (const event of events) {
      const line = formatCrashEventForLog(event);
      assert.ok(!line.includes('\n'));
      if (event.source === 'child-process-gone') {
        assert.ok(!/[{}]/.test(line), line);
      }
    }
  });

  await test('Worker exits abnormally: records event with stderr tail, written to crash log only (not app log)', () => {
    const { monitor, events, logs } = setup();
    const stderr = Array.from(
      { length: 40 },
      (_, i) => `line ${i} C:\\Users\\Alice\\x`,
    ).join('\n');
    const event = monitor.onUtilityExit({
      name: 'smartsub-tts-worker',
      exitCode: ILLEGAL,
      classification: classifyExit({ platform: 'win32', exitCode: ILLEGAL }),
      stderrTail: stderr,
    });
    assert.ok(event);
    assert.equal(events.length, 1);
    assert.equal(event.source, 'utility-exit');
    assert.equal(event.name, 'smartsub-tts-worker');
    assert.equal(event.classification?.isIsa, true);
    assert.equal(logs.length, 0);
    // Only keep the last 20 lines, with paths redacted
    const lines = (event.detail ?? '').split('\n');
    assert.equal(lines.length, 20);
    assert.equal(lines[19], 'line 39 ~\\x');
    assert.ok(!event.detail?.includes('Alice'));
  });

  await test('Worker exit: processes killed by us are not recorded; during shutdown only crashes are recorded', () => {
    const { monitor, events } = setup({ platform: 'linux' });
    assert.equal(
      monitor.onUtilityExit({
        name: 'w',
        exitCode: 15,
        classification: classifyExit({
          platform: 'linux',
          exitCode: 15,
          killedByUs: true,
        }),
      }),
      null,
    );
    monitor.markShuttingDown();
    assert.equal(
      monitor.onUtilityExit({
        name: 'w',
        exitCode: 1,
        classification: classifyExit({ platform: 'linux', exitCode: 1 }),
      }),
      null,
    );
    assert.ok(
      monitor.onUtilityExit({
        name: 'w',
        exitCode: 11,
        classification: classifyExit({ platform: 'linux', exitCode: 11 }),
      }),
    );
    assert.equal(events.length, 1);
  });

  await test('Expected kill registration: cancels one "killed" event for the same name without affecting others', () => {
    const { monitor, events, clock } = setup({ platform: 'linux' });
    monitor.expectKill('smartsub-tts-worker');
    // Registered "killed" is canceled once
    assert.equal(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'killed',
        exitCode: 15,
        name: 'smartsub-tts-worker',
      }),
      null,
    );
    // One registration can only be offset once
    assert.ok(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'killed',
        exitCode: 15,
        name: 'smartsub-tts-worker',
      }),
    );
    // Other names are not affected
    monitor.expectKill('a');
    assert.ok(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'killed',
        exitCode: 15,
        name: 'b',
      }),
    );
    // Even if registered, real crashes are still recorded
    monitor.expectKill('smartsub-tts-worker');
    const crashed = monitor.onChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: 11,
      name: 'smartsub-tts-worker',
    });
    assert.ok(crashed);
    assert.equal(events.length, 3);
    // Registration expires after 10 seconds (process did not produce an event)
    monitor.expectKill('late');
    clock.now += 11_000;
    assert.ok(
      monitor.onChildProcessGone({
        type: 'Utility',
        reason: 'killed',
        exitCode: 15,
        name: 'late',
      }),
    );
  });

  finish('crashMonitor');
}

main();
