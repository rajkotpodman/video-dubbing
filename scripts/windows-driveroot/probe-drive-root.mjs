#!/usr/bin/env node
/**
 * Drive-letter root-directory probe (issue #590): reproduction only;
 * it does not assert application behavior.
 *
 * On an actual drive root (C:\, D:\, etc.), use Node's built-in fs module to
 * record the result of each operation and answer two questions:
 *  1. What happens when fs.mkdir(root, { recursive: true }) is called on an
 *     existing volume root? Node documentation says Windows will fail; record
 *     the actual error code and compare it with an existing subdirectory.
 *  2. Is writing in the drive-letter root allowed? Test creating a file,
 *     mkdtemp, and a hard link directly in the root.
 *
 * Skip directly when the platform has no drive-letter roots. Set DRIVE_ROOTS
 * to specify a directory for a local rehearsal.
 * Exit code: return 1 when all candidate roots are unwritable (the probe is
 * not reliable).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  RUN_ID,
  appendSummary,
  cell,
  describeError,
  driveRoots,
  fileSystemOf,
  machineInfo,
  writableRoot,
} from './lib.mjs';

const info = { ...machineInfo(), libuv: process.versions.uv };
console.log(`machine: ${JSON.stringify(info)}`);

const roots = driveRoots();
if (!roots.length) {
  console.log(
    'SKIP  no drive roots on this platform (drive letters exist only on Windows; set DRIVE_ROOTS to rehearse)',
  );
  process.exit(0);
}

const MKDIR_ROOT = 'mkdirSync(root, { recursive: true })';
const WRITE_FILE = 'writeFileSync(root\\file)';
const results = [];
const unusable = [];

async function record(root, volume, step, action) {
  let ok = true;
  let detail = 'ok';
  try {
    detail = (await action()) ?? 'ok';
  } catch (error) {
    ok = false;
    detail = describeError(error);
  }
  results.push({ root, volume, step, ok, detail });
  console.log(
    `${ok ? 'OK  ' : 'FAIL'}  ${root}  ${step}${ok ? '' : `\n        ${detail}`}`,
  );
}

for (const root of roots) {
  const volume = fileSystemOf(root) ?? 'unknown';
  console.log(`\n== ${root} (file system: ${volume}) ==`);
  const writable = writableRoot(root);
  if (!writable.ok) {
    console.log(`SKIP  not writable by this account: ${writable.reason}`);
    unusable.push(`${root} (${writable.reason})`);
    continue;
  }
  const made = [];
  try {
    await record(root, volume, 'stat(root).isDirectory()', () =>
      String(fs.statSync(root).isDirectory()),
    );
    await record(root, volume, MKDIR_ROOT, () => {
      fs.mkdirSync(root, { recursive: true });
    });
    await record(
      root,
      volume,
      'fs.promises.mkdir(root, { recursive: true })',
      () => fs.promises.mkdir(root, { recursive: true }),
    );
    await record(root, volume, 'mkdirSync(root)  [not recursive]', () => {
      fs.mkdirSync(root);
    });

    // Control: an existing normal subdirectory makes recursive mkdir idempotent.
    const sub = path.join(root, `${RUN_ID}-dir`);
    made.push(sub);
    fs.mkdirSync(sub);
    await record(
      root,
      volume,
      'mkdirSync(existing sub-folder, { recursive: true })',
      () => {
        fs.mkdirSync(sub, { recursive: true });
      },
    );

    // Does the system allow writing in the root directory?
    const file = path.join(root, `${RUN_ID}-file.txt`);
    made.push(file);
    await record(root, volume, WRITE_FILE, () => {
      fs.writeFileSync(file, 'probe', { flag: 'wx' });
    });
    await record(root, volume, 'mkdtempSync(root\\.smartsub-probe-)', () => {
      const dir = fs.mkdtempSync(path.join(root, '.smartsub-probe-'));
      made.push(dir);
      return dir;
    });
    const link = path.join(root, `${RUN_ID}-link.txt`);
    made.push(link);
    await record(
      root,
      volume,
      'linkSync(file, root\\link)  [hard link]',
      () => {
        fs.linkSync(file, link);
      },
    );

    // Repair idea: stat first, then only create the directory when it is missing.
    await record(
      root,
      volume,
      'guarded: mkdir only when the directory is missing',
      () => {
        if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory())
          fs.mkdirSync(root, { recursive: true });
      },
    );
  } finally {
    for (const item of made.reverse())
      fs.rmSync(item, { recursive: true, force: true });
  }
}

const usable = [...new Set(results.map((r) => r.root))];
console.log('\n== conclusion ==');
const lines = [];
for (const root of usable) {
  const mkdirRoot = results.find(
    (r) => r.root === root && r.step === MKDIR_ROOT,
  );
  const write = results.find((r) => r.root === root && r.step === WRITE_FILE);
  const text =
    mkdirRoot && !mkdirRoot.ok && write?.ok
      ? `${root}  mkdir(recursive) on the root FAILS (${mkdirRoot.detail}) while creating files there WORKS: the limit is confined to mkdir on an existing volume root`
      : mkdirRoot?.ok
        ? `${root}  mkdir(recursive) on the root succeeded: not reproduced on this volume`
        : `${root}  inconclusive (mkdir: ${mkdirRoot?.detail}; write: ${write?.detail})`;
  lines.push(text);
  console.log(text);
}

const rows = results.map(
  (r) =>
    `| \`${cell(r.root)}\` (${cell(r.volume)}) | \`${cell(r.step)}\` | ${
      r.ok ? 'OK' : 'FAIL'
    } | ${r.ok ? '' : cell(r.detail)} |`,
);
appendSummary(
  [
    `### Drive-root probe (Node ${process.version}, libuv ${process.versions.uv}, Windows ${info.release})`,
    '',
    '| Volume | Operation | Result | Error |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...lines.map((line) => `- ${cell(line)}`),
    ...(unusable.length
      ? ['', `Skipped (not writable): ${cell(unusable.join('; '))}`]
      : []),
  ].join('\n'),
);

if (!usable.length) {
  console.error('no writable drive root: the probe cannot say anything');
  process.exitCode = 1;
}
