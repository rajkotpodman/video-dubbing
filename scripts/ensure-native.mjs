#!/usr/bin/env node
/**
 * Ensure native dependencies are ready before dev / install.
 *
 * The whisper addon (extraResources/addons/addon.node) and sherpa-onnx native libraries are fetched on demand
 * rather than committed to the repository (see .gitignore). On a developer's first `yarn install` / `yarn dev`
 * after a fresh clone, this script checks for missing libraries and automatically runs the corresponding fetch
 * scripts, saving a manual `yarn native:fetch` step.
 *
 * Skipped in CI: release.yml has explicit addon / sherpa fetch steps to avoid introducing extra network
 * downloads and failure modes during `yarn install` (meeting the "do not impact CI" requirement).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.env.CI) {
  console.log('[ensure-native] CI detected, skipping (handled by explicit CI steps).');
  process.exit(0);
}

/** Consistent with getSherpaPlatformKey(): darwin-<arch> / win-x64 / linux-<arch>. */
function sherpaPlatformKey() {
  const arch = process.arch === 'ia32' ? 'ia32' : process.arch;
  if (process.platform === 'win32') return `win-${arch === 'arm64' ? 'x64' : arch}`;
  if (process.platform === 'darwin') return `darwin-${arch}`;
  return `linux-${arch}`;
}

function run(script) {
  execFileSync('node', [path.join('scripts', script)], {
    cwd: root,
    stdio: 'inherit',
  });
}

const addonPresent = fs.existsSync(
  path.join(root, 'extraResources', 'addons', 'addon.node'),
);
const sherpaPresent = fs.existsSync(
  path.join(
    root,
    'extraResources',
    'sherpa',
    'native',
    sherpaPlatformKey(),
    'sherpa-onnx.node',
  ),
);

try {
  if (!addonPresent) {
    console.log('[ensure-native] addon.node missing -> fetching whisper addon ...');
    run('fetch-whisper-addon.mjs');
  }
  if (!sherpaPresent) {
    console.log('[ensure-native] sherpa native missing -> fetching sherpa libs ...');
    run('fetch-sherpa-native.mjs');
  }
  if (addonPresent && sherpaPresent) {
    console.log('[ensure-native] native deps present, nothing to do.');
  }
} catch (e) {
  // Do not block install/dev: provide a clear prompt if network fetch fails so later steps can handle missing files on their own.
  console.warn(
    `[ensure-native] auto-fetch failed: ${e?.message || e}\n` +
      '  Run "yarn native:fetch" manually once network is available.',
  );
}
