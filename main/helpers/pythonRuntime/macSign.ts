import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logMessage } from '../storeManager';

/**
 * Ad-hoc re-sign all Mach-O native libraries in a directory (macOS only).
 *
 * Fallback when no developer certificate is available: engine packages downloaded to userData
 * contain .so/.dylib files, and arm64 requires all executable code to be signed. Engine packages
 * are already ad-hoc signed at build time (build_engine_package.py), but if an individual wheel
 * library is unsigned or its signature becomes invalid after transfer/extraction, dlopen will be
 * rejected by the kernel. Re-sign ad-hoc here as a fallback.
 *
 * codesign fails on non-Mach-O files; those failures can be safely ignored.
 */
export function adhocResignDir(dir: string): void {
  if (process.platform !== 'darwin' || !fs.existsSync(dir)) return;
  const exts = new Set(['.so', '.dylib', '.node']);
  let count = 0;
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (exts.has(path.extname(entry.name))) {
        try {
          execFileSync('codesign', ['--force', '--sign', '-', full], {
            stdio: 'ignore',
          });
          count += 1;
        } catch {
          // Non-Mach-O file or re-signing failed: ignore and let dlopen surface any issue later
        }
      }
    }
  };
  try {
    walk(dir);
    logMessage(`ad-hoc resigned ${count} native libs under ${dir}`, 'info');
  } catch (error) {
    logMessage(`ad-hoc resign skipped: ${error}`, 'warning');
  }
}
