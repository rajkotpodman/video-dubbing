import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDirectorySync } from '../main/helpers/ensureDirectory';

function main() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'smartsub-ensure-directory-'),
  );
  const volumeRoot = path.join(root, 'volume-root');
  fs.mkdirSync(volumeRoot);

  // On Windows, calling mkdir on an existing volume root (F:\) can throw EPERM even with recursive: true
  // (issue #590). Here we treat volumeRoot as a volume root and make fs.mkdirSync throw EPERM on it;
  // additional paths appended to denied simulate a directory that does not exist and genuinely lacks creation permission.
  // For verification on a real volume root see .github/workflows/windows-driveroot.yml.
  const denied = new Set([volumeRoot]);
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = ((target: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (denied.has(path.resolve(String(target))))
      throw Object.assign(
        new Error(`EPERM: operation not permitted, mkdir '${target}'`),
        { code: 'EPERM', syscall: 'mkdir', path: String(target) },
      );
    return mkdir(target, options);
  }) as typeof fs.mkdirSync;

  try {
    // Precondition: the simulation works, and calling mkdir directly on the volume root throws EPERM.
    assert.throws(() => fs.mkdirSync(volumeRoot, { recursive: true }), {
      code: 'EPERM',
    });

    // Existing directory (volume root) does not trigger mkdir, keeping its contents intact.
    fs.writeFileSync(path.join(volumeRoot, 'keep.txt'), 'keep');
    ensureDirectorySync(volumeRoot);
    assert.equal(
      fs.readFileSync(path.join(volumeRoot, 'keep.txt'), 'utf8'),
      'keep',
    );

    // Non-existent directories (including multi-level parent directories) are created normally, and repeated calls do not fail.
    const nested = path.join(volumeRoot, 'a', 'b', 'c');
    ensureDirectorySync(nested);
    assert.ok(fs.statSync(nested).isDirectory());
    ensureDirectorySync(nested);

    // An error is still reported when the path is occupied by a file, and the file is left unmodified.
    const occupied = path.join(volumeRoot, 'occupied');
    fs.writeFileSync(occupied, 'file');
    assert.throws(
      () => ensureDirectorySync(occupied),
      (error: NodeJS.ErrnoException) =>
        error.code === 'EEXIST' || error.code === 'ENOTDIR',
    );
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'file');

    // When the directory does not exist and mkdir is genuinely denied, the error is thrown as usual instead of being swallowed as "already exists".
    const blocked = path.join(volumeRoot, 'blocked');
    denied.add(blocked);
    assert.throws(() => ensureDirectorySync(blocked), { code: 'EPERM' });
    assert.equal(fs.existsSync(blocked), false);
  } finally {
    fs.mkdirSync = mkdir;
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({
      checks:
        'existing directory (volume root whose mkdir fails with EPERM) left untouched, missing nested directories created, repeat calls, path occupied by a file still rejected, genuine mkdir failure on a missing directory still thrown',
    }),
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
