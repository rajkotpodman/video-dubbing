import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EVENTS_RETENTION_MS,
  appendCrashEvent,
  createPathRedactor,
  pruneCrashEvents,
  readCrashEvents,
  rotatedFileOf,
  type CrashEvent,
} from '../../main/helpers/crash/crashEvents';
import { assert, finish, test } from './testkit';

const DAY = 24 * 60 * 60 * 1000;

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-crash-events-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function event(ts: number, extra: Partial<CrashEvent> = {}): CrashEvent {
  return { ts, source: 'child-process-gone', ...extra };
}

async function main() {
  await test('Append and read round trip; automatically create directory if it does not exist', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'logs', 'crash-events.jsonl');
      assert.equal(
        appendCrashEvent(file, event(1000, { reason: 'crashed' })),
        true,
      );
      assert.equal(
        appendCrashEvent(file, event(2000, { reason: 'oom' })),
        true,
      );
      const events = readCrashEvents(file);
      assert.deepEqual(
        events.map((e) => e.reason),
        ['crashed', 'oom'],
      );
      // Each event occupies one line
      assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    }));

  await test('read: sinceTs and limit; returns empty array if file does not exist', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      assert.deepEqual(readCrashEvents(file), []);
      for (const ts of [10, 20, 30, 40]) appendCrashEvent(file, event(ts));
      assert.deepEqual(
        readCrashEvents(file, { sinceTs: 30 }).map((e) => e.ts),
        [30, 40],
      );
      assert.deepEqual(
        readCrashEvents(file, { limit: 2 }).map((e) => e.ts),
        [30, 40],
      );
    }));

  await test('Rotate when size limit is exceeded; only one rotated file is kept, reads merged by time', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      const maxBytes = 120;
      for (let i = 1; i <= 5; i++) {
        appendCrashEvent(
          file,
          event(i * 1000, { detail: 'x'.repeat(60) }),
          maxBytes,
        );
      }
      assert.ok(fs.existsSync(rotatedFileOf(file)), 'A rotation file should be generated');
      assert.equal(path.basename(rotatedFileOf(file)), 'crash-events.1.jsonl');
      const events = readCrashEvents(file);
      // Bounded: the oldest has been overwritten, the latest one must be present
      assert.ok(events.length <= 3);
      assert.equal(events[events.length - 1].ts, 5000);
      const times = events.map((e) => e.ts);
      assert.deepEqual(
        times,
        [...times].sort((a, b) => a - b),
      );
    }));

  await test('Partial lines and malformed lines are skipped without affecting other events', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      appendCrashEvent(file, event(1000));
      fs.appendFileSync(file, '{"ts":2000,"source":"child-pro');
      fs.appendFileSync(file, '\nnot json at all\n{"ts":"bad","source":1}\n');
      appendCrashEvent(file, event(3000));
      assert.deepEqual(
        readCrashEvents(file).map((e) => e.ts),
        [1000, 3000],
      );
    }));

  await test('Write failure returns false instead of throwing an error', () =>
    withTempDir((dir) => {
      const blocker = path.join(dir, 'blocker');
      fs.writeFileSync(blocker, 'a regular file');
      // The parent path is a regular file, so both mkdir and append will fail
      assert.equal(
        appendCrashEvent(
          path.join(blocker, 'sub', 'crash-events.jsonl'),
          event(1),
        ),
        false,
      );
    }));

  await test('cleanup: events older than 30 days are deleted, events within retention period are kept', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      const now = Date.UTC(2026, 9, 9);
      appendCrashEvent(file, event(now - 31 * DAY, { reason: 'old' }));
      appendCrashEvent(file, event(now - 29 * DAY, { reason: 'recent' }));
      appendCrashEvent(file, event(now - 1 * DAY, { reason: 'fresh' }));
      pruneCrashEvents(file, now);
      assert.deepEqual(
        readCrashEvents(file).map((e) => e.reason),
        ['recent', 'fresh'],
      );
      assert.equal(EVENTS_RETENTION_MS, 30 * DAY);
    }));

  await test('cleanup: delete file if all events expired; do not modify file if nothing to clean', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      const now = Date.UTC(2026, 9, 9);
      appendCrashEvent(file, event(now - 40 * DAY));
      pruneCrashEvents(file, now);
      assert.equal(fs.existsSync(file), false);

      appendCrashEvent(file, event(now - DAY));
      const before = fs.readFileSync(file, 'utf8');
      const mtime = fs.statSync(file).mtimeMs;
      pruneCrashEvents(file, now);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(fs.statSync(file).mtimeMs, mtime);
      // No temporary files are left behind
      assert.deepEqual(fs.readdirSync(dir), ['crash-events.jsonl']);
    }));

  await test('Cleaning also works on rotated files', () =>
    withTempDir((dir) => {
      const file = path.join(dir, 'crash-events.jsonl');
      const now = Date.UTC(2026, 9, 9);
      fs.writeFileSync(
        rotatedFileOf(file),
        JSON.stringify(event(now - 50 * DAY)) + '\n',
      );
      appendCrashEvent(file, event(now - DAY));
      pruneCrashEvents(file, now);
      assert.equal(fs.existsSync(rotatedFileOf(file)), false);
      assert.equal(readCrashEvents(file).length, 1);
    }));

  await test('path redaction: POSIX and Windows (case, forward/backslash, JSON escaped) all replaced with ~', () => {
    const redact = createPathRedactor([
      '/Users/alice',
      'C:\\Users\\Alice',
      'D:\\data\\SmartSub\\',
    ]);
    assert.equal(
      redact('open /Users/alice/Library/x.node failed'),
      'open ~/Library/x.node failed',
    );
    assert.equal(
      redact('load C:\\Users\\Alice\\AppData\\a.node'),
      'load ~\\AppData\\a.node',
    );
    assert.equal(redact('c:\\users\\alice\\x'), '~\\x');
    assert.equal(redact('C:/Users/Alice/x'), '~/x');
    assert.equal(
      redact('{"path":"C:\\\\Users\\\\Alice\\\\x"}'),
      '{"path":"~\\\\x"}',
    );
    assert.equal(redact('D:\\data\\SmartSub\\logs'), '~\\logs');
  });

  await test('path redaction: prefixes that are too short are ignored; longer prefixes take precedence, and nullish values are ignored', () => {
    const none = createPathRedactor(['/', 'C:', undefined, '']);
    assert.equal(none('/usr/lib and C:\\Windows'), '/usr/lib and C:\\Windows');
    // userData inside home directory: replace long prefixes first, result still has only one ~
    const nested = createPathRedactor([
      '/Users/alice',
      '/Users/alice/Library/App',
    ]);
    assert.equal(nested('/Users/alice/Library/App/logs'), '~/logs');
    assert.equal(nested('/Users/alice/other'), '~/other');
  });

  finish('crashEvents');
}

main();
