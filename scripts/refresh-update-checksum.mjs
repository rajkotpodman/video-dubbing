#!/usr/bin/env node
/**
 * Refresh the installer checksum in latest.yml after code signing.
 *
 * Code signing rewrites the installer (appending signature data), which changes the file's SHA-512.
 * After downloading an update, electron-updater verifies the file against the sha512 in latest.yml
 * and rejects installation on mismatch, so it must be recalculated from the signed file after every signing.
 *
 * Usage:
 *   node scripts/refresh-update-checksum.mjs \
 *     --yml dist/latest.yml \
 *     --unsigned dist/Video-Dubbing_Windows_3.10.2_x64.exe \
 *     --signed signed/Video-Dubbing_Windows_3.10.2_x64.exe
 *
 * Any of the following conditions will exit non-zero, failing the release rather than publishing bad checksums:
 *   - The unsigned installer's sha512 cannot be found in latest.yml (wrong file referenced)
 *   - The file contents before and after signing are identical (signing did not take effect)
 *
 * Performs plain string replacement instead of parsing and re-serializing YAML, leaving all other content in latest.yml intact.
 */
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Checksum format used by electron-updater: base64-encoded SHA-512.
 * Also returns the byte size for latest.yml entries that include a size field.
 * Uses streaming reads to avoid loading a multi-hundred-MB installer completely into memory.
 */
export async function fingerprint(file) {
  const hash = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha512: hash.digest('base64'), size };
}

/**
 * Replace the pre-signing checksum in yml text with the post-signing checksum.
 * @param {string} text latest.yml content
 * @param {{ sha512: string, size: number }} before Unsigned installer
 * @param {{ sha512: string, size: number }} after Signed installer
 * @returns {{ text: string, digestReplacements: number, sizeReplacements: number }}
 */
export function refreshYaml(text, before, after) {
  if (before.sha512 === after.sha512) {
    throw new Error(
      'The signed installer is byte-identical to the unsigned one, so signing did not change the file.',
    );
  }

  const parts = text.split(before.sha512);
  const digestReplacements = parts.length - 1;
  if (digestReplacements === 0) {
    throw new Error(
      'latest.yml does not contain the sha512 of the unsigned installer. Wrong yml or wrong installer?',
    );
  }

  // base64 contains + / =, so use split/join instead of regex to avoid escaping issues
  let next = parts.join(after.sha512);

  // latest.yml with differential updates has a size field; if absent, do nothing.
  let sizeReplacements = 0;
  const sizeLine = new RegExp(`^(\\s*size:\\s*)${before.size}(\\s*)$`, 'gm');
  next = next.replace(sizeLine, (_match, prefix, suffix) => {
    sizeReplacements += 1;
    return `${prefix}${after.size}${suffix}`;
  });

  return { text: next, digestReplacements, sizeReplacements };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`Bad arguments near "${key ?? ''}"`);
    }
    args[key.slice(2)] = value;
  }
  return args;
}

async function main(argv) {
  const { yml, unsigned, signed } = parseArgs(argv);
  if (!yml || !unsigned || !signed) {
    throw new Error(
      'Usage: refresh-update-checksum.mjs --yml <latest.yml> --unsigned <installer> --signed <installer>',
    );
  }

  const [before, after] = await Promise.all([
    fingerprint(unsigned),
    fingerprint(signed),
  ]);
  const result = refreshYaml(readFileSync(yml, 'utf8'), before, after);
  writeFileSync(yml, result.text);

  // Read back after writing to verify no old values remain
  const written = readFileSync(yml, 'utf8');
  if (!written.includes(after.sha512) || written.includes(before.sha512)) {
    throw new Error(`Verification after writing ${yml} failed.`);
  }

  console.log(
    `Refreshed ${yml}: sha512 ${before.sha512.slice(0, 12)}... -> ${after.sha512.slice(0, 12)}... ` +
      `(${result.digestReplacements} digest, ${result.sizeReplacements} size), ` +
      `installer ${before.size} -> ${after.size} bytes`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
