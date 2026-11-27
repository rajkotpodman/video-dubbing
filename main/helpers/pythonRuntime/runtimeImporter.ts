import fs from 'fs';
import path from 'path';
import type { PyEngineManifest, PyEngineVariant } from '../../../types/engine';
import { isProtocolSupported } from './protocolSupport';

/**
 * If extraction/copying produces single- or multi-level wrapper directories (e.g., faster-whisper/python.exe or runtime/bin/python3),
 * automatically flatten them to the stagingDir root (detecting up to 3 levels of nesting).
 */
export function normalizeStagingLayout(stagingDir: string): void {
  for (let i = 0; i < 3; i++) {
    if (
      fs.existsSync(path.join(stagingDir, 'main.py')) &&
      fs.existsSync(path.join(stagingDir, 'site-packages'))
    ) {
      break;
    }
    const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
    const subdirs = entries.filter(
      (e) =>
        e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('__'),
    );
    if (subdirs.length === 1) {
      const singleSubdir = path.join(stagingDir, subdirs[0].name);
      const innerEntries = fs.readdirSync(singleSubdir);
      for (const entry of innerEntries) {
        fs.renameSync(
          path.join(singleSubdir, entry),
          path.join(stagingDir, entry),
        );
      }
      fs.rmdirSync(singleSubdir);
    } else {
      break;
    }
  }
}

/** Read manifest.json from any runtime directory (pure function, no Electron dependency). */
export function readEngineManifestFromDir(
  runtimeDir: string,
): PyEngineManifest | null {
  const p = path.join(runtimeDir, 'manifest.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as PyEngineManifest;
  } catch {
    return null;
  }
}

export const readManifestFromDir = readEngineManifestFromDir;

/**
 * Heuristically detect the target CPU architecture of a binary executable (supports Mach-O 64-bit/universal, ELF 64-bit, PE 64-bit).
 */
export function detectBinaryArch(
  binaryPath: string,
): 'x64' | 'arm64' | 'universal' | 'unknown' {
  if (!fs.existsSync(binaryPath)) return 'unknown';
  try {
    const fd = fs.openSync(binaryPath, 'r');
    const buf = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
    fs.closeSync(fd);
    if (bytesRead < 16) return 'unknown';

    // 1. Mach-O (macOS)
    // 64-bit Little Endian (common for x86_64 / arm64 macOS)
    if (
      buf[0] === 0xcf &&
      buf[1] === 0xfa &&
      buf[2] === 0xed &&
      buf[3] === 0xfe
    ) {
      const cpu = buf.readUInt32LE(4);
      if (cpu === 0x01000007) return 'x64';
      if (cpu === 0x0100000c) return 'arm64';
      return 'unknown';
    }
    // Universal binary / FAT Mach-O
    if (
      (buf[0] === 0xca &&
        buf[1] === 0xfe &&
        buf[2] === 0xba &&
        buf[3] === 0xbe) ||
      (buf[0] === 0xbe && buf[1] === 0xba && buf[2] === 0xfe && buf[3] === 0xca)
    ) {
      return 'universal';
    }

    // 2. ELF (Linux)
    if (
      buf[0] === 0x7f &&
      buf[1] === 0x45 &&
      buf[2] === 0x4c &&
      buf[3] === 0x46
    ) {
      if (bytesRead >= 20) {
        const machine = buf.readUInt16LE(18);
        if (machine === 0x3e) return 'x64';
        if (machine === 0xb7) return 'arm64';
      }
      return 'unknown';
    }

    // 3. PE (Windows)
    if (buf[0] === 0x4d && buf[1] === 0x5a) {
      if (bytesRead >= 64) {
        const peOffset = buf.readUInt32LE(0x3c);
        const fd2 = fs.openSync(binaryPath, 'r');
        const peBuf = Buffer.alloc(8);
        fs.readSync(fd2, peBuf, 0, 8, peOffset);
        fs.closeSync(fd2);
        if (
          peBuf[0] === 0x50 &&
          peBuf[1] === 0x45 &&
          peBuf[2] === 0 &&
          peBuf[3] === 0
        ) {
          const machine = peBuf.readUInt16LE(4);
          if (machine === 0x8664) return 'x64';
          if (machine === 0xaa64) return 'arm64';
        }
      }
      return 'unknown';
    }

    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Parse dynamic version info from _version.py in the package (dynamic fallback when manifest.json is missing). */
export function extractEmbeddedPythonVersion(stagingDir: string): {
  engineVersion?: string;
  protocolVersion?: number;
} {
  const versionFile = path.join(stagingDir, '_version.py');
  if (!fs.existsSync(versionFile)) return {};
  try {
    const content = fs.readFileSync(versionFile, 'utf8');
    const engineMatch = content.match(/ENGINE_VERSION\s*=\s*["']([^"']+)["']/);
    const protocolMatch = content.match(/PROTOCOL_VERSION\s*=\s*(\d+)/);
    return {
      engineVersion: engineMatch?.[1],
      protocolVersion: protocolMatch ? Number(protocolMatch[1]) : undefined,
    };
  } catch {
    return {};
  }
}

export interface CompatibilityCheckResult {
  ok: boolean;
  variant: PyEngineVariant;
  platform: string;
  pkgManifest: PyEngineManifest | null;
  error?: string;
}

/**
 * Verify compatibility of the runtime extracted to stagingDir with the target platform and current system.
 *
 * Checks:
 * 1. Compare package manifest.platform with the current system platform (getPyEngineArtifactSuffix)
 * 2. OS interpreter format guard (win32 requires python.exe; unix requires bin/python3)
 * 3. Interpreter architecture guard (compare arm64 / x64 to prevent cross-arch mix-ups on macOS/Linux)
 * 4. Integrity check (interpreter, main.py, and site-packages must all be present)
 * 5. Variant detection (manifest.variant > inferred from site-packages/nvidia > cpu fallback)
 * 6. Variant availability check (e.g., macOS does not support CUDA GPU runtime)
 * 7. Protocol version range check (older apps block installing future incompatible protocol engines)
 */
export function verifyRuntimeCompatibility(input: {
  stagingDir: string;
  currentPlatform: string;
  currentOs?: string;
  currentArch?: string;
}): CompatibilityCheckResult {
  const { stagingDir, currentPlatform } = input;
  const currentOs = input.currentOs ?? process.platform;
  const currentArch = input.currentArch ?? process.arch;
  const pkgManifest = readEngineManifestFromDir(stagingDir);

  // 1. Explicit platform check
  if (pkgManifest?.platform && pkgManifest.platform !== currentPlatform) {
    return {
      ok: false,
      variant: 'cpu',
      platform: currentPlatform,
      pkgManifest,
      error: `Selected runtime does not match the current system (package platform: ${pkgManifest.platform}, current system: ${currentPlatform})`,
    };
  }

  // 2. Interpreter format guard
  const hasWinExe = fs.existsSync(path.join(stagingDir, 'python.exe'));
  const hasUnixBin = fs.existsSync(path.join(stagingDir, 'bin', 'python3'));
  if (currentOs === 'win32' && !hasWinExe && hasUnixBin) {
    return {
      ok: false,
      variant: 'cpu',
      platform: currentPlatform,
      pkgManifest,
      error: 'Selected runtime is for macOS/Linux and cannot run on Windows',
    };
  }
  if (currentOs !== 'win32' && hasWinExe && !hasUnixBin) {
    return {
      ok: false,
      variant: 'cpu',
      platform: currentPlatform,
      pkgManifest,
      error: 'Selected runtime is for Windows and cannot run on the current system',
    };
  }

  // 3. Interpreter architecture guard (check Mach-O / ELF / PE target architecture)
  const binaryPath =
    currentOs === 'win32'
      ? path.join(stagingDir, 'python.exe')
      : path.join(stagingDir, 'bin', 'python3');
  if (fs.existsSync(binaryPath)) {
    const detectedArch = detectBinaryArch(binaryPath);
    if (
      detectedArch !== 'unknown' &&
      detectedArch !== 'universal' &&
      detectedArch !== currentArch
    ) {
      return {
        ok: false,
        variant: 'cpu',
        platform: currentPlatform,
        pkgManifest,
        error: `Selected runtime architecture does not match the current system (package architecture: ${detectedArch}, current system: ${currentArch})`,
      };
    }
  }

  // 4. Core file integrity
  const interpreterIntact = currentOs === 'win32' ? hasWinExe : hasUnixBin;
  const mainPyExists = fs.existsSync(path.join(stagingDir, 'main.py'));
  const sitePackagesExists = fs.existsSync(
    path.join(stagingDir, 'site-packages'),
  );

  if (!interpreterIntact || !mainPyExists || !sitePackagesExists) {
    return {
      ok: false,
      variant: 'cpu',
      platform: currentPlatform,
      pkgManifest,
      error: 'Invalid runtime package: missing Python interpreter, main.py, or site-packages',
    };
  }

  // 5. Variant inference
  let variant: PyEngineVariant;
  if (
    pkgManifest?.variant &&
    (pkgManifest.variant === 'cuda' || pkgManifest.variant === 'cpu')
  ) {
    variant = pkgManifest.variant;
  } else if (fs.existsSync(path.join(stagingDir, 'site-packages', 'nvidia'))) {
    variant = 'cuda';
  } else {
    variant = 'cpu';
  }

  // 6. Variant platform support (macOS does not support CUDA)
  const cudaSupported = currentOs === 'win32' || currentOs === 'linux';
  if (variant === 'cuda' && !cudaSupported) {
    return {
      ok: false,
      variant,
      platform: currentPlatform,
      pkgManifest,
      error: `The current OS (${currentOs}) does not support the CUDA GPU runtime; please use the CPU runtime`,
    };
  }

  // 7. Protocol version range check (prefer pkgManifest, then stagingDir/_version.py)
  const effectiveProtocol =
    pkgManifest?.protocolVersion ??
    extractEmbeddedPythonVersion(stagingDir).protocolVersion;
  if (
    effectiveProtocol !== undefined &&
    !isProtocolSupported(effectiveProtocol)
  ) {
    return {
      ok: false,
      variant,
      platform: currentPlatform,
      pkgManifest,
      error: `Runtime protocol version (v${effectiveProtocol}) is incompatible with the current client; please upgrade the client first`,
    };
  }

  return {
    ok: true,
    variant,
    platform: currentPlatform,
    pkgManifest,
  };
}

/** Assemble the final PyEngineManifest after import */
export function buildImportedManifest(input: {
  pkgManifest: PyEngineManifest | null;
  currentPlatform: string;
  variant: PyEngineVariant;
  engineId?: string;
  sha256?: string;
  installedAt?: string;
  stagingDir?: string;
}): PyEngineManifest {
  const { pkgManifest, currentPlatform, variant, stagingDir } = input;
  const embeddedMeta = stagingDir
    ? extractEmbeddedPythonVersion(stagingDir)
    : {};
  const engineVersion =
    pkgManifest?.engineVersion ||
    pkgManifest?.version ||
    embeddedMeta.engineVersion ||
    'latest';
  const protocolVersion =
    pkgManifest?.protocolVersion || embeddedMeta.protocolVersion || 1;

  return {
    version: engineVersion,
    platform: currentPlatform,
    sha256: input.sha256 ?? pkgManifest?.sha256 ?? '',
    installedAt: input.installedAt ?? new Date().toISOString(),
    engineVersion,
    protocolVersion,
    builtAt: pkgManifest?.builtAt || new Date().toISOString(),
    gitSha: pkgManifest?.gitSha,
    engineId: input.engineId || 'faster-whisper',
    pythonAbi: pkgManifest?.pythonAbi || 'cp312',
    variant,
  };
}
