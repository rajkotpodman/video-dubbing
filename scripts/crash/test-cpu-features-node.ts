import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNodeProbeDeps,
  runCommand,
  runCommandOrThrow,
} from '../../main/helpers/crash/cpuFeaturesNode';
import { unknownFeatures } from '../../main/helpers/crash/cpuFeatures';
import { assert, finish, test } from './testkit';

async function withTempDir(run: (dir: string) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-cpu-node-'));
  try {
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await test('runCommand: returns stdout on success', async () => {
    const out = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write("hello")'],
      10_000,
    );
    assert.equal(out, 'hello');
  });

  await test('runCommand: returns null for missing command or non-zero exit without throwing', async () => {
    assert.equal(
      await runCommand('/definitely/not/a/real/command', [], 5000),
      null,
    );
    assert.equal(
      await runCommand(process.execPath, ['-e', 'process.exit(3)'], 10_000),
      null,
    );
  });

  await test('runCommand: returns null on timeout without waiting for the command to finish', async () => {
    const started = Date.now();
    const out = await runCommand(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      300,
    );
    assert.equal(out, null);
    assert.ok(Date.now() - started < 10_000, 'Should return soon after timeout');
  });

  await test('runCommandOrThrow: returns stdout on success; throws with reason on failure (spawn failure, non-zero exit, timeout)', async () => {
    assert.equal(
      await runCommandOrThrow(
        process.execPath,
        ['-e', 'process.stdout.write("ok")'],
        10_000,
      ),
      'ok',
    );
    const reasons: string[] = [];
    for (const run of [
      () => runCommandOrThrow('/definitely/not/a/real/command', [], 5000),
      () =>
        runCommandOrThrow(
          process.execPath,
          ['-e', 'console.error("boom\\nsecond line"); process.exit(3)'],
          10_000,
        ),
      () =>
        runCommandOrThrow(
          process.execPath,
          ['-e', 'setTimeout(() => {}, 30000)'],
          300,
        ),
    ]) {
      try {
        await run();
        reasons.push('(No error)');
      } catch (error) {
        reasons.push((error as Error).message);
      }
    }
    assert.equal(reasons[0], 'could not start (ENOENT)');
    assert.equal(reasons[1], 'exit code 3: boom');
    assert.equal(reasons[2], 'timed out after 300 ms');
  });

  await test('probe deps use throwing run and null-returning sysctl', async () => {
    const deps = createNodeProbeDeps({ translated: false, cacheFile: null });
    await assert.rejects(
      () => deps.run('/definitely/not/a/real/command', [], 5000),
      /could not start/,
    );
    assert.equal(
      await deps.sysctl('definitely.not.a.real.oid').catch(() => 'threw'),
      null,
    );
  });

  await test('readFile: returns null for non-existent files', async () => {
    const deps = createNodeProbeDeps({ translated: false, cacheFile: null });
    assert.equal(await deps.readFile('/definitely/not/a/real/file'), null);
  });

  await test('no cache when cacheFile is null; writes and reads back when provided, treating corrupt files as missing', async () => {
    assert.equal(
      createNodeProbeDeps({ translated: false, cacheFile: null }).cache,
      undefined,
    );
    await withTempDir((dir) => {
      const file = path.join(dir, 'cpu-features.json');
      const deps = createNodeProbeDeps({ translated: false, cacheFile: file });
      assert.ok(deps.cache);
      assert.equal(deps.cache.read(), null);

      const entry = {
        key: 'cpu|release',
        features: { ...unknownFeatures(), avx2: false },
        detectedAt: 7,
      };
      deps.cache.write(entry);
      assert.deepEqual(deps.cache.read(), entry);

      fs.writeFileSync(file, '{broken');
      assert.equal(deps.cache.read(), null);
      // Valid JSON, but not our format, so it cannot be used as a cache
      fs.writeFileSync(file, '{"unexpected":true}');
      assert.equal(deps.cache.read(), null);
    });
  });

  await test('translated is determined by caller; platform and arch come from current process', () => {
    const deps = createNodeProbeDeps({ translated: true, cacheFile: null });
    assert.equal(deps.translated, true);
    assert.equal(deps.platform, process.platform);
    assert.equal(deps.arch, process.arch);
    assert.equal(deps.osRelease, os.release());
  });

  finish('cpu-features-node');
}

void main();
