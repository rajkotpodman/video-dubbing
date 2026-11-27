#!/usr/bin/env node
/**
 * Fetch the sherpa-onnx native library to extraResources/sherpa/native/<platformKey>/ during build.
 *
 * The local sherpa ASR engine uses the sherpa-onnx native runtime. Previously it downloaded at runtime
 * to userData (where download/re-signing/self-test failures were common); it is now **bundled in the installer**
 * (alongside whisper.cpp's addon.node under extraResources, since .node dlopen restrictions inside asar only
 * apply to asar, not extraResources).
 *
 * Usage:
 *   node scripts/fetch-sherpa-native.mjs
 *
 * Architecture note: Defaults to the host platform/architecture's native library. electron-builder packages each
 * target platform on its native runner (CI matrix / local machine), so host matches target. For cross-packaging,
 * run on the corresponding target platform runner.
 *
 * macOS: During build, @rpath dependencies are rewritten to @loader_path (same-directory resolution) and ad-hoc
 * re-signed, then later overwritten by electron-builder's Developer ID signing / notarization (replacing the old
 * runtime ad-hoc re-signing).
 *
 * Download / re-sign logic is shared with fetch-whisper-addon.mjs in scripts/lib/native-download.mjs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import {
  download,
  fetchText,
  sha256,
  resignMacNodes,
} from './lib/native-download.mjs';

// Keep consistent with SHERPA_VERSION in main/helpers/sherpaOnnx/sherpaLibDownloader.ts.
const SHERPA_VERSION = '1.13.2';
const SHERPA_TAG = 'sherpa-libs-latest';
const SHERPA_REPO = 'buxuku/smartsub-py-engine';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Consistent with getSherpaPlatformKey(): darwin-<arch> / win-x64 / linux-<arch>. */
function getPlatformKey() {
  const arch = process.arch === 'ia32' ? 'ia32' : process.arch;
  if (process.platform === 'win32') {
    return `win-${arch === 'arm64' ? 'x64' : arch}`;
  }
  if (process.platform === 'darwin') return `darwin-${arch}`;
  return `linux-${arch}`;
}

function assetName(platformKey) {
  return `smartsub-sherpa-onnx-${platformKey}-${SHERPA_VERSION}.tar.gz`;
}

function releaseUrl(asset) {
  return `https://github.com/${SHERPA_REPO}/releases/download/${SHERPA_TAG}/${asset}`;
}

async function main() {
  const platformKey = getPlatformKey();
  const asset = assetName(platformKey);
  const outDir = path.join(
    root,
    'extraResources',
    'sherpa',
    'native',
    platformKey,
  );
  const tmp = path.join(os.tmpdir(), asset);

  console.log(`Fetching ${asset} ...`);
  await download(releaseUrl(asset), tmp);

  // Verify SHA256 (skip if remote .sha256 is unavailable, so local development is not blocked).
  try {
    const text = await fetchText(`${releaseUrl(asset)}.sha256`);
    const expected = (text.trim().match(/^([a-fA-F0-9]{64})/) || [])[1];
    if (expected) {
      const actual = sha256(tmp);
      if (actual !== expected.toLowerCase()) {
        throw new Error(`sherpa checksum mismatch: ${expected} vs ${actual}`);
      }
      console.log('checksum OK');
    }
  } catch (e) {
    console.warn(`sherpa .sha256 verify skipped: ${e}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  await tar.extract({ file: tmp, cwd: outDir });
  fs.rmSync(tmp, { force: true });

  resignMacNodes(outDir);

  const nativePath = path.join(outDir, 'sherpa-onnx.node');
  if (!fs.existsSync(nativePath)) {
    throw new Error(`sherpa-onnx.node missing in ${outDir} after extract`);
  }
  console.log(`sherpa native ready at ${outDir} (${platformKey})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
