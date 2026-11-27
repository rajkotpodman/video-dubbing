import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import { logMessage } from './storeManager';
import type {
  RemoteAddonVersions,
  AddonVariant,
  AddonUpdateInfo,
} from '../../types/addon';
import {
  getAddonConfig,
  getInstalledAddons,
  isAddonInstalled,
} from './addonManager';
import { getBuildInfo } from './buildInfo';
import {
  isPlatformCudaCapable,
  getBuiltinVulkanAddonPath,
  getEffectivePlatform,
} from './cudaUtils';
import { getDownloadUrl, getAddonVersionsUrl } from './addonDownloader';
import type { DownloadSource } from '../../types/addon';
import { getSourceFallbackOrder } from './downloadSourceOrder';
import { compareDateVersion } from './download/versionCompare';

/**
 * Cached remote version information
 */
let cachedVersions: RemoteAddonVersions | null = null;
let lastFetchTime: number = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5-minute cache

/**
 * Fetch remote version info: try pulling addon-versions.json following the selected source fallback order.
 */
export async function fetchRemoteVersions(
  source: DownloadSource = 'github',
): Promise<RemoteAddonVersions | null> {
  // Check cache
  if (cachedVersions && Date.now() - lastFetchTime < CACHE_TTL) {
    return cachedVersions;
  }

  const order = getSourceFallbackOrder(source);
  for (const s of order) {
    try {
      const content = await fetchJson(getAddonVersionsUrl(s));
      cachedVersions = content as RemoteAddonVersions;
      lastFetchTime = Date.now();
      logMessage(`Fetched remote addon versions from ${s}`, 'info');
      return cachedVersions;
    } catch (error) {
      logMessage(`Fetch versions from ${s} failed: ${error}`, 'warning');
    }
  }
  return null;
}

/**
 * Fetch JSON data
 */
function fetchJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const protocol = parsedUrl.protocol === 'https:' ? https : http;

    const request = protocol.get(
      url,
      {
        headers: {
          'User-Agent': 'VideoDubbing-Electron',
          Accept: 'application/json',
        },
        timeout: 10000,
      },
      (response) => {
        // Handle redirects
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400
        ) {
          const redirectUrl = response.headers.location;
          if (redirectUrl) {
            fetchJson(redirectUrl).then(resolve).catch(reject);
            return;
          }
        }

        if (response.statusCode && response.statusCode >= 400) {
          reject(new Error(`HTTP Error: ${response.statusCode}`));
          return;
        }

        let data = '';
        response.on('data', (chunk) => {
          data += chunk;
        });
        response.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error('Invalid JSON response'));
          }
        });
      },
    );

    request.on('error', reject);
    request.on('timeout', () => {
      request.destroy();
      reject(new Error('Request timeout'));
    });
  });
}

/**
 * Check whether to force showing an update (dev mode)
 */
function shouldForceUpdate(): boolean {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  return process.env.DEV_FORCE_ADDON_UPDATE === 'true';
}

/**
 * Check whether a specific variant has an update
 */
export async function checkVersionUpdate(
  variant: AddonVariant,
): Promise<AddonUpdateInfo | null> {
  const config = getAddonConfig();
  const installedInfo = config.installed[variant];

  if (!installedInfo) {
    return null;
  }

  // Force showing an update in dev mode
  if (shouldForceUpdate()) {
    logMessage(`[DEV] Forcing update for version ${variant}`, 'info');
    return {
      variant,
      hasUpdate: true,
      localVersion: installedInfo.remoteVersion,
      remoteVersion: 'dev-force-update',
      updateNotes: 'Dev mode force-update test',
    };
  }

  const remoteVersions = await fetchRemoteVersions();
  if (!remoteVersions || !remoteVersions[variant]) {
    return null;
  }

  const remoteInfo = remoteVersions[variant];
  // Normalize date version comparison to avoid mismatches between "2026.02.06" and "2026-02-06"
  const hasUpdate =
    compareDateVersion(remoteInfo.version, installedInfo.remoteVersion) > 0;

  return {
    variant,
    hasUpdate,
    localVersion: installedInfo.remoteVersion,
    remoteVersion: remoteInfo.version,
    updateNotes: remoteInfo.updateNotes,
  };
}

/**
 * Check updates for all installed variants
 */
export async function checkAllUpdates(): Promise<AddonUpdateInfo[]> {
  const installed = getInstalledAddons();
  const updates: AddonUpdateInfo[] = [];

  for (const { version } of installed) {
    const updateInfo = await checkVersionUpdate(version);
    if (updateInfo) {
      updates.push(updateInfo);
    }
  }

  // Built-in Vulkan (when not yet downloaded to userData) also participates in update checks:
  // If remote version is newer than build date -> prompt to download update to userData to override built-in
  if (
    isPlatformCudaCapable() &&
    !isAddonInstalled('vulkan') &&
    fs.existsSync(getBuiltinVulkanAddonPath())
  ) {
    const builtinVersion = getBuiltinVulkanVersion();
    if (builtinVersion) {
      const remoteVersions = await fetchRemoteVersions();
      const remoteVulkan = remoteVersions?.vulkan;
      if (remoteVulkan) {
        const hasUpdate =
          compareDateVersion(remoteVulkan.version, builtinVersion) > 0;
        if (hasUpdate) {
          updates.push({
            variant: 'vulkan',
            hasUpdate: true,
            localVersion: builtinVersion,
            remoteVersion: remoteVulkan.version,
            updateNotes: remoteVulkan.updateNotes,
          });
        }
      }
    }
  }

  return updates;
}

/**
 * Get the list of variants with available updates
 */
export async function getAvailableUpdates(): Promise<AddonUpdateInfo[]> {
  const allUpdates = await checkAllUpdates();
  return allUpdates.filter((u) => u.hasUpdate);
}

/**
 * Get remote info for a specific variant
 */
export async function getRemoteVersionInfo(
  version: AddonVariant,
): Promise<{ version: string; updateNotes: string } | null> {
  const remoteVersions = await fetchRemoteVersions();
  if (!remoteVersions || !remoteVersions[version]) {
    return null;
  }

  const info = remoteVersions[version];
  return {
    version: info.version,
    updateNotes: info.updateNotes,
  };
}

/**
 * Get checksum info for a specific variant
 */
export async function getVersionChecksum(
  version: AddonVariant,
  type: 'windows-tar' | 'windows-node' | 'linux-tar' | 'linux-node',
): Promise<string | null> {
  const remoteVersions = await fetchRemoteVersions();
  if (!remoteVersions || !remoteVersions[version]) {
    return null;
  }

  const info = remoteVersions[version];
  return info.checksum?.[type] || null;
}

/**
 * Clear version cache
 */
export function clearVersionCache(): void {
  cachedVersions = null;
  lastFetchTime = 0;
}

/**
 * Version of the built-in Vulkan addon (uses CI-injected build date, e.g. "2026.06.10")
 * Returns null in dev environments without buildInfo (skips update prompt)
 */
export function getBuiltinVulkanVersion(): string | null {
  const buildInfo = getBuildInfo();
  if (!buildInfo?.buildDate) {
    return null;
  }
  return buildInfo.buildDate.split('T')[0].replace(/-/g, '.');
}

type PackageSizeKey =
  | 'windows-tar'
  | 'windows-node'
  | 'linux-tar'
  | 'linux-node';

const packageSizeCache = new Map<string, { size: number; fetchedAt: number }>();
const PACKAGE_SIZE_CACHE_TTL = 30 * 60 * 1000;
// Real addons are tens to hundreds of MB; HEAD responses under 1 MB are treated as invalid placeholders (e.g., GitCode's 128B).
const MIN_PLAUSIBLE_PACKAGE_BYTES = 1024 * 1024;

function getPackageSizeKey(
  downloadType: 'node.gz' | 'tar.gz',
): PackageSizeKey | null {
  const platform = getEffectivePlatform();
  if (platform !== 'win32' && platform !== 'linux') {
    return null;
  }
  const osPrefix = platform === 'win32' ? 'windows' : 'linux';
  return downloadType === 'tar.gz'
    ? (`${osPrefix}-tar` as PackageSizeKey)
    : (`${osPrefix}-node` as PackageSizeKey);
}

function headContentLength(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const parsedUrl = new URL(url);
    const protocol = parsedUrl.protocol === 'https:' ? https : http;

    const request = protocol.request(
      url,
      {
        method: 'HEAD',
        headers: {
          'User-Agent': 'VideoDubbing-Electron',
        },
        timeout: 10000,
      },
      (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          headContentLength(response.headers.location).then(resolve);
          return;
        }
        const len = response.headers['content-length'];
        resolve(len ? parseInt(len, 10) : null);
        response.resume();
      },
    );

    request.on('error', () => resolve(null));
    request.on('timeout', () => {
      request.destroy();
      resolve(null);
    });
    request.end();
  });
}

/**
 * Get addon download size: prefer sizes in addon-versions.json, otherwise probe via HEAD
 */
export async function getPackageDownloadSize(
  variant: AddonVariant,
  downloadType: 'node.gz' | 'tar.gz',
  source: DownloadSource = 'github',
): Promise<number | null> {
  const sizeKey = getPackageSizeKey(downloadType);
  if (!sizeKey) return null;

  const cacheKey = `${variant}:${downloadType}:${source}`;
  const cached = packageSizeCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < PACKAGE_SIZE_CACHE_TTL) {
    return cached.size;
  }

  const remoteVersions = await fetchRemoteVersions(source);
  const remoteSize = remoteVersions?.[variant]?.sizes?.[sizeKey];
  if (typeof remoteSize === 'number' && remoteSize > 0) {
    packageSizeCache.set(cacheKey, { size: remoteSize, fetchedAt: Date.now() });
    return remoteSize;
  }

  try {
    // Addon files are identical across mirrors with the same size, so size probing always uses the direct GitHub URL:
    // GitCode CDN does not support HEAD (returns a 128B placeholder), so probing it directly yields an incorrect size.
    // Also reject anomalously small values so the UI does not display 128B and falls back to the static size hint.
    const url = getDownloadUrl('github', variant, downloadType);
    const size = await headContentLength(url);
    if (size && size >= MIN_PLAUSIBLE_PACKAGE_BYTES) {
      packageSizeCache.set(cacheKey, { size, fetchedAt: Date.now() });
      return size;
    }
    return null;
  } catch {
    return null;
  }
}
