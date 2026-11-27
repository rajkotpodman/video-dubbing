/**
 * Shared native dependency download utilities for build time.
 *
 * Both fetch-sherpa-native.mjs and fetch-whisper-addon.mjs pull files from GitHub / GitCode
 * Releases, verify checksums as needed, and (on macOS) rewrite @rpath and ad-hoc re-sign.
 * Extracting these shared helpers avoids duplicating download/re-signing logic across both
 * scripts. Pure Node built-in modules only, no third-party dependencies.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const USER_AGENT = 'SmartSub-Build';
const REQUEST_TIMEOUT_MS = 60000;

function pickProtocol(url) {
  return new URL(url).protocol === 'http:' ? http : https;
}

/** Download a single URL to dest, automatically following redirects; throws on 4xx/5xx. */
export function download(url, dest) {
  return new Promise((resolve, reject) => {
    const req = pickProtocol(url).get(
      url,
      { headers: { 'User-Agent': USER_AGENT } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          download(res.headers.location, dest).then(resolve).catch(reject);
          return;
        }
        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          return;
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
      },
    );
    req.on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('Request timeout'));
    });
  });
}

/** Try a list of mirror URLs in sequence; returns the first URL that succeeds, or throws the last error if all fail. */
export async function downloadWithFallback(urls, dest, log = console.warn) {
  let lastError;
  for (const url of urls) {
    try {
      await download(url, dest);
      return url;
    } catch (error) {
      lastError = error;
      log(`download failed (${url}): ${error.message || error}`);
    }
  }
  throw lastError || new Error('All download sources failed');
}

/** Fetch text content (e.g. .sha256 checksum files), automatically following redirects. */
export function fetchText(url) {
  return new Promise((resolve, reject) => {
    pickProtocol(url)
      .get(url, { headers: { 'User-Agent': USER_AGENT } }, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          fetchText(res.headers.location).then(resolve).catch(reject);
          return;
        }
        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

export function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').toLowerCase();
}

/** gunzip srcPath -> destPath. */
export function gunzip(srcPath, destPath) {
  return new Promise((resolve, reject) => {
    const read = fs.createReadStream(srcPath);
    const write = fs.createWriteStream(destPath);
    read
      .pipe(zlib.createGunzip())
      .pipe(write)
      .on('finish', resolve)
      .on('error', reject);
  });
}

/**
 * macOS: rewrite @rpath dependencies on .node/.dylib files to @loader_path (same-directory resolution)
 * and ad-hoc re-sign them. Statically linked artifacts (such as the whisper addon) have no @rpath
 * dependencies, so only ad-hoc re-signing is done to allow direct dlopen in dev; electron-builder
 * overwrites this with an official signature during packaging. Skipped on non-macOS platforms.
 */
export function resignMacNodes(dir) {
  if (process.platform !== 'darwin') return;
  if (!fs.existsSync(dir)) return;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.node') || f.endsWith('.dylib'));
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      const otool = execFileSync('otool', ['-L', full]).toString();
      for (const line of otool.split('\n')) {
        const m = line.trim().match(/^@rpath\/(\S+)\s/);
        if (m) {
          execFileSync('install_name_tool', [
            '-change',
            `@rpath/${m[1]}`,
            `@loader_path/${m[1]}`,
            full,
          ]);
        }
      }
    } catch (e) {
      console.warn(`otool/install_name_tool skipped for ${f}: ${e}`);
    }
  }
  for (const f of files) {
    try {
      execFileSync('codesign', ['--force', '--sign', '-', path.join(dir, f)]);
    } catch (e) {
      console.warn(`ad-hoc codesign skipped for ${f}: ${e}`);
    }
  }
}
