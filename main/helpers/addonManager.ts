import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { logMessage } from './storeManager';
import type {
  AddonConfig,
  InstalledAddon,
  AddonVariant,
  AddonInstallProvenance,
} from '../../types/addon';
import { ALL_ADDON_VARIANTS } from '../../types/addon';
import { getEffectivePlatform } from './cudaUtils';

/**
 * Get the addons directory path
 */
export function getAddonsDir(): string {
  return path.join(app.getPath('userData'), 'addons');
}

/**
 * Get the config file path
 */
function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'addon-config.json');
}

/**
 * Read the acceleration addon configuration
 */
export function getAddonConfig(): AddonConfig {
  try {
    const configPath = getConfigPath();
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf8');
      return JSON.parse(content);
    }
  } catch (error) {
    logMessage(`Error reading addon config: ${error}`, 'error');
  }

  return {
    selectedVersion: null,
    installed: {},
  };
}

/**
 * Save the acceleration addon configuration
 */
export function saveAddonConfig(config: AddonConfig): void {
  try {
    const configPath = getConfigPath();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    logMessage('Addon config saved', 'info');
  } catch (error) {
    logMessage(`Error saving addon config: ${error}`, 'error');
  }
}

/**
 * Variant directory name: cuda-1240 / vulkan
 */
export function getVariantDirName(variant: AddonVariant): string {
  return variant === 'vulkan' ? 'vulkan' : `cuda-${variant.replace(/\./g, '')}`;
}

/**
 * Get the addon directory path for a specific variant
 */
export function getAddonVersionDir(variant: AddonVariant): string {
  return path.join(getAddonsDir(), getVariantDirName(variant));
}

/**
 * Check whether a specific addon version is installed
 */
export function isAddonInstalled(version: AddonVariant): boolean {
  const versionDir = getAddonVersionDir(version);
  const addonPath = path.join(versionDir, 'addon.node');
  return fs.existsSync(addonPath);
}

/**
 * Check whether dependent dynamic libraries exist in the directory
 */
export function hasDependentLibs(versionDir: string): boolean {
  const platform = getEffectivePlatform();

  try {
    const files = fs.readdirSync(versionDir);

    if (platform === 'win32') {
      return files.some((f) => f.toLowerCase().endsWith('.dll'));
    } else if (platform === 'linux') {
      return files.some((f) => f.includes('.so'));
    }
  } catch {
    // Directory does not exist or cannot be read
  }

  return false;
}

/**
 * Get the list of installed acceleration addons
 */
export function getInstalledAddons(): Array<{
  version: AddonVariant;
  info: InstalledAddon;
}> {
  const config = getAddonConfig();
  const result: Array<{ version: AddonVariant; info: InstalledAddon }> = [];

  // Iterate through all available variants
  for (const version of ALL_ADDON_VARIANTS) {
    if (isAddonInstalled(version)) {
      const info = config.installed[version] || {
        installedAt: new Date().toISOString(),
        remoteVersion: 'unknown',
        hasDlls: hasDependentLibs(getAddonVersionDir(version)),
        size: getAddonSize(version),
      };
      // The record is committed with the binary, so it remains available even
      // if the app exits before IPC updates addon-config.json.
      const provenance = readAddonInstallProvenance(version);
      result.push({
        version,
        info: provenance
          ? {
              ...info,
              installedAt: provenance.verifiedAt,
              remoteVersion: provenance.releaseVersion,
              hasDlls: hasDependentLibs(getAddonVersionDir(version)),
              size: getAddonSize(version),
              checksum: provenance.packageSha256,
              provenance,
            }
          : info,
      });
    }
  }

  return result;
}

function readAddonInstallProvenance(
  version: AddonVariant,
): AddonInstallProvenance | null {
  try {
    const record = JSON.parse(
      fs.readFileSync(
        path.join(getAddonVersionDir(version), 'addon-install.json'),
        'utf8',
      ),
    );
    return record?.formatVersion === 1 &&
      typeof record.releaseVersion === 'string' &&
      /^[a-f0-9]{64}$/.test(record.packageSha256) &&
      /^[a-f0-9]{64}$/.test(record.addonSha256)
      ? record
      : null;
  } catch {
    return null;
  }
}

/**
 * Get addon size
 */
function getAddonSize(version: AddonVariant): number {
  const versionDir = getAddonVersionDir(version);
  let totalSize = 0;

  try {
    const files = fs.readdirSync(versionDir);
    for (const file of files) {
      const filePath = path.join(versionDir, file);
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        totalSize += stat.size;
      }
    }
  } catch {
    // Ignore errors
  }

  return totalSize;
}

/**
 * Register an installed acceleration addon
 */
export function registerInstalledAddon(
  version: AddonVariant,
  remoteVersion: string,
  checksum?: string,
  provenance?: AddonInstallProvenance,
): void {
  const config = getAddonConfig();
  const versionDir = getAddonVersionDir(version);

  config.installed[version] = {
    installedAt: new Date().toISOString(),
    remoteVersion,
    hasDlls: hasDependentLibs(versionDir),
    size: getAddonSize(version),
    checksum,
    ...(provenance ? { provenance } : {}),
  };

  // Auto-select the newly installed version if none is currently selected
  if (!config.selectedVersion) {
    config.selectedVersion = version;
  }

  saveAddonConfig(config);
}

/**
 * Select an addon version (mutually exclusive with custom path)
 */
export function selectAddonVersion(version: AddonVariant | null): void {
  const config = getAddonConfig();

  // Verify that the specified version is installed
  if (version && !isAddonInstalled(version)) {
    throw new Error(`Addon version ${version} is not installed`);
  }

  config.selectedVersion = version;
  // Clear custom path when selecting a version (mutually exclusive)
  if (version) {
    config.customAddonPath = null;
  }
  saveAddonConfig(config);
  logMessage(`Selected addon version: ${version}`, 'info');
}

/**
 * Set a custom addon.node file path (mutually exclusive with version selection)
 */
export function setCustomAddonPath(filePath: string | null): void {
  const config = getAddonConfig();

  if (filePath) {
    // Verify that the file exists
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    // Verify file extension
    if (!filePath.endsWith('.node')) {
      throw new Error('File must have .node extension');
    }
  }

  config.customAddonPath = filePath;
  // Clear selected version when setting a custom path (mutually exclusive)
  if (filePath) {
    config.selectedVersion = null;
  }
  saveAddonConfig(config);
  logMessage(`Custom addon path set: ${filePath}`, 'info');
}

/**
 * Get the custom addon.node file path
 */
export function getCustomAddonPath(): string | null {
  const config = getAddonConfig();
  const customPath = config.customAddonPath;

  // Verify whether the path is still valid
  if (customPath && !fs.existsSync(customPath)) {
    logMessage(`Custom addon path no longer exists: ${customPath}`, 'warning');
    return customPath; // Still return the path and let the UI layer decide how to handle it
  }

  return customPath || null;
}

/**
 * Get the currently selected addon version
 */
export function getSelectedAddonVersion(): AddonVariant | null {
  const config = getAddonConfig();

  // Verify whether the selected version still exists
  if (config.selectedVersion && !isAddonInstalled(config.selectedVersion)) {
    // Version no longer exists; clear selection
    config.selectedVersion = null;
    saveAddonConfig(config);
  }

  return config.selectedVersion;
}

/**
 * Get the addon.node file path
 */
export function getAddonPath(version: AddonVariant): string | null {
  const versionDir = getAddonVersionDir(version);
  const addonPath = path.join(versionDir, 'addon.node');

  if (fs.existsSync(addonPath)) {
    return addonPath;
  }

  return null;
}

/**
 * Delete an acceleration addon
 */
export async function removeAddon(version: AddonVariant): Promise<void> {
  const config = getAddonConfig();
  const versionDir = getAddonVersionDir(version);

  // Check whether this is the currently selected version
  if (config.selectedVersion === version) {
    config.selectedVersion = null;
  }

  // Remove from config
  delete config.installed[version];
  saveAddonConfig(config);

  // Delete files
  if (fs.existsSync(versionDir)) {
    await fs.promises.rm(versionDir, { recursive: true, force: true });
    logMessage(`Removed addon version ${version}`, 'info');
  }
}

/**
 * Back up an acceleration addon (before updating)
 */
export async function backupAddon(
  version: AddonVariant,
): Promise<string | null> {
  const versionDir = getAddonVersionDir(version);

  if (!fs.existsSync(versionDir)) {
    return null;
  }

  const backupDir = path.join(getAddonsDir(), 'backup');
  const backupPath = path.join(
    backupDir,
    `${getVariantDirName(version)}_backup`,
  );

  // Ensure the backup directory exists
  fs.mkdirSync(backupDir, { recursive: true });

  // Remove old backup
  if (fs.existsSync(backupPath)) {
    await fs.promises.rm(backupPath, { recursive: true, force: true });
  }

  // Copy files
  await copyDir(versionDir, backupPath);

  logMessage(`Backed up addon ${version} to ${backupPath}`, 'info');
  return backupPath;
}

/**
 * Restore an acceleration addon backup
 */
export async function restoreAddonBackup(
  version: AddonVariant,
): Promise<boolean> {
  const backupDir = path.join(getAddonsDir(), 'backup');
  const backupPath = path.join(
    backupDir,
    `${getVariantDirName(version)}_backup`,
  );
  const versionDir = getAddonVersionDir(version);

  if (!fs.existsSync(backupPath)) {
    logMessage(`No backup found for addon ${version}`, 'warning');
    return false;
  }

  // Delete current version
  if (fs.existsSync(versionDir)) {
    await fs.promises.rm(versionDir, { recursive: true, force: true });
  }

  // Restore backup
  await copyDir(backupPath, versionDir);

  logMessage(`Restored addon ${version} from backup`, 'info');
  return true;
}

/**
 * Clean up backup
 */
export async function cleanupBackup(version: AddonVariant): Promise<void> {
  const backupDir = path.join(getAddonsDir(), 'backup');
  const backupPath = path.join(
    backupDir,
    `${getVariantDirName(version)}_backup`,
  );

  if (fs.existsSync(backupPath)) {
    await fs.promises.rm(backupPath, { recursive: true, force: true });
    logMessage(`Cleaned up backup for addon ${version}`, 'info');
  }
}

/**
 * Copy directory recursively
 */
async function copyDir(src: string, dest: string): Promise<void> {
  fs.mkdirSync(dest, { recursive: true });

  const entries = await fs.promises.readdir(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.promises.copyFile(srcPath, destPath);
    }
  }
}

/**
 * Check whether any acceleration addon is installed
 */
export function hasAnyAddonInstalled(): boolean {
  const installed = getInstalledAddons();
  return installed.length > 0;
}

/**
 * Get addon summary information
 */
export function getAddonSummary(): {
  hasInstalled: boolean;
  selectedVersion: AddonVariant | null;
  installedCount: number;
  installedVersions: AddonVariant[];
  customAddonPath: string | null;
} {
  const installed = getInstalledAddons();
  const selected = getSelectedAddonVersion();
  const customPath = getCustomAddonPath();

  return {
    hasInstalled: installed.length > 0,
    selectedVersion: selected,
    installedCount: installed.length,
    installedVersions: installed.map((i) => i.version),
    customAddonPath: customPath,
  };
}
