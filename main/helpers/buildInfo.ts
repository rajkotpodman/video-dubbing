import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import { logMessage } from './storeManager';

/**
 * Build info interface
 */
export interface BuildInfo {
  platform: string;
  arch: string;
  buildDate: string | null;
  version?: string;
}

/**
 * Get build info
 * Reads platform and architecture info written at build time from package.json
 *
 * Note: CUDA acceleration packages are now downloaded dynamically at runtime rather than bundled at build time.
 * Use the addonManager module to obtain CUDA-related info.
 */
export function getBuildInfo(): BuildInfo {
  try {
    // In production, package.json resides in the application resources directory
    const packagePath = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar', 'package.json')
      : path.join(app.getAppPath(), 'package.json');

    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    // Return build info, or fall back to basic info if not present
    return (
      packageJson.buildInfo || {
        platform: process.platform,
        arch: process.arch,
        version: app.getVersion(),
        buildDate: null,
      }
    );
  } catch (error) {
    logMessage(`Error reading build info: ${error}`, 'error');
    return {
      platform: process.platform,
      arch: process.arch,
      version: app.getVersion(),
      buildDate: null,
    };
  }
}
