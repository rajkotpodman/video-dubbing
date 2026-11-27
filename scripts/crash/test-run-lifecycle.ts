import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  beginRun,
  dismissPreviousRunNotice,
  getPreviousRunAssessment,
  getPreviousRunNotice,
  getRunStateStore,
  markCleanExit,
  resetRunLifecycleForTests,
  type BeginRunOptions,
} from '../../main/helpers/crash/runLifecycle';
import { readCrashEvents } from '../../main/helpers/crash/crashEvents';
import { readRunState } from '../../main/helpers/crash/runState';
import { buildMinidump } from './minidumpFixture';
import { assert, finish, test } from './testkit';

interface Sandbox {
  dir: string;
  options: BeginRunOptions;
  logs: Array<{ message: string; level: string }>;
  clock: { now: number };
}

function withSandbox<T>(run: (box: Sandbox) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-run-life-'));
  resetRunLifecycleForTests();
  const logs: Sandbox['logs'] = [];
  const clock = { now: 1_000_000 };
  const box: Sandbox = {
    dir,
    logs,
    clock,
    options: {
      stateFile: path.join(dir, 'crash-state.json'),
      dumpsDir: path.join(dir, 'crash-dumps'),
      eventsFile: path.join(dir, 'logs', 'crash-events.jsonl'),
      appVersion: '2.2.0',
      platform: 'win32',
      arch: 'x64',
      log: (message, level) => logs.push({ message, level: String(level) }),
      now: () => clock.now,
    },
  };
  try {
    return run(box);
  } finally {
    resetRunLifecycleForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Write a minimal structurally valid minidump in the dumps directory with mtime set to the given timestamp. */
function dropDump(box: Sandbox, mtimeMs: number, code = 0xc000001d): void {
  const file = path.join(box.options.dumpsDir, 'reports', `${mtimeMs}.dmp`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    buildMinidump({
      os: 'windows',
      cpu: { family: 6, model: 58, stepping: 9 },
      modules: [
        { name: 'C:\\app\\addon.vulkan.node', base: 0x1000n, size: 0x1000 },
      ],
      exception: { code, address: 0x1800n },
    }),
  );
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

async function main() {
  await test('First start: no previous run record, no prompt; state file written with cleanExit=false', () =>
    withSandbox((box) => {
      const assessment = beginRun(box.options);
      assert.equal(assessment?.status, 'unknown');
      assert.equal(getPreviousRunNotice(), null);
      assert.deepEqual(box.logs, []);
      assert.equal(readRunState(box.options.stateFile)?.cleanExit, false);
      assert.equal(readRunState(box.options.stateFile)?.appVersion, '2.2.0');
    }));

  await test('Normal exit and restart: no prompt, no log, no previous-run event', () =>
    withSandbox((box) => {
      beginRun(box.options);
      markCleanExit();
      assert.equal(readRunState(box.options.stateFile)?.cleanExit, true);

      box.clock.now += 60_000;
      const assessment = beginRun(box.options);
      assert.equal(assessment?.status, 'clean');
      assert.equal(getPreviousRunNotice(), null);
      assert.deepEqual(box.logs, []);
      assert.deepEqual(readCrashEvents(box.options.eventsFile), []);
    }));

  await test('Restart after crash: prompt only when there is a new dump and write a previous-run event; prompt once', () =>
    withSandbox((box) => {
      beginRun(box.options); // previous run: startedAt = 1_000_000, crashed without markCleanExit
      dropDump(box, 1_000_000 + 30_000);

      box.clock.now += 120_000;
      const assessment = beginRun(box.options);
      assert.equal(assessment?.status, 'abnormal');
      const notice = getPreviousRunNotice();
      assert.equal(notice?.kind, 'illegal-instruction');
      assert.equal(notice?.faultModule, 'addon.vulkan.node');
      assert.deepEqual(notice?.evidence, ['dump']);
      assert.equal(box.logs.length, 1);
      assert.equal(box.logs[0].level, 'warning');

      const events = readCrashEvents(box.options.eventsFile);
      assert.equal(events.length, 1);
      assert.equal(events[0].source, 'previous-run');
      assert.equal(events[0].classification?.isIsa, true);

      // Dismissing clears the prompt; on the next startup this dump is older than "last boot" and will not repeat
      dismissPreviousRunNotice();
      assert.equal(getPreviousRunNotice(), null);
      box.logs.length = 0;
      box.clock.now += 120_000;
      resetRunLifecycleForTests();
      beginRun(box.options);
      assert.equal(getPreviousRunNotice(), null);
      assert.equal(readCrashEvents(box.options.eventsFile).length, 1);
    }));

  await test('Abnormal exit with no evidence: single info log only, no prompt, no events', () =>
    withSandbox((box) => {
      beginRun(box.options);
      box.clock.now += 60_000;
      const assessment = beginRun(box.options);
      assert.equal(assessment?.status, 'abnormal');
      assert.equal(getPreviousRunNotice(), null);
      assert.equal(box.logs.length, 1);
      assert.equal(box.logs[0].level, 'info');
      assert.deepEqual(readCrashEvents(box.options.eventsFile), []);
    }));

  await test('In-flight markers as evidence: markers remain in file after crash; next startup prompts with engine info', () =>
    withSandbox((box) => {
      beginRun(box.options);
      getRunStateStore()?.update((state) => {
        state.inFlight.push({
          callId: 'x',
          engine: 'whisper-builtin',
          backend: 'cuda 12.4.0',
          startedAt: box.clock.now + 5,
        });
      });
      box.clock.now += 60_000;
      beginRun(box.options);
      const notice = getPreviousRunNotice();
      assert.deepEqual(notice?.evidence, ['in-flight']);
      assert.equal(notice?.engine, 'whisper-builtin');
      assert.equal(notice?.backend, 'cuda 12.4.0');
      // The new run will not inherit the old tags
      assert.deepEqual(readRunState(box.options.stateFile)?.inFlight, []);
      assert.equal(getPreviousRunAssessment()?.inFlight.length, 1);
    }));

  await test('The dumps left by earlier crashes will not be considered as evidence for this time', () =>
    withSandbox((box) => {
      dropDump(box, 500_000); // much earlier than the "last boot" below
      beginRun(box.options);
      box.clock.now += 60_000;
      beginRun(box.options);
      assert.equal(getPreviousRunNotice(), null);
    }));

  await test('Calling markCleanExit before beginRun (e.g., second instance) does not throw or create files', () =>
    withSandbox((box) => {
      assert.doesNotThrow(() => markCleanExit());
      assert.equal(fs.existsSync(box.options.stateFile), false);
    }));

  await test('beginRun does not throw when paths are unavailable; app starts normally', () =>
    withSandbox((box) => {
      const blocker = path.join(box.dir, 'blocker');
      fs.writeFileSync(blocker, 'x');
      const origError = console.error;
      console.error = () => {};
      try {
        assert.doesNotThrow(() =>
          beginRun({
            ...box.options,
            stateFile: path.join(blocker, 'crash-state.json'),
            dumpsDir: path.join(blocker, 'dumps'),
            eventsFile: path.join(blocker, 'events.jsonl'),
          }),
        );
        assert.equal(getPreviousRunNotice(), null);
      } finally {
        console.error = origError;
      }
    }));

  finish('run-lifecycle');
}

main();
