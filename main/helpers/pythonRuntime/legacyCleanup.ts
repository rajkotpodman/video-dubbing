import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { logMessage } from '../storeManager';
import { getEngineDir, getRuntimePythonPath } from './paths';

/**
 * Clean up legacy userData directories and state files from earlier architectures
 * (artifacts prior to the self-contained runtime + bundled sherpa migration).
 *
 * Current architecture uses:
 *   - <storageRoot|userData>/py-engines/<engineId> (single self-contained faster-whisper runtime with embedded interpreter)
 *   - userData/py-engine-download-state-<engineId>.json (per-engine isolated download state)
 *   - sherpa-onnx native libraries bundled with the installer (extraResources/sherpa/native/<platformKey>/), not in userData
 *
 * The following legacy items are completely deprecated and safe to delete (leftovers from older local versions):
 *   - userData/py-engine               (singular: old PyInstaller single-binary engine directory)
 *   - userData/py-engine-download-state.json (old single-engine download state without engineId suffix)
 *   - userData/py-base                 (downloadable/upgradable Python base; base is now merged into the runtime package)
 *   - userData/sherpa-onnx             (sherpa runtime download tree current/staging/previous; now bundled)
 *   - userData/py-engines/<engineId>   (old split "base + engine" package: has main.py/site-packages but lacks embedded
 *                                       interpreter; unusable under the new architecture, deleted to prompt re-downloading single runtime)
 *
 * Excluded from cleanup (still used in production; deleting would cause data loss):
 *   - userData/py-engine-cache         (legacy faster-whisper HF cache, cleaned per model in the UI)
 *   - <storageRoot|userData>/py-engines (plural: current runtime root directory)
 *
 * Idempotent: deletes and logs only if the target exists; silent when absent. Swallows all exceptions to avoid blocking startup.
 */
export function cleanupLegacyPyEngine(): void {
  const userData = app.getPath('userData');

  const legacyTargets: { path: string; kind: 'dir' | 'file' }[] = [
    { path: path.join(userData, 'py-engine'), kind: 'dir' },
    {
      path: path.join(userData, 'py-engine-download-state.json'),
      kind: 'file',
    },
    // Base has been merged into the runtime package: retire the entire downloadable/upgradable base directory.
    { path: path.join(userData, 'py-base'), kind: 'dir' },
    // sherpa-onnx is now bundled with the installer: retire the old runtime download tree.
    { path: path.join(userData, 'sherpa-onnx'), kind: 'dir' },
  ];

  // Old split "base + engine" install: delete only if the runtime directory exists without an embedded interpreter (to avoid deleting the new self-contained runtime).
  const fwRuntimeDir = getEngineDir('faster-whisper');
  if (
    fs.existsSync(fwRuntimeDir) &&
    !fs.existsSync(getRuntimePythonPath(fwRuntimeDir))
  ) {
    legacyTargets.push({ path: fwRuntimeDir, kind: 'dir' });
  }

  for (const target of legacyTargets) {
    try {
      if (!fs.existsSync(target.path)) continue;
      fs.rmSync(target.path, {
        recursive: target.kind === 'dir',
        force: true,
      });
      logMessage(`Removed legacy py-engine artifact: ${target.path}`, 'info');
    } catch (error) {
      // File lock / permission issues should not block startup; will retry on next launch
      logMessage(
        `Failed to remove legacy py-engine artifact ${target.path}: ${error}`,
        'warning',
      );
    }
  }
}
