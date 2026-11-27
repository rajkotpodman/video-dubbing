import { app, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import * as tar from 'tar';
import fse from 'fs-extra';
import { logMessage } from '../storeManager';
import { calculateFileChecksum } from '../addonDownloader';
import type {
  PyEngineDownloadProgress,
  PyEngineDownloadSource,
  PyEngineManifest,
  PyEngineUpdateInfo,
  RemoteEngineManifest,
} from '../../../types/engine';
import type { PyEngineId, PyEngineVariant } from '../../../types/engine';
import {
  PY_ENGINE_TAG,
  getPyEnginesRoot,
  getEngineDir,
  getEngineArtifactName,
  getEngineDownloadUrl,
  getPyEngineArtifactSuffix,
  getPyEngineChecksumsUrl,
  getPyEngineManifestUrl,
  isRuntimeInstalled,
  isRuntimeDirIntact,
  getParkedEngineDir,
  getRuntimePythonPath,
  writeEngineManifest,
  readEngineManifest,
  readEngineManifestFromDir,
  getInstalledVariant,
  normalizePyEngineVariant,
  isPyEngineVariantSupported,
} from './paths';
import { canFastSwitchVariant, planPreviousRuntimeDisposal } from './parking';
import { adhocResignDir } from './macSign';
import { getPythonRuntimeManager, shutdownPythonRuntime } from './index';
import { PythonEngineError } from './manager';
import {
  isRemoteProtocolInstallable,
  isProtocolSupported,
} from './protocolSupport';
import {
  normalizeStagingLayout,
  verifyRuntimeCompatibility,
  buildImportedManifest,
} from './runtimeImporter';
import { getSourceFallbackOrder } from '../downloadSourceOrder';
import { MirrorDownloader } from '../download/mirrorDownloader';

interface PyEngineDownloadState {
  url: string;
  destPath: string;
  tempPath: string;
  downloaded: number;
  total: number;
  tag: string;
  source: PyEngineDownloadSource;
  startedAt: string;
  lastUpdatedAt: string;
}

function getDownloadStatePath(engineId: PyEngineId): string {
  return path.join(
    app.getPath('userData'),
    `py-engine-download-state-${engineId}.json`,
  );
}

/** Temp root for download/extract/backup (on the same drive as engine packages to ensure atomic rename) */
function getPyEngineScratchRoot(): string {
  return path.join(getPyEnginesRoot(), '.cache');
}

function getPyEngineDownloadsDir(): string {
  return path.join(getPyEngineScratchRoot(), 'downloads');
}

function getPyEngineStagingDir(engineId: PyEngineId): string {
  return path.join(getPyEngineScratchRoot(), 'staging', engineId);
}

/** Backup directory for the old version during upgrade; deleted after self-check passes, rolled back on failure. */
function getPyEnginePreviousDir(engineId: PyEngineId): string {
  return path.join(getPyEngineScratchRoot(), 'previous', engineId);
}

function getTempTarPath(engineId: PyEngineId): string {
  return path.join(getPyEngineDownloadsDir(), `${engineId}.tar.gz`);
}

function getArtifactFileName(
  engineId: PyEngineId,
  variant: PyEngineVariant,
): string {
  return getEngineArtifactName(engineId, variant);
}

function parseExpectedChecksum(
  checksumsContent: string,
  artifactName: string,
): string | null {
  for (const line of checksumsContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?\s*(.+)$/);
    if (match && match[2].trim() === artifactName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export function readDownloadState(
  engineId: PyEngineId,
): PyEngineDownloadState | null {
  try {
    const statePath = getDownloadStatePath(engineId);
    if (fs.existsSync(statePath)) {
      return JSON.parse(
        fs.readFileSync(statePath, 'utf8'),
      ) as PyEngineDownloadState;
    }
  } catch (error) {
    logMessage(`Error reading py-engine download state: ${error}`, 'error');
  }
  return null;
}

export function saveDownloadState(
  state: PyEngineDownloadState | null,
  engineId: PyEngineId,
): void {
  try {
    const statePath = getDownloadStatePath(engineId);
    if (state === null) {
      if (fs.existsSync(statePath)) {
        fs.unlinkSync(statePath);
      }
    } else {
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    }
  } catch (error) {
    logMessage(`Error saving py-engine download state: ${error}`, 'error');
  }
}

function fetchHttpText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const protocol = parsedUrl.protocol === 'https:' ? https : http;

    const request = protocol.get(
      url,
      { headers: { 'User-Agent': 'VideoDubbing-Electron' } },
      (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400
        ) {
          const redirectUrl = response.headers.location;
          if (redirectUrl) {
            fetchHttpText(redirectUrl).then(resolve).catch(reject);
            return;
          }
        }

        if (response.statusCode && response.statusCode >= 400) {
          reject(new Error(`HTTP Error: ${response.statusCode}`));
          return;
        }

        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve(Buffer.concat(chunks).toString('utf8')),
        );
        response.on('error', reject);
      },
    );

    request.on('error', reject);
    request.setTimeout(30000, () => {
      request.destroy();
      reject(new Error('Request timeout'));
    });
  });
}

export class PyEngineDownloader {
  private engineId: PyEngineId;
  private mainWindow: BrowserWindow | null = null;
  private core: MirrorDownloader;
  private isOperating = false;

  constructor(engineId: PyEngineId, mainWindow?: BrowserWindow) {
    this.engineId = engineId;
    this.mainWindow = mainWindow || null;
    this.core = new MirrorDownloader((p) => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('py-engine-download-progress', {
          ...(p as PyEngineDownloadProgress),
          engineId: this.engineId,
        });
      }
    });
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  getProgress(): PyEngineDownloadProgress {
    return this.core.getProgress() as PyEngineDownloadProgress;
  }

  isBusy(): boolean {
    if (this.isOperating) return true;
    const status = this.core.getProgress().status;
    return (
      status === 'downloading' ||
      status === 'extracting' ||
      status === 'verifying'
    );
  }

  cancel(): void {
    this.core.cancel();
  }

  /**
   * Install/upgrade: try selected source followed by fallback order.
   * variant selects the CPU package or Full GPU (CUDA) package; platforms without CUDA support fall back to cpu.
   * User cancellation and unsupported protocol (protocol_unsupported) are terminal errors and do not switch sources.
   */
  async download(
    source: PyEngineDownloadSource,
    variant: PyEngineVariant = 'cpu',
  ): Promise<void> {
    if (this.isBusy()) {
      throw new Error('operation_in_progress');
    }
    this.isOperating = true;
    try {
      const resolvedVariant = normalizePyEngineVariant(variant);
      // Download-free fast path for variant switching: if the target variant has an intact parked copy,
      // swap directories in seconds with zero traffic and offline support; if behind remote latest, checkUpdate notifies of upgrades.
      if (await this.trySwitchToParkedVariant(resolvedVariant)) {
        return;
      }
      // Self-contained runtime embeds its own interpreter with no external base dependency and can be downloaded directly.
      return await this.core.runWithFallback(
        source,
        (s) => this.downloadFromSource(s, resolvedVariant),
        (error) =>
          (error instanceof Error ? error.message : String(error)) ===
            'Download cancelled' ||
          (error instanceof PythonEngineError &&
            error.code === 'protocol_unsupported'),
        'Py-engine download',
        logMessage,
      );
    } finally {
      this.isOperating = false;
    }
  }

  /**
   * Import runtime from a local archive (.tar.gz/.tgz/.zip) or directory.
   * Supports cross-platform validation (OS/arch guard), protocol check, auto-inferred/completed manifest.json,
   * safe atomic replacement, and ping liveness self-check.
   */
  async importRuntime(sourcePath: string): Promise<{
    success: boolean;
    variant?: PyEngineVariant;
    version?: string;
    error?: string;
  }> {
    if (this.isBusy()) {
      return { success: false, error: 'operation_in_progress' };
    }
    this.isOperating = true;
    const stagingDir = getPyEngineStagingDir(this.engineId);
    try {
      if (!fs.existsSync(sourcePath)) {
        return { success: false, error: `Path does not exist: ${sourcePath}` };
      }

      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      fs.mkdirSync(stagingDir, { recursive: true });

      this.core.resetForDownload();
      this.core.updateProgress({
        status: 'extracting',
        progress: 30,
        downloaded: 0,
        total: 0,
        speed: 0,
        eta: 0,
        error: undefined,
      });

      const stat = fs.statSync(sourcePath);
      const isDir = stat.isDirectory();

      if (isDir) {
        await fse.copy(sourcePath, stagingDir, { overwrite: true });
      } else if (sourcePath.toLowerCase().endsWith('.zip')) {
        const decompress = (await import('decompress')).default;
        await decompress(sourcePath, stagingDir);
      } else {
        await tar.extract({
          file: sourcePath,
          cwd: stagingDir,
        });
      }

      // Flatten a single wrapper directory if present after extraction (e.g. faster-whisper/python.exe) into stagingDir
      normalizeStagingLayout(stagingDir);

      const currentPlatform = getPyEngineArtifactSuffix();
      const compat = verifyRuntimeCompatibility({
        stagingDir,
        currentPlatform,
        currentOs: process.platform,
      });
      if (!compat.ok) {
        throw new Error(compat.error || 'Runtime compatibility check failed');
      }

      // Ensure executable permissions on Unix
      const pythonPath = getRuntimePythonPath(stagingDir);
      if (process.platform !== 'win32' && fs.existsSync(pythonPath)) {
        try {
          fs.chmodSync(pythonPath, 0o755);
        } catch {}
      }

      // Assemble final manifest
      let sha256 = '';
      if (!isDir) {
        try {
          sha256 = await calculateFileChecksum(sourcePath);
        } catch {
          sha256 = compat.pkgManifest?.sha256 || '';
        }
      } else {
        sha256 = compat.pkgManifest?.sha256 || '';
      }

      const finalManifest = buildImportedManifest({
        pkgManifest: compat.pkgManifest,
        currentPlatform,
        variant: compat.variant,
        engineId: this.engineId,
        sha256,
        stagingDir,
      });

      // Atomic replacement, macOS re-signing, and self-check
      await this.installFromStaging(
        stagingDir,
        sha256,
        null,
        compat.variant,
        finalManifest,
      );

      this.core.updateProgress({ status: 'completed', progress: 100 });
      logMessage(
        `Py-engine[${this.engineId}] imported and installed from ${sourcePath} (variant=${compat.variant})`,
        'info',
      );

      return {
        success: true,
        variant: compat.variant,
        version: finalManifest.engineVersion,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.core.updateProgress({ status: 'error', error: errorMessage });
      logMessage(`Py-engine import error: ${errorMessage}`, 'error');
      try {
        if (fs.existsSync(stagingDir)) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
      } catch {}
      return { success: false, error: errorMessage };
    } finally {
      this.isOperating = false;
    }
  }

  /**
   * Download-free instant switch: when the target variant has an intact parked copy,
   * shut down -> park current runtime -> swap parked copy into current -> ensureStarted self-check.
   * Returns true on success (caller skips download); false if conditions are not met;
   * on self-check failure, rolls back the original runtime and returns false to fall back to normal download.
   */
  private async trySwitchToParkedVariant(
    variant: PyEngineVariant,
  ): Promise<boolean> {
    const currentDir = getEngineDir(this.engineId);
    const parkedTargetDir = getParkedEngineDir(this.engineId, variant);
    const currentIntact = isRuntimeInstalled(this.engineId);
    const installedVariant = currentIntact
      ? getInstalledVariant(this.engineId)
      : null;

    if (
      !canFastSwitchVariant({
        targetVariant: variant,
        installedVariant,
        parkedTargetIntact: isRuntimeDirIntact(parkedTargetDir),
      })
    ) {
      return false;
    }

    logMessage(
      `Py-engine[${this.engineId}] switching to parked ${variant} runtime (no download)`,
      'info',
    );
    this.core.resetForDownload();
    this.core.updateProgress({
      status: 'verifying',
      progress: 100,
      downloaded: 0,
      total: 0,
      speed: 0,
      eta: 0,
      error: undefined,
    });

    // Shut down to release Windows file locks before modifying directories
    await shutdownPythonRuntime();

    // Park current runtime if intact (for switching back), or discard if corrupted; then swap target copy into current.
    let previousParkedDir: string | null = null;
    try {
      if (currentIntact && installedVariant) {
        previousParkedDir = getParkedEngineDir(this.engineId, installedVariant);
        if (fs.existsSync(previousParkedDir)) {
          fs.rmSync(previousParkedDir, { recursive: true, force: true });
        }
        fs.mkdirSync(path.dirname(previousParkedDir), { recursive: true });
        fs.renameSync(currentDir, previousParkedDir);
      } else if (fs.existsSync(currentDir)) {
        fs.rmSync(currentDir, { recursive: true, force: true });
      }
      fs.mkdirSync(path.dirname(currentDir), { recursive: true });
      fs.renameSync(parkedTargetDir, currentDir);
    } catch (swapError) {
      logMessage(
        `Py-engine fast-switch swap failed, falling back to download: ${swapError}`,
        'warning',
      );
      try {
        if (
          !fs.existsSync(currentDir) &&
          previousParkedDir &&
          fs.existsSync(previousParkedDir)
        ) {
          fs.renameSync(previousParkedDir, currentDir);
        }
      } catch (restoreError) {
        // Restore failure is non-fatal: the subsequent normal download will rebuild current
        logMessage(
          `Py-engine fast-switch restore failed: ${restoreError}`,
          'warning',
        );
      }
      return false;
    }

    // Self-check: start + ping. On failure, delete the broken copy, restore the original runtime, and fall back to normal download.
    try {
      await getPythonRuntimeManager().ensureStarted(this.engineId);
    } catch (selfCheckError) {
      logMessage(
        `Py-engine parked ${variant} runtime self-check failed, falling back to download: ${selfCheckError}`,
        'warning',
      );
      await shutdownPythonRuntime();
      try {
        fs.rmSync(currentDir, { recursive: true, force: true });
        if (previousParkedDir && fs.existsSync(previousParkedDir)) {
          fs.renameSync(previousParkedDir, currentDir);
        }
      } catch (rollbackError) {
        logMessage(
          `Py-engine fast-switch rollback failed: ${rollbackError}`,
          'error',
        );
      }
      return false;
    }

    this.core.updateProgress({ status: 'completed', progress: 100 });
    logMessage(
      `Py-engine[${this.engineId}] switched to ${variant} from parked copy`,
      'info',
    );
    return true;
  }

  private async downloadFromSource(
    source: PyEngineDownloadSource,
    variant: PyEngineVariant,
  ): Promise<void> {
    const resolvedTag = PY_ENGINE_TAG;
    const url = getEngineDownloadUrl(
      source,
      this.engineId,
      variant,
      resolvedTag,
    );
    const tempPath = getTempTarPath(this.engineId);
    const downloadsDir = getPyEngineDownloadsDir();

    // Pre-install/upgrade protocol range check: fetch remote manifest; reject and prompt to upgrade Video Dubbing if outside app-supported range.
    // Allow old releases without manifest.json (backward compatible). Reuse manifest as local version stamp.
    const remoteManifest = await this.fetchRemoteManifest(source, resolvedTag);
    if (!isRemoteProtocolInstallable(remoteManifest)) {
      const err = new PythonEngineError(
        'protocol_unsupported',
        `engine protocolVersion=${remoteManifest?.protocolVersion} requires a newer Video Dubbing`,
      );
      this.core.updateProgress({
        status: 'error',
        error: 'protocol_unsupported',
      });
      logMessage(`Py-engine install blocked: ${err.message}`, 'error');
      throw err;
    }

    fs.mkdirSync(downloadsDir, { recursive: true });

    this.core.resetForDownload();
    this.core.updateProgress({
      status: 'downloading',
      progress: 0,
      downloaded: 0,
      total: 0,
      speed: 0,
      eta: 0,
      error: undefined,
    });

    try {
      const existingState = readDownloadState(this.engineId);
      let startByte = 0;
      let downloadedPath = tempPath;

      if (
        existingState &&
        existingState.url === url &&
        existingState.tempPath === tempPath &&
        fs.existsSync(existingState.tempPath)
      ) {
        downloadedPath = existingState.tempPath;
        const stat = fs.statSync(downloadedPath);
        startByte = stat.size;

        if (existingState.total > 0 && stat.size >= existingState.total) {
          logMessage(
            'Py-engine download already complete, verifying checksum',
            'info',
          );
          this.core.updateProgress({
            downloaded: stat.size,
            total: existingState.total,
            progress: 100,
            status: 'extracting',
          });
          await this.verifyExtractAndInstall(
            downloadedPath,
            source,
            resolvedTag,
            remoteManifest,
            variant,
          );
          if (fs.existsSync(downloadedPath)) fs.unlinkSync(downloadedPath);
          saveDownloadState(null, this.engineId);
          this.core.updateProgress({ status: 'completed', progress: 100 });
          return;
        }

        this.core.updateProgress({
          downloaded: startByte,
          total: existingState.total,
        });
        logMessage(
          `Resuming py-engine download from byte ${startByte}`,
          'info',
        );
      } else if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
        logMessage(`Cleaned up old py-engine temp file: ${tempPath}`, 'info');
      }

      const startedAt = new Date().toISOString();
      downloadedPath = await this.core.downloadFile(url, tempPath, startByte, {
        onBytes: (downloaded, total) =>
          saveDownloadState(
            {
              url,
              destPath: tempPath,
              tempPath,
              downloaded,
              total,
              tag: resolvedTag,
              source,
              startedAt,
              lastUpdatedAt: new Date().toISOString(),
            },
            this.engineId,
          ),
      });

      this.core.updateProgress({ status: 'extracting' });
      await this.verifyExtractAndInstall(
        downloadedPath,
        source,
        resolvedTag,
        remoteManifest,
        variant,
      );

      if (fs.existsSync(downloadedPath)) fs.unlinkSync(downloadedPath);
      saveDownloadState(null, this.engineId);

      this.core.updateProgress({ status: 'completed', progress: 100 });
      logMessage(
        `Py-engine[${this.engineId}] downloaded and installed`,
        'info',
      );
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      if (errorMessage === 'Download cancelled') {
        this.core.updateProgress({
          status: 'idle',
          error: 'Download cancelled',
        });
        throw error;
      }
      // Clean up leftover temp archives and resume state in two cases so the next attempt does not resume a bad/locked file:
      // 1) Windows file lock (EPERM/EBUSY/EACCES) — otherwise re-downloads keep hitting the same locked file;
      // 2) Corrupted content (checksum/extraction failure) — resume matching only checks URL while engine tag is fixed at latest,
      //    so upstream latest re-uploads or proxies ignoring Range can corrupt the temp archive; without cleanup,
      //    retries would keep resuming and appending to the broken file, causing an infinite SHA mismatch loop.
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';
      const isCorruptArtifact =
        errorMessage.includes('Checksum mismatch') ||
        errorMessage.includes('Invalid engine package') ||
        errorMessage.includes('not found in release checksums');
      if (
        code === 'EPERM' ||
        code === 'EBUSY' ||
        code === 'EACCES' ||
        isCorruptArtifact
      ) {
        try {
          if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
        } catch (cleanupError) {
          logMessage(
            `Failed to remove py-engine temp file: ${cleanupError}`,
            'warning',
          );
        }
        saveDownloadState(null, this.engineId);
      }
      this.core.updateProgress({ status: 'error', error: errorMessage });
      logMessage(`Py-engine download error: ${errorMessage}`, 'error');
      throw error;
    }
  }

  /** Fetch remote manifest.json; returns null if absent in older releases (backward compatible, no error). */
  private async fetchRemoteManifest(
    source: PyEngineDownloadSource,
    tag: string = PY_ENGINE_TAG,
  ): Promise<RemoteEngineManifest | null> {
    for (const s of getSourceFallbackOrder(source)) {
      try {
        const text = await fetchHttpText(getPyEngineManifestUrl(s, tag));
        return JSON.parse(text) as RemoteEngineManifest;
      } catch (error) {
        logMessage(
          `py-engine manifest.json from ${s} unavailable: ${error}`,
          'info',
        );
      }
    }
    return null;
  }

  /**
   * Update check: uses the platform artifact hash in checksums.sha256 as the primary signal (fits rolling latest)
   * and compares against local manifest.sha256. Also returns remote manifest for version display and protocol checks.
   */
  async checkUpdate(
    source: PyEngineDownloadSource,
    variant?: PyEngineVariant,
  ): Promise<PyEngineUpdateInfo> {
    const localManifest = readEngineManifest(this.engineId);
    const installed = isRuntimeInstalled(this.engineId);
    // When not explicitly specified, check against the installed variant (fallback to 'cpu' for older installs without variant).
    const resolvedVariant = normalizePyEngineVariant(
      variant ?? localManifest?.variant,
    );

    let remoteHash: string | null = null;
    for (const s of getSourceFallbackOrder(source)) {
      try {
        const checksumsContent = await fetchHttpText(
          getPyEngineChecksumsUrl(s),
        );
        remoteHash = parseExpectedChecksum(
          checksumsContent,
          getArtifactFileName(this.engineId, resolvedVariant),
        );
        if (remoteHash) break;
      } catch (error) {
        logMessage(
          `checkUpdate: fetch checksums from ${s} failed: ${error}`,
          'warning',
        );
      }
    }

    const remoteManifest = await this.fetchRemoteManifest(source);
    const protocolSupported = isRemoteProtocolInstallable(remoteManifest);

    // Variant switches (cpu installed, cuda requested, or vice versa) also count as "update available" to drive the UI download entry;
    // for the same variant, compare hashes to detect content updates.
    const installedVariant = normalizePyEngineVariant(localManifest?.variant);
    const variantSwitch = installed && installedVariant !== resolvedVariant;
    const hasUpdate =
      variantSwitch ||
      !!(
        remoteHash &&
        localManifest?.sha256 &&
        remoteHash.toLowerCase() !== localManifest.sha256.toLowerCase()
      );

    return {
      installed,
      hasUpdate,
      localManifest,
      remoteManifest,
      remoteHash,
      protocolSupported,
      variant: resolvedVariant,
    };
  }

  private buildLocalManifest(
    sha256: string,
    remoteManifest: RemoteEngineManifest | null,
    variant: PyEngineVariant,
  ): PyEngineManifest {
    // If fetching the remote global manifest fails due to network timeout etc. (remoteManifest is null),
    // automatically fall back to reading version and protocol metadata from the package's bundled manifest.json
    const embedded = readEngineManifest(this.engineId);
    return {
      version:
        remoteManifest?.engineVersion ??
        embedded?.engineVersion ??
        PY_ENGINE_TAG,
      platform: getPyEngineArtifactSuffix(),
      sha256,
      installedAt: new Date().toISOString(),
      engineVersion: remoteManifest?.engineVersion ?? embedded?.engineVersion,
      protocolVersion:
        remoteManifest?.protocolVersion ?? embedded?.protocolVersion,
      builtAt: remoteManifest?.builtAt ?? embedded?.builtAt,
      gitSha: remoteManifest?.gitSha ?? embedded?.gitSha,
      engineId: this.engineId,
      pythonAbi: remoteManifest?.pythonAbi ?? embedded?.pythonAbi ?? 'cp312',
      variant,
    };
  }

  private async verifyExtractAndInstall(
    tarPath: string,
    source: PyEngineDownloadSource,
    tag: string,
    remoteManifest: RemoteEngineManifest | null,
    variant: PyEngineVariant,
  ): Promise<void> {
    const artifactName = getArtifactFileName(this.engineId, variant);
    const checksumsUrl = getPyEngineChecksumsUrl(source, tag);
    const checksumsContent = await fetchHttpText(checksumsUrl);
    const expectedChecksum = parseExpectedChecksum(
      checksumsContent,
      artifactName,
    );

    if (!expectedChecksum) {
      throw new Error(
        `Checksum for ${artifactName} not found in release checksums`,
      );
    }

    const actualChecksum = await calculateFileChecksum(tarPath);
    if (actualChecksum.toLowerCase() !== expectedChecksum) {
      throw new Error(
        `Checksum mismatch: expected ${expectedChecksum}, got ${actualChecksum}`,
      );
    }

    const stagingDir = getPyEngineStagingDir(this.engineId);
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    fs.mkdirSync(stagingDir, { recursive: true });

    await tar.extract({
      file: tarPath,
      cwd: stagingDir,
    });

    // Flatten any single wrapper directory (consistent with importRuntime)
    normalizeStagingLayout(stagingDir);

    // Self-contained runtime: archive top level contains embedded interpreter + main.py + site-packages/ (no external base).
    const stagingMain = path.join(stagingDir, 'main.py');
    const stagingSite = path.join(stagingDir, 'site-packages');
    const stagingPython = getRuntimePythonPath(stagingDir);
    if (
      !fs.existsSync(stagingMain) ||
      !fs.existsSync(stagingSite) ||
      !fs.existsSync(stagingPython)
    ) {
      throw new Error(
        'Invalid runtime package: missing embedded interpreter, main.py, or site-packages after extraction',
      );
    }

    await this.installFromStaging(
      stagingDir,
      expectedChecksum,
      remoteManifest,
      variant,
    );
  }

  /**
   * Safe replacement: shut down to unlock (relies on Phase 0 having no orphan processes) -> back up current->previous -> swap ->
   * write manifest -> ping self-check; roll back old version on failure, delete backup on success.
   */
  private async installFromStaging(
    stagingDir: string,
    sha256: string,
    remoteManifest: RemoteEngineManifest | null,
    variant: PyEngineVariant,
    customManifest?: PyEngineManifest,
  ): Promise<void> {
    const currentDir = getEngineDir(this.engineId);
    const previousDir = getPyEnginePreviousDir(this.engineId);
    const hadPrevious = fs.existsSync(currentDir);

    // 1. Shut down to release Windows file locks
    await shutdownPythonRuntime();

    // 2. Back up current -> previous (clean stale previous first; manifest inside package dir is backed up with it)
    if (fs.existsSync(previousDir)) {
      fs.rmSync(previousDir, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(previousDir), { recursive: true });
    if (hadPrevious) {
      fs.renameSync(currentDir, previousDir);
    }

    // 3. Swap staging -> current (immediately restore backup on failure)
    fs.mkdirSync(path.dirname(currentDir), { recursive: true });
    try {
      fs.renameSync(stagingDir, currentDir);
    } catch (swapError) {
      if (
        hadPrevious &&
        !fs.existsSync(currentDir) &&
        fs.existsSync(previousDir)
      ) {
        fs.renameSync(previousDir, currentDir);
      }
      throw swapError;
    }

    // 3b. macOS unsigned fallback: ad-hoc re-sign swapped-in native libraries
    adhocResignDir(currentDir);

    // 4. Write new manifest (stored inside engine package dir so it swaps/rolls back with the directory)
    writeEngineManifest(
      customManifest ||
        this.buildLocalManifest(sha256, remoteManifest, variant),
      this.engineId,
    );

    // 5. Self-check: start + ping (ensureStarted includes protocol range check)
    try {
      this.core.updateProgress({ status: 'verifying' });
      await getPythonRuntimeManager().ensureStarted(this.engineId);
    } catch (selfCheckError) {
      logMessage(
        `Py-engine self-check failed, rolling back: ${selfCheckError}`,
        'error',
      );
      await this.rollback(hadPrevious);
      throw selfCheckError;
    }

    // 6. Success: handle old runtime backup — park on variant switch (for download-free switch-back),
    //    or delete on same-variant upgrade/repair or if backup is corrupted (matching previous behavior).
    if (fs.existsSync(previousDir)) {
      const previousVariant = normalizePyEngineVariant(
        readEngineManifestFromDir(previousDir)?.variant,
      );
      const disposal = planPreviousRuntimeDisposal({
        previousVariant,
        installedVariant: variant,
        previousIntact: isRuntimeDirIntact(previousDir),
      });
      if (disposal === 'park') {
        try {
          const parkedDir = getParkedEngineDir(this.engineId, previousVariant);
          if (fs.existsSync(parkedDir)) {
            fs.rmSync(parkedDir, { recursive: true, force: true });
          }
          fs.mkdirSync(path.dirname(parkedDir), { recursive: true });
          fs.renameSync(previousDir, parkedDir);
          logMessage(
            `Py-engine previous ${previousVariant} runtime parked for instant switch-back`,
            'info',
          );
        } catch (parkError) {
          // Parking failure does not affect install result; fall back to deleting
          logMessage(
            `Py-engine failed to park previous runtime: ${parkError}`,
            'warning',
          );
          if (fs.existsSync(previousDir)) {
            fs.rmSync(previousDir, { recursive: true, force: true });
          }
        }
      } else {
        fs.rmSync(previousDir, { recursive: true, force: true });
      }
    }

    // Newly downloaded/installed variant is latest; any parked copy of the same variant is stale -> clean up to free disk space
    try {
      const staleParkedDir = getParkedEngineDir(this.engineId, variant);
      if (fs.existsSync(staleParkedDir)) {
        fs.rmSync(staleParkedDir, { recursive: true, force: true });
      }
    } catch (cleanError) {
      logMessage(
        `Py-engine failed to clean stale parked runtime: ${cleanError}`,
        'warning',
      );
    }
    logMessage('Py-engine installed and self-check passed', 'info');
  }

  private async rollback(hadPrevious: boolean): Promise<void> {
    const currentDir = getEngineDir(this.engineId);
    const previousDir = getPyEnginePreviousDir(this.engineId);

    // Shut down first to release handles on the failed current/ directory
    await shutdownPythonRuntime();

    if (fs.existsSync(currentDir)) {
      fs.rmSync(currentDir, { recursive: true, force: true });
    }

    if (hadPrevious && fs.existsSync(previousDir)) {
      // Old package directory contains its manifest; restoring the whole directory restores the version stamp
      fs.renameSync(previousDir, currentDir);
      try {
        await getPythonRuntimeManager().ensureStarted(this.engineId);
        logMessage('Py-engine rolled back to previous version', 'info');
      } catch (restartError) {
        logMessage(
          `Py-engine rollback restart failed: ${restartError}`,
          'error',
        );
      }
    }
    // No previous version to roll back to (initial install failed): deleting current returns to uninstalled state (manifest disappears with directory)
  }
}

const downloaderInstances = new Map<PyEngineId, PyEngineDownloader>();

export function isPyEngineDownloadBusy(): boolean {
  return [...downloaderInstances.values()].some((instance) =>
    instance.isBusy(),
  );
}

export function getPyEngineDownloader(
  engineId: PyEngineId,
  mainWindow?: BrowserWindow,
): PyEngineDownloader {
  let instance = downloaderInstances.get(engineId);
  if (!instance) {
    instance = new PyEngineDownloader(engineId, mainWindow);
    downloaderInstances.set(engineId, instance);
  } else if (mainWindow) {
    instance.setMainWindow(mainWindow);
  }
  return instance;
}
