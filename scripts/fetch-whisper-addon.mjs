#!/usr/bin/env node
/**
 * Fetch prebuilt whisper.cpp native addons into extraResources/addons/ during build.
 *
 * addon.node is compiled for multiple platforms by the builder branch (.github/workflows/builder.yml)
 * of buxuku/whisper.cpp and published to the `latest` release (GitCode mirror: buxuku1/whisper.node).
 * This script resolves the host platform/architecture and corresponding artifacts into extraResources/addons/,
 * matching the "Download addon / Prepare addon" pre-package step in .github/workflows/release.yml,
 * allowing developers to fetch the addon for their current dev environment with one command
 * instead of compiling locally from source.
 *
 * Artifact mapping (consistent with the release.yml matrix):
 *   darwin arm64 -> addon-macos-arm64.node        => addon.node
 *                   addon-macos-arm64-coreml.node  => addon.coreml.node
 *   darwin x64   -> addon-macos-x64.node           => addon.node
 *   win32  x64   -> addon-windows-x64.node         => addon.node
 *                   addon-windows-vulkan.node.gz   => addon.vulkan.node (gunzip)
 *   linux  x64   -> addon-linux-x64.node           => addon.node
 *                   addon-linux-vulkan.node.gz     => addon.vulkan.node (gunzip)
 *
 * Usage:
 *   node scripts/fetch-whisper-addon.mjs                 # host platform/architecture
 *   node scripts/fetch-whisper-addon.mjs --arch=x64      # specify architecture (cross-packaging / CI matrix)
 *   node scripts/fetch-whisper-addon.mjs --source=gitcode --out=/tmp/addons
 *
 * Mirror sources (defaults to github, falling back automatically via github -> gh-proxy -> gitcode;
 * --source or env var ADDON_DOWNLOAD_SOURCE overrides the preferred source). Download / resign logic
 * is shared with fetch-sherpa-native.mjs via scripts/lib/native-download.mjs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadWithFallback,
  gunzip,
  resignMacNodes,
} from './lib/native-download.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Matches the default ADDON_REPO_SLUGS / download endpoints in main/helpers/addonDownloader.ts.
const RELEASE_TAG = 'latest';
const REPO_GITHUB = 'buxuku/whisper.cpp';
const REPO_GITCODE = 'buxuku1/whisper.node';
const GITHUB_BASE = 'https://github.com';
const GHPROXY_PREFIX = 'https://gh-proxy.com';
const GITCODE_BASE = 'https://gitcode.com';

// Minimum expected byte size for a single file: real addons are several MB; anything smaller indicates a 404/HTML placeholder.
const MIN_PLAUSIBLE_BYTES = 100 * 1024;

function parseArgs(argv) {
  const args = {};
  for (const a of argv) {
    const m = a.match(/^--([^=]+)=(.*)$/);
    if (m) args[m[1]] = m[2];
  }
  return args;
}

/** Direct download URL for a single asset from the given download source. */
function assetUrl(source, asset) {
  const github = `${GITHUB_BASE}/${REPO_GITHUB}/releases/download/${RELEASE_TAG}/${asset}`;
  if (source === 'gitcode') {
    return `${GITCODE_BASE}/${REPO_GITCODE}/releases/download/${RELEASE_TAG}/${asset}`;
  }
  if (source === 'ghproxy') {
    return `${GHPROXY_PREFIX}/${github}`;
  }
  return github;
}

/** Preferred source + fallbacks for remaining sources (deduplicated). */
function buildUrls(asset, preferred) {
  const order = {
    github: ['github', 'ghproxy', 'gitcode'],
    ghproxy: ['ghproxy', 'github', 'gitcode'],
    gitcode: ['gitcode', 'ghproxy', 'github'],
  }[preferred] || ['github', 'ghproxy', 'gitcode'];
  return order.map((s) => assetUrl(s, asset));
}

/** Host platform/architecture -> list of artifacts to download and place (consistent with the release.yml matrix). */
function resolveTargets(platform, arch) {
  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return [
        { asset: 'addon-macos-arm64.node', out: 'addon.node' },
        { asset: 'addon-macos-arm64-coreml.node', out: 'addon.coreml.node' },
      ];
    }
    if (arch === 'x64') {
      return [{ asset: 'addon-macos-x64.node', out: 'addon.node' }];
    }
    throw new Error(`Unsupported macOS arch: ${arch}`);
  }
  if (platform === 'win32') {
    // Windows only publishes x64 (arm64 hosts run under x64 emulation).
    return [
      { asset: 'addon-windows-x64.node', out: 'addon.node' },
      {
        asset: 'addon-windows-vulkan.node.gz',
        out: 'addon.vulkan.node',
        gunzip: true,
      },
    ];
  }
  if (platform === 'linux') {
    if (arch !== 'x64') {
      throw new Error(
        `Only linux-x64 prebuilt addon is published (got ${arch}); build it locally instead`,
      );
    }
    return [
      { asset: 'addon-linux-x64.node', out: 'addon.node' },
      {
        asset: 'addon-linux-vulkan.node.gz',
        out: 'addon.vulkan.node',
        gunzip: true,
      },
    ];
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

function assertPlausible(file, label) {
  const size = fs.statSync(file).size;
  if (size < MIN_PLAUSIBLE_BYTES) {
    const head = fs.readFileSync(file).subarray(0, 80).toString('utf8');
    throw new Error(
      `${label} looks invalid (${size} bytes), aborting. First bytes: ${head}`,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const platform = process.platform;
  const arch = args.arch || process.env.BUILD_ARCH || process.arch;
  const source = args.source || process.env.ADDON_DOWNLOAD_SOURCE || 'github';
  const outDir = args.out
    ? path.resolve(args.out)
    : path.join(root, 'extraResources', 'addons');

  const targets = resolveTargets(platform, arch);
  fs.mkdirSync(outDir, { recursive: true });

  console.log(
    `Fetching whisper addon for ${platform}-${arch} (source=${source}) -> ${outDir}`,
  );

  for (const t of targets) {
    const tmp = path.join(os.tmpdir(), `smartsub-${t.asset}`);
    console.log(`Fetching ${t.asset} ...`);
    const hit = await downloadWithFallback(buildUrls(t.asset, source), tmp);
    assertPlausible(tmp, t.asset);

    const destPath = path.join(outDir, t.out);
    if (t.gunzip) {
      await gunzip(tmp, destPath);
    } else {
      fs.copyFileSync(tmp, destPath);
    }
    fs.rmSync(tmp, { force: true });
    assertPlausible(destPath, t.out);
    console.log(`  ${t.out}  <-  ${hit}`);
  }

  resignMacNodes(outDir);

  console.log(`whisper addon ready at ${outDir} (${platform}-${arch})`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
