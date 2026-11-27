#!/usr/bin/env node
/**
 * Post-build check: JASSUB Worker build output must contain the Windows black screen guard
 * (see renderer/lib/jassub/syncCanvasGuard.ts for root cause).
 *
 * The guard is injected into the JASSUB Worker entry via webpack pre-loader rules in renderer/next.config.js.
 * If the rule fails to match (e.g., Next / webpack changes Worker bundling, or the entry moves upstream),
 * the build succeeds silently without errors, and unit tests only inspect raw files in node_modules
 * and won't catch it -- the guard quietly disappears and the Windows black screen returns.
 * So after `yarn build`, inspect the build output: `Symbol.for('video-dubbing.syncCanvasGuard')` in the guard
 * is a string literal key that minifiers will not rewrite; the guard module only enters the bundle through
 * this injection rule, so its presence proves the rule matched.
 *
 * This script only checks "is it present?". Checks like "executes before renderer and does not pass
 * desynchronized: true to the original method" require running the real app (see scripts/e2e/compose-sync-canvas.mjs).
 *
 * Usage: yarn check:jassub-guard [--dir <chunks dir>] (defaults to app/_next/static/chunks, production build only).
 * A non-zero exit code indicates a problem.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Keep consistent with Symbol.for(...) key in renderer/lib/jassub/syncCanvasGuard.ts (monitored by unit tests).
const GUARD_KEY = 'video-dubbing.syncCanvasGuard';
// Logging hook marker temporarily injected into the Worker chunk by scripts/e2e/compose-sync-canvas.mjs; may remain if interrupted (monitored by unit tests).
const E2E_HOOK_MARK = 'video-dubbing-e2e-getContext-recorder';
// JASSUB Worker entry chunk in production build; name comes from `new Worker(url, { name: 'jassub-worker' })`.
const WORKER_CHUNK = /^jassub-worker\..+\.js$/;

const args = process.argv.slice(2);
const dirFlag = args.indexOf('--dir');
if (dirFlag !== -1 && !args[dirFlag + 1]) {
  console.error('✗ --dir requires a chunks directory argument');
  process.exit(2);
}
const chunksDir =
  dirFlag === -1
    ? path.join(root, 'app/_next/static/chunks')
    : path.resolve(args[dirFlag + 1]);

let failed = false;
const fail = (msg) => {
  failed = true;
  console.error(`✗ ${msg}`);
};

if (!fs.existsSync(chunksDir) || !fs.statSync(chunksDir).isDirectory()) {
  console.error(`✗ Build output directory not found: ${chunksDir}; please run yarn build first`);
  process.exit(1);
}

// Only check top-level chunks in the directory: both the Worker entry and chunks it loads are at this level.
const sources = new Map(
  fs
    .readdirSync(chunksDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => [name, fs.readFileSync(path.join(chunksDir, name), 'utf8')]),
);
const names = [...sources.keys()];
const containing = (needle) =>
  names.filter((name) => sources.get(name).includes(needle));

const workerChunks = names.filter((name) => WORKER_CHUNK.test(name));
const carriers = containing(GUARD_KEY);

if (workerChunks.length === 0) {
  fail(
    `jassub-worker.*.js not found in ${chunksDir}: JASSUB Worker was not emitted as a separate chunk, ` +
      'or its name changed. Both the guard and e2e locate the Worker by this name; please check renderer/next.config.js rules, ' +
      'scripts/e2e/compose-sync-canvas.mjs, and this script together',
  );
} else if (carriers.length === 0) {
  fail(
    `Windows black screen guard not found in build output ("${GUARD_KEY}" not found in any chunk). ` +
      'The pre-loader rule injecting the guard in renderer/next.config.js did not match the JASSUB Worker entry, ' +
      'which will bring back the full black screen on the compose preview page on Windows. First check the jassub Worker entry path and how Next / webpack handles Workers',
  );
}

const hooked = containing(E2E_HOOK_MARK);
if (hooked.length > 0) {
  fail(
    `${hooked.join(', ')} still contains the e2e logging hook (was the last compose-sync-canvas e2e run interrupted?); please re-run yarn build`,
  );
}

if (failed) process.exit(1);
console.log(
  `✓ JASSUB Worker guard check passed: ${carriers.join(', ')} contains guard (Worker entry chunk: ${workerChunks.join(', ')})`,
);
