import path from 'path';
import fs from 'fs';
import { getExtraResourcesPath } from '../utils';

/**
 * Bundled layout and platform resolution for the sherpa-onnx native library.
 *
 * The native library is bundled with the installer at `extraResources/sherpa/native/<platformKey>/`
 * (staged at build time by `scripts/fetch-sherpa-native.mjs`, packaged and signed together under electron-builder's `sherpa/` block),
 * and dlopened directly from that directory at runtime—no longer downloaded to userData, and no staging/current/previous concept.
 */

/** Bundled sherpa-onnx native library version (shipped fixed with the app; matches fetch-sherpa-native.mjs). */
export const SHERPA_VERSION = '1.13.2';

/** Current platform key, matching engine repo artifact naming (sherpa-onnx-<platformKey>). */
export function getSherpaPlatformKey(): string {
  const arch = process.arch === 'ia32' ? 'ia32' : process.arch; // x64 / arm64 / ia32
  if (process.platform === 'win32') {
    // Windows only ships x64 / ia32; arm64 hosts run under x64 emulation.
    return `win-${arch === 'arm64' ? 'x64' : arch}`;
  }
  if (process.platform === 'darwin') return `darwin-${arch}`;
  return `linux-${arch}`;
}

/** Bundled native library directory: `extraResources/sherpa/native/<platformKey>/`. */
export function getSherpaLibDir(): string {
  return path.join(
    getExtraResourcesPath(),
    'sherpa',
    'native',
    getSherpaPlatformKey(),
  );
}

export function getSherpaNativePath(): string {
  return path.join(getSherpaLibDir(), 'sherpa-onnx.node');
}

/** Installed = sherpa-onnx.node exists in the bundled directory (always true in packaged builds; run `yarn sherpa:fetch` first in dev). */
export function isSherpaLibInstalled(): boolean {
  return fs.existsSync(getSherpaNativePath());
}
