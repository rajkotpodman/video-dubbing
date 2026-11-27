// Prevent the video compositing preview from turning completely black on Windows (see renderer/lib/jassub/syncCanvasGuard.ts for root cause),
// verified on the real build artifact: open the compose page and check inside the JASSUB Worker:
//   1. Windows UA: guard is installed, and the canvas attributes passed by the renderer to native getContext do not contain desynchronized: true;
//   2. Non-Windows UA: guard is not installed, so upstream still passes desynchronized: true.
// Unit tests can only prove the guard logic itself; whether webpack splits the guard into the Worker entry
// and executes it before the renderer can only be verified by running the built artifact.
//
// To observe what actually reaches native getContext, temporarily prepend a recording hook to the Worker entry chunk
// (closer to native than the guard, so it records the attributes after the guard adjusts them), and restore it right after;
// Ctrl-C / kill also restores it, and it only restores if the file was rewritten by us so it won't overwrite other processes (such as a parallel yarn build).
// If killed forcefully with SIGKILL before restoring: the next run clears the leftover hook and warns; scripts/check-jassub-worker-guard.mjs
// will also report any leftover hook.
// Run `yarn build` first; execute with `yarn test:e2e:compose-sync-canvas`.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { _electron, expect } from '@playwright/test';
import { waitForAppPage } from './app-page.mjs';

// Only production builds have the Worker chunk as a static file on disk.
if (!process.argv.includes('--production')) process.argv.push('--production');

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) VideoDubbing/3.9.0 Chrome/124.0.6367.243 Electron/30.5.1 Safari/537.36';
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) VideoDubbing/3.9.0 Chrome/124.0.6367.243 Electron/30.5.1 Safari/537.36';
const SCENARIOS = [
  { name: 'Windows', userAgent: WINDOWS_UA, isWindows: true },
  { name: 'macOS', userAgent: MAC_UA, isWindows: false },
];

const HOOK_MARK = '/*video-dubbing-e2e-getContext-recorder*/';
const HOOK =
  `${HOOK_MARK};(()=>{const native=OffscreenCanvas.prototype.getContext;` +
  'globalThis.__videoDubbingE2eRequests=[];' +
  'OffscreenCanvas.prototype.getContext=function(type,attributes,...rest){' +
  "if(attributes&&typeof attributes==='object')" +
  'globalThis.__videoDubbingE2eRequests.push({type,desynchronized:attributes.desynchronized});' +
  'return native.call(this,type,attributes,...rest)}})();\n';

const chunksDir = path.resolve('app/_next/static/chunks');
const workerChunk = (await fs.readdir(chunksDir).catch(() => [])).find((name) =>
  /^jassub-worker\..+\.js$/.test(name),
);
assert.ok(
  workerChunk,
  `JASSUB Worker build artifact not found (${chunksDir}/jassub-worker.*.js); please run yarn build first`,
);
const workerChunkPath = path.join(chunksDir, workerChunk);
const onDisk = await fs.readFile(workerChunkPath, 'utf8');
// A previous run killed with SIGKILL may have left the hook inside the chunk: strip it first and treat the rest as pristine.
const leftover = onDisk.startsWith(HOOK_MARK);
const pristine = leftover
  ? onDisk.replace(
      new RegExp(`^${HOOK_MARK.replace(/[*/]/g, '\\$&')}[^\\n]*\\n`),
      '',
    )
  : onDisk;
if (leftover)
  console.warn(
    'Cleared leftover recording hook in JASSUB Worker chunk from a previously interrupted e2e run',
  );

// Only restore when the file is still in the state we rewrote it to: if another process (e.g. parallel yarn build) rewrote it, do not overwrite.
function restoreWorkerChunk() {
  try {
    if (readFileSync(workerChunkPath, 'utf8').startsWith(HOOK_MARK))
      writeFileSync(workerChunkPath, pristine);
  } catch {
    // File is gone (rebuilding): nothing to restore.
  }
}
// Temporary directory (video, subtitles, and Electron profile), assigned after setup.
let output;
// 'exit' only runs synchronously; finally does not run on signal interruption, so clean up the temporary directory here as well.
function cleanUpOnExit() {
  restoreWorkerChunk();
  if (!output) return;
  try {
    rmSync(output, { recursive: true, force: true });
  } catch {
    // Best effort: Electron may not have been killed by Playwright's exit hook yet and may still be writing inside.
  }
}
// Ctrl-C / kill must explicitly call process.exit, otherwise Node exits immediately and the exit hook will not run;
// Electron is killed by Playwright's own exit hook.
// Register the hook before writing so it can be restored at any point after the hook is written.
process.once('exit', cleanUpOnExit);
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
])
  process.once(signal, () => process.exit(code));

output = await fs.mkdtemp(
  path.join(os.tmpdir(), 'smartsub-compose-sync-canvas-e2e-'),
);
const media = path.join(output, 'sync-canvas.mp4');
const subtitle = path.join(output, 'sync-canvas.srt');
execFileSync(ffmpeg, [
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=black:s=640x360:r=25:d=3',
  '-c:v',
  'libx264',
  '-pix_fmt',
  'yuv420p',
  media,
]);
await fs.writeFile(
  subtitle,
  '1\n00:00:00,000 --> 00:00:03,000\nSmartSub Sync Canvas 123\n',
);

async function probeJassubWorker({ name, userAgent }) {
  const app = await _electron.launch({
    args: [
      '.',
      process.env.VIDEO_DUBBING_RENDERER_PORT || '8888',
      `--user-data-dir=${path.join(output, `profile-${name}`)}`,
    ],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  try {
    const page = await app.firstWindow();
    page.on('dialog', (dialog) => {
      if (dialog.type() !== 'beforeunload')
        void dialog.dismiss().catch(() => {});
    });
    page.setDefaultTimeout(30000);
    await waitForAppPage(page);
    await page.getByRole('button', { name: 'skip', exact: true }).click();
    // Override UA before creating the Worker (the Worker inherits the UA of the page that created it).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setUserAgentOverride', { userAgent });
    await page.evaluate(
      ({ media, subtitle }) =>
        window.next.router.push(
          `/zh/subtitleMerge/?video=${encodeURIComponent(media)}&subtitle=${encodeURIComponent(subtitle)}`,
        ),
      { media, subtitle },
    );
    await expect
      .poll(() => page.evaluate(() => Boolean(window.__jassubPreview)), {
        timeout: 120000,
      })
      .toBe(true);
    const worker = page.workers().find((w) => /jassub-worker/.test(w.url()));
    assert.ok(
      worker,
      `JASSUB Worker not found: ${page.workers().map((w) => w.url())}`,
    );
    return await worker.evaluate(() => ({
      windowsUserAgent: /Windows/.test(navigator.userAgent),
      guardInstalled: Boolean(
        OffscreenCanvas.prototype.getContext[
          Symbol.for('video-dubbing.syncCanvasGuard')
        ],
      ),
      requests: globalThis.__videoDubbingE2eRequests ?? [],
    }));
  } finally {
    await app.close().catch(() => {});
  }
}

const results = [];
try {
  await fs.writeFile(workerChunkPath, HOOK + pristine);
  for (const scenario of SCENARIOS) {
    const probe = await probeJassubWorker(scenario);
    results.push({ scenario: scenario.name, ...probe });
    const label = `[${scenario.name}] ${JSON.stringify(probe)}`;
    assert.equal(
      probe.windowsUserAgent,
      scenario.isWindows,
      `UA override did not reach Worker: ${label}`,
    );
    assert.equal(
      probe.guardInstalled,
      scenario.isWindows,
      `Guard ${scenario.isWindows ? 'was not' : 'should not be'} installed in JASSUB Worker: ${label}`,
    );
    assert.ok(
      probe.requests.length > 0,
      `No getContext calls recorded (did the logging hook or Worker entry change?): ${label}`,
    );
    if (scenario.isWindows) {
      assert.deepEqual(
        probe.requests.filter((request) => request.desynchronized),
        [],
        `Renderer on Windows still requested native desynchronized: true: ${label}`,
      );
    } else {
      assert.ok(
        probe.requests.some((request) => request.desynchronized === true),
        `Upstream on non-Windows should request desynchronized: true (did upstream change?): ${label}`,
      );
    }
  }
  console.log(
    'compose sync-canvas e2e passed:',
    JSON.stringify(results, null, 2),
  );
} finally {
  restoreWorkerChunk();
  await fs.rm(output, { recursive: true, force: true });
}
