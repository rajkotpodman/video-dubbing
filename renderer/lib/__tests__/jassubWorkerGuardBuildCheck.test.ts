/**
 * @jest-environment node
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { SYNC_CANVAS_GUARD } from '../jassub/syncCanvasGuard';

// scripts/check-jassub-worker-guard.mjs verifies after `yarn build` that the guard is still
// present in the JASSUB Worker build artifacts (if the rule stops matching, the build will not
// error and unit tests will not catch it). Here we exercise all of its outcomes with a fake
// chunks directory, and pin the string literals shared between it, the guard module, and the e2e script.

const ROOT = path.resolve(__dirname, '../../..');
const CHECK_SCRIPT = path.join(ROOT, 'scripts/check-jassub-worker-guard.mjs');
const E2E_SCRIPT = path.join(ROOT, 'scripts/e2e/compose-sync-canvas.mjs');
const GUARD_KEY = Symbol.keyFor(SYNC_CANVAS_GUARD)!;

// Each test case spawns a node process; 5 seconds is not enough when the machine is busy.
jest.setTimeout(30000);

const dirs: string[] = [];
function chunksDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jassub-guard-check-'));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), source);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function check(dir: string) {
  const run = spawnSync(process.execPath, [CHECK_SCRIPT, '--dir', dir], {
    encoding: 'utf8',
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

// In the minified guard module, the key is a plain string literal.
const guardModule = `{42961:function(){"use strict";let t=Symbol.for("${GUARD_KEY}")}}`;

describe('scripts/check-jassub-worker-guard.mjs', () => {
  it('passes when the worker chunk carries the guard', () => {
    const run = check(
      chunksDir({
        'jassub-worker.abc123.js': `!function(){var c=${guardModule}}();`,
        '4292.def456.js': 'self.desynchronized=!0;',
      }),
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('jassub-worker.abc123.js');
  });

  it('passes when the guard landed in another chunk instead of the entry chunk', () => {
    const run = check(
      chunksDir({
        'jassub-worker.abc123.js': '!function(){/* runtime only */}();',
        '4292.def456.js': `var m=${guardModule};`,
      }),
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('4292.def456.js');
  });

  it('fails when no chunk carries the guard (the pre-loader rule stopped matching)', () => {
    const run = check(
      chunksDir({
        'jassub-worker.abc123.js': '!function(){/* runtime only */}();',
        '4292.def456.js': 'self.desynchronized=!0;',
      }),
    );

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(GUARD_KEY);
    expect(run.stderr).toContain('renderer/next.config.js');
  });

  it('fails when there is no jassub-worker chunk at all', () => {
    const run = check(chunksDir({ '4292.def456.js': `var m=${guardModule};` }));

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('jassub-worker');
  });

  it('fails, and says to build first, when the chunks directory does not exist', () => {
    const run = check(path.join(os.tmpdir(), 'jassub-guard-check-missing-dir'));

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('yarn build');
  });

  it('fails when a chunk still carries the e2e recorder hook left by an interrupted run', () => {
    const run = check(
      chunksDir({
        'jassub-worker.abc123.js': `/*video-dubbing-e2e-getContext-recorder*/;(()=>{})();!function(){var c=${guardModule}}();`,
      }),
    );

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('jassub-worker.abc123.js');
    expect(run.stderr).toContain('yarn build');
  });

  it('only looks at .js files', () => {
    const run = check(
      chunksDir({
        'jassub-worker.abc123.js': '!function(){}();',
        'jassub-worker.abc123.js.map': `{"note":"${GUARD_KEY}"}`,
      }),
    );

    expect(run.status).toBe(1);
  });

  it('rejects --dir without a value', () => {
    const run = spawnSync(process.execPath, [CHECK_SCRIPT, '--dir'], {
      encoding: 'utf8',
    });

    expect(run.status).toBe(2);
  });
});

describe('literals shared between the guard, the check and the e2e', () => {
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  const literal = (source: string, name: string) =>
    new RegExp(`const ${name} =\\s*'([^']+)'`).exec(source)?.[1];

  it('uses the same guard key as the guard module', () => {
    expect(literal(read(CHECK_SCRIPT), 'GUARD_KEY')).toBe(GUARD_KEY);
    // The e2e script looks up the guard marker in the Worker using this key.
    expect(read(E2E_SCRIPT)).toContain(`Symbol.for('${GUARD_KEY}')`);
  });

  it('uses the same e2e hook mark as the e2e script', () => {
    const mark = literal(read(CHECK_SCRIPT), 'E2E_HOOK_MARK');

    expect(mark).toBeTruthy();
    expect(read(E2E_SCRIPT)).toContain(`'/*${mark}*/'`);
  });
});
