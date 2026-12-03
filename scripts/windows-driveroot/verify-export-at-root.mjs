#!/usr/bin/env node
/**
 * issue #590 assertion: when a video is in a drive-letter root, exporting
 * subtitles through the staged publishing process must succeed.
 *
 * This runs the application's real implementation, not a copy (loaded directly
 * from the .ts source through ../windows-nonascii/ts-require.cjs).
 * The call chain matches main/helpers/taskRuns/adapters.ts:
 *   exportSubtitles()  desired = path.join(<video directory>, `${name}.srt`)
 *   publish()          createComposeOutput(desired, [video]) →
 *                      copyIndependent(source subtitles, output.staged)
 *                      → output.publish() → output.cleanup()
 * <video directory> is wrapFileObject().directory = path.dirname(filePath):
 * a video in the root of F:\ has directory `F:\`.
 *
 * Run three groups on each writable volume root:
 *   - the video is directly in the drive-letter root (#590 scenario);
 *   - the video is in a subfolder of the drive-letter root (control; users
 *     report that this case works);
 *   - ensureDirectorySync acts directly on the volume root and on directories
 *     that do not yet exist below the root (the videoDownload/scheduler.ts
 *     download catalog uses the same primitive).
 * Before the fix (createComposeOutput called fs.mkdirSync(parent, { recursive: true })
 * directly), the first group consistently failed with
 * `EPERM: operation not permitted, mkdir 'D:\\'`, while the others passed.
 * Everything should pass after the fix, and no .smartsub-compose-* staging
 * directory should remain.
 *
 * Skip directly when the platform has no drive-letter root. Set DRIVE_ROOTS
 * to specify a directory for a local rehearsal.
 * Exit code: any failed assertion returns a nonzero status.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  RUN_ID,
  appendSummary,
  cell,
  createChecks,
  describeError,
  driveRoots,
  fileSystemOf,
  machineInfo,
  writableRoot,
} from './lib.mjs';

const require = createRequire(import.meta.url);
const { requireRepoTs } = require('../windows-nonascii/ts-require.cjs');
const { createComposeOutput } = requireRepoTs(
  'main/helpers/compose/composeOutput.ts',
);
const { ensureDirectorySync } = requireRepoTs(
  'main/helpers/ensureDirectory.ts',
);
const { copyIndependent } = requireRepoTs('main/helpers/taskRuns/artifacts.ts');

const SRT = '1\n00:00:00,000 --> 00:00:01,000\nhello\n';
const isWindows = process.platform === 'win32';
const sameFile = (a, b) =>
  isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;

console.log(
  `machine: ${JSON.stringify({ ...machineInfo(), libuv: process.versions.uv })}`,
);

const roots = driveRoots();
if (!roots.length) {
  console.log(
    'SKIP  no drive roots on this platform (drive letters exist only on Windows; set DRIVE_ROOTS to rehearse)',
  );
  process.exit(0);
}

/** adapters.ts inside publish() call chain(verifyInput Hooks only exist within the task context,Omit here). */
async function publishLikeExportStage(source, desired, inputs) {
  const output = createComposeOutput(desired, inputs);
  try {
    await copyIndependent(source, output.staged);
    return await output.publish(new AbortController().signal);
  } finally {
    output.cleanup();
  }
}

const checks = createChecks();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-issue590-'));
let counter = 0;

async function runCase(label, videoDir, { precreate }) {
  const id = `${RUN_ID}-${counter++}`;
  const made = [];
  try {
    if (precreate) {
      fs.mkdirSync(videoDir);
      made.push(videoDir);
    }
    const video = path.join(videoDir, `${id}.mp4`);
    fs.writeFileSync(video, 'video bytes', { flag: 'wx' });
    made.push(video);
    // wrapFileObject().directory,and exportSubtitles() inside desired
    const directory = path.dirname(video);
    const desired = path.join(directory, `${id}.srt`);
    const source = path.join(scratch, `${id}.srt`);
    fs.writeFileSync(source, SRT);

    let published;
    try {
      published = await publishLikeExportStage(source, desired, [video]);
    } catch (error) {
      console.log(
        String(error.stack || error)
          .split('\n')
          .slice(0, 6)
          .join('\n'),
      );
      checks.check(label, false, `export threw ${describeError(error)}`);
      return;
    }
    made.push(published);

    const problems = [];
    if (!sameFile(published, desired))
      problems.push(`published to ${published}, expected ${desired}`);
    if (!fs.existsSync(published) || fs.readFileSync(published, 'utf8') !== SRT)
      problems.push('published subtitle is missing or has different content');
    if (fs.readFileSync(video, 'utf8') !== 'video bytes')
      problems.push('the source video was modified');
    const leftovers = fs
      .readdirSync(directory)
      .filter((name) => name.startsWith('.video-dubbing-compose-'));
    if (leftovers.length)
      problems.push(`left staging directories behind: ${leftovers.join(', ')}`);
    checks.check(
      label,
      problems.length === 0,
      problems.join('; ') || `published ${published}`,
    );
  } finally {
    // Clear the temporary directory first(Failed runs may leave),Delete the files and subdirectories created by this use case
    if (fs.existsSync(videoDir))
      for (const entry of fs.readdirSync(videoDir, { withFileTypes: true }))
        if (entry.isDirectory() && entry.name.startsWith('.video-dubbing-compose-'))
          fs.rmSync(path.join(videoDir, entry.name), {
            recursive: true,
            force: true,
          });
    for (const item of made.reverse())
      fs.rmSync(item, { recursive: true, force: true });
  }
}

/** Download catalog (videoDownload/scheduler.ts) using the same primitive: the root itself and multi-level directories that do not yet exist under the volume root. */
function checkEnsureDirectory(root, volume) {
  const top = path.join(root, `${RUN_ID}-ensure`);
  const nested = path.join(top, 'a', 'b');
  try {
    try {
      ensureDirectorySync(root);
      checks.check(
        `ensureDirectorySync on the existing drive root ${root} (${volume})`,
        true,
        'no error',
      );
    } catch (error) {
      checks.check(
        `ensureDirectorySync on the existing drive root ${root} (${volume})`,
        false,
        `threw ${describeError(error)}`,
      );
    }
    try {
      ensureDirectorySync(nested);
      ensureDirectorySync(nested);
      checks.check(
        `ensureDirectorySync creates missing folders under ${root}  [control]`,
        fs.statSync(nested).isDirectory(),
        nested,
      );
    } catch (error) {
      checks.check(
        `ensureDirectorySync creates missing folders under ${root}  [control]`,
        false,
        `threw ${describeError(error)}`,
      );
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
}

let usable = 0;
try {
  for (const root of roots) {
    const volume = fileSystemOf(root) ?? 'unknown';
    console.log(`\n== ${root} (file system: ${volume}) ==`);
    const writable = writableRoot(root);
    if (!writable.ok) {
      checks.note(
        `skip ${root}: not writable by this account (${writable.reason})`,
      );
      continue;
    }
    usable++;
    await runCase(
      `export with the video in the drive root ${root} (${volume})`,
      root,
      {
        precreate: false,
      },
    );
    await runCase(
      `export with the video in a sub-folder of ${root} (${volume})  [control]`,
      path.join(root, `${RUN_ID}-dir`),
      { precreate: true },
    );
    checkEnsureDirectory(root, volume);
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

if (!usable) {
  checks.check('at least one writable drive root', false, 'nothing to test');
}

appendSummary(
  [
    `### Export at a drive root (Node ${process.version}, libuv ${process.versions.uv})`,
    '',
    '| Check | Result | Detail |',
    '| --- | --- | --- |',
    ...checks.rows.map(
      (row) =>
        `| ${cell(row.name)} | ${row.ok ? 'PASS' : 'FAIL'} | ${cell(row.detail)} |`,
    ),
  ].join('\n'),
);
process.exitCode = checks.failed ? 1 : 0;
