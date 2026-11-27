#!/usr/bin/env node
/**
 * Crash diagnostic smoke test: verify in real Electron that "crashes are visible and crash loops can be broken".
 *
 * How it works: bundle modules under main/helpers/crash into CJS via esbuild, pass to smoke-main.cjs (Electron main process)
 * to load, trigger a real native crash using boom fixtures (scripts/crash/boom, real native addons loaded via process.dlopen),
 * and then inspect dumps, event files, and assertions out-of-process.
 * This covers the layer unit tests cannot reach: whether crashReporter actually starts, whether dumps land in the expected directory,
 * whether child-process-gone reason / exitCode are classified accurately across platforms,
 * and whether a restart can suppress the crashing backend based on dump + in-flight marks.
 *
 * Usage: node scripts/crash/smoke.mjs [scenario ...]   (runs all scenarios by default)
 * Scenarios:
 *   utility-crash        process.crash() inside utilityProcess: child-process-gone classification, dump, app logs;
 *                        on Linux, child processes inherit core hardening from the main process at spawn and exit quickly after crash
 *   main-crash           Main process loads boom-segv (access violation): dump and summary (falls back to process.crash if boom is absent);
 *                        on Linux, also verifies the main process's own core hardening takes effect and exits quickly after crash
 *   utility-ill          Launch utilityProcess from app's utilityHost and load boom-ill (illegal instruction):
 *                        main process survives, exit is classified as ISA issue, stderr tail recorded in event, quick exit on Linux;
 *                        on Linux, runs again with SMARTSUB_KEEP_SYSTEM_CORE=true (main process not hardened) to verify utilityHost's own hardening independently
 *   restart-suppression  Three launches: crash with in-flight mark and illegal instruction -> detect abnormal exit on restart and suppress backend -> recover after reset
 * Environment variables:
 *   SMOKE_WORK_DIR=<dir>     Specify working directory (used by CI to upload failed scenarios); defaults to a random temp dir
 *   SMOKE_KEEP=1             Keep working directory
 *   SMOKE_NO_SANDBOX=1       Pass --no-sandbox to Electron (needed on Linux CI; still requires DISPLAY, run under xvfb-run in CI)
 *   SMOKE_ELECTRON=<path>    Directly specify Electron executable
 *   SMOKE_BOOM_DIR=<dir>     Use prebuilt boom fixtures instead of compiling on the fly
 *   SMOKE_REQUIRE_NATIVE=1   Fail if boom fixtures cannot be compiled (for CI); by default only scenarios needing them are skipped
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
// SMOKE_ELECTRON: directly specify Electron executable (when electron binary is not installed locally, or to test a different version)
const electronPath = process.env.SMOKE_ELECTRON || require('electron');

const ALL_SCENARIOS = [
  'utility-crash',
  'main-crash',
  'utility-ill',
  'restart-suppression',
  'whisper-probe',
];
/** Scenarios that cannot run without boom fixtures (main-crash falls back to process.crash, so it is not in this list) */
const NEEDS_BOOM = new Set([
  'utility-ill',
  'restart-suppression',
  'whisper-probe',
]);
const wanted = process.argv.slice(2);
const scenarios = wanted.length > 0 ? wanted : ALL_SCENARIOS;
for (const s of scenarios) {
  if (!ALL_SCENARIOS.includes(s)) {
    console.error(`Unknown scenario: ${s} (available: ${ALL_SCENARIOS.join(', ')})`);
    process.exit(2);
  }
}

const work = process.env.SMOKE_WORK_DIR
  ? path.resolve(process.env.SMOKE_WORK_DIR)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-crash-smoke-'));
fs.mkdirSync(work, { recursive: true });
const bundleDir = path.join(work, 'bundle');
const electronBundle = path.join(bundleDir, 'electron-side.cjs');
const nodeBundle = path.join(bundleDir, 'node-side.cjs');
let boomDir = null;

const failures = [];
let passed = 0;
async function check(name, run) {
  try {
    await run();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`  ✗ ${name}\n${error.stack || error}`);
  }
}

const IS_X64 = process.arch === 'x64';

/**
 * Build two CJS bundles:
 * - electron-side: loaded inside Electron by smoke-main.cjs; all stateful modules (nativeGuard, runLifecycle) must share a single instance,
 *   so they must be in the same bundle rather than bundled individually;
 * - node-side: used by this script itself to read dumps and events, without pulling in electron (which throws on require if the binary isn't installed).
 */
async function bundle() {
  const crash = (file) => `./main/helpers/crash/${file}`;
  const build = (contents, outfile, external) =>
    esbuild.build({
      stdin: {
        contents,
        resolveDir: root,
        loader: 'ts',
        sourcefile: 'smoke-entry.ts',
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external,
      logLevel: 'error',
    });
  await build(
    [
      `export * from '${crash('crashReporting')}';`,
      `export { listDumpFiles } from '${crash('crashDumps')}';`,
      `export { beginNativeCall, lookupSuppression, resetSuppressions, snapshotBreaker } from '${crash('nativeGuard')}';`,
      `export { getPreviousRunAssessment, getPreviousRunNotice, markCleanExit } from '${crash('runLifecycle')}';`,
      `export { partitionCandidates, describeSuppressed } from '${crash('addonSuppression')}';`,
      `export { spawnUtilityHost } from '${crash('utilityHost')}';`,
      `export { runWhisperProbe } from '${crash('whisperProbe')}';`,
    ].join('\n'),
    electronBundle,
    ['electron'],
  );
  await build(
    [
      `export { listDumpFiles } from '${crash('crashDumps')}';`,
      `export { summarizeMinidumpFile, classifySummaryException } from '${crash('minidumpSummary')}';`,
    ].join('\n'),
    nodeBundle,
    [],
  );
}

/** Compile boom fixtures. Returns null on failure (caller decides whether to skip or fail). */
function buildBoom() {
  if (process.env.SMOKE_BOOM_DIR) return process.env.SMOKE_BOOM_DIR;
  const out = path.join(work, 'boom');
  const script = path.join(
    here,
    'boom',
    'build.' + (process.platform === 'win32' ? 'ps1' : 'sh'),
  );
  let result;
  if (process.platform === 'win32') {
    // Both runners may exist: prefer PowerShell 7, fall back to built-in 5.1
    for (const shell of ['pwsh', 'powershell']) {
      result = spawnSync(
        shell,
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-Out',
          out,
        ],
        { encoding: 'utf8' },
      );
      if (!result.error) break;
    }
  } else {
    result = spawnSync('bash', [script, out], { encoding: 'utf8' });
  }
  const built = ['boom-ill', 'boom-segv'].every((name) =>
    fs.existsSync(path.join(out, `${name}.node`)),
  );
  if (result.status !== 0 || !built) {
    console.error(
      `boom fixture compilation failed (exit code ${result.status}):\n${String(result.stdout).slice(-800)}\n${String(result.stderr).slice(-800)}`,
    );
    return null;
  }
  return out;
}

/** Launch Electron to run a scenario, returning exit info and result file contents. */
function runScenario(
  scenario,
  { dirName = scenario, timeoutMs = 90_000, env: extraEnv = {} } = {},
) {
  const scenarioDir = path.join(work, dirName);
  fs.mkdirSync(scenarioDir, { recursive: true });
  const args = [path.join(here, 'smoke-main.cjs')];
  if (process.env.SMOKE_NO_SANDBOX === '1') args.unshift('--no-sandbox');
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(electronPath, args, {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        SMOKE_SCENARIO: scenario,
        SMOKE_WORK: scenarioDir,
        SMOKE_BUNDLE: electronBundle,
        SMOKE_BOOM_DIR: boomDir || '',
        // Product main-process hardening is enabled by default, unaffected by an outer shell env var of the same name; scenarios disabling it pass it explicitly via env
        VIDEO_DUBBING_KEEP_SYSTEM_CORE: undefined,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    // Record whether it was killed by our timeout: being killed by timeout does not count as "process crashed and exited on its own"
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const resultFile = path.join(scenarioDir, `result-${scenario}.json`);
      const result = fs.existsSync(resultFile)
        ? JSON.parse(fs.readFileSync(resultFile, 'utf8'))
        : null;
      resolve({
        exit: { code, signal, ms: Date.now() - started, timedOut },
        result,
        output,
        dir: scenarioDir,
      });
    });
  });
}

const tools = () => require(nodeBundle);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for dump to appear and finish writing (Crashpad may keep writing after process exit; require size unchanged across two checks). */
async function waitForDumps(dir, timeoutMs, { settle = false } = {}) {
  const { listDumpFiles } = tools();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const dumps = listDumpFiles(dir);
    if (dumps.length > 0) {
      if (!settle) return dumps;
      await sleep(400);
      const again = listDumpFiles(dir);
      if (
        again.length === dumps.length &&
        again.every((d, i) => d.size === dumps[i].size && d.size > 0)
      ) {
        return again;
      }
    } else {
      await sleep(100);
    }
  }
  return [];
}

function readEvents(dir) {
  const file = path.join(dir, 'userData', 'logs', 'crash-events.jsonl');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

const expectedOs = { win32: 'windows', darwin: 'macos', linux: 'linux' }[
  process.platform
];

/**
 * Linux: should exit quickly after crash. With pipe-based core_pattern, an unhardened failure hangs for tens of seconds
 * or never exits (killed by timeout); 10s leaves margin for slow machines while staying well below the failure mode.
 */
const QUICK_EXIT_MS = 10_000;

/** Parse coredump_filter hex text into a number; returns NaN if unreadable so assertions fail with the raw text. */
const filterValue = (text) => parseInt(String(text), 16);

/** This harness script's own coredump_filter: unhardened child processes inherit it unchanged (Linux). */
const harnessCoreFilter = () =>
  fs.readFileSync('/proc/self/coredump_filter', 'utf8').trim();

/**
 * Linux: check core settings read by the worker from utilityHost just before crashing, plus how fast it exited after crash.
 * Check pre-crash hardening first, then post-crash exit timing: keeping them separate pinpoints which step failed.
 */
async function checkLinuxWorkerHardening(r, label) {
  // Use the value read by the worker itself right before crashing (sampling on host after armed is subject to host event-loop delay)
  const view = r.exit.workerSelfView;
  const filter =
    view && typeof view.filter === 'string' ? parseInt(view.filter, 16) : null;
  const limitOne = /Max core file size 1 /.test(String(view?.limit));
  await check(
    `${label}worker self-check shows core settings hardened right before crash (coredump_filter=0 or RLIMIT_CORE=1)`,
    () => {
      assert.ok(
        filter === 0 || limitOne,
        `worker self-view ${JSON.stringify(view)}; host samples atArmed=${r.exit.coreLimitAtArmed} after=${r.exit.coreLimitBeforeCrash}; logs: ${JSON.stringify(r.logs)}`,
      );
    },
  );
  await check(`${label}hardening took effect, exited within 5s after crash`, () => {
    assert.ok(
      r.exit.msAfterCrash >= 0 && r.exit.msAfterCrash < 5000,
      `exited ${r.exit.msAfterCrash} ms after crash (proc state at timeout: ${r.exit.procStateAtTimeout}); worker self-view ${JSON.stringify(view)}; logs: ${JSON.stringify(r.logs)}`,
    );
  });
}

const handlers = {
  async 'utility-crash'() {
    const run = await runScenario('utility-crash');
    const r = run.result;
    await check('scenario finished and wrote result', () => {
      assert.ok(r, `no result file. output:\n${run.output.slice(-1500)}`);
      assert.equal(run.exit.code, 0);
    });
    if (!r) return;
    await check(
      'crashReporter started with dump dir at userData/crash-dumps',
      () => {
        assert.equal(r.reporterStarted, true);
        assert.equal(
          path.normalize(r.crashDumpsPath),
          path.normalize(r.expectedCrashDumpsDir),
        );
        assert.ok(
          path
            .normalize(r.crashDumpsPath)
            .endsWith(path.join('userData', 'crash-dumps')),
        );
      },
    );
    await check(
      'app layer received child-process-gone; configured serviceName appears in name field',
      () => {
        assert.ok(r.gone.length >= 1, JSON.stringify(r.gone));
        // Observed: details.serviceName is Chromium's node.mojom.NodeService; our name is in details.name
        const ours = r.gone.find((g) => g.name === 'smoke-crash');
        assert.ok(ours, JSON.stringify(r.gone));
        assert.equal(ours.type, 'Utility');
      },
    );
    await check('crash-events.jsonl has event classified as crash', () => {
      const ev = r.events.find(
        (e) => e.source === 'child-process-gone' && e.name === 'smoke-crash',
      );
      assert.ok(ev, JSON.stringify(r.events));
      assert.equal(ev.classification.isCrash, true, JSON.stringify(ev));
      assert.equal(ev.reason, 'crashed');
      assert.equal(ev.platform, process.platform);
      // Real exit code is restored instead of 0xFFFF7003 when Crashpad is disabled
      assert.notEqual(ev.classification.kind, 'crashpad-lost-code');
    });
    await check('same event also logged to app log channel (error level)', () => {
      const line = r.logs.find((l) => l.message.includes('smoke-crash'));
      assert.ok(line, JSON.stringify(r.logs));
      assert.equal(line.level, 'error');
    });
    await check('dump produced and summarizer can read exception and utility child process info', () => {
      assert.ok(r.dumps.length >= 1, 'no dump');
      const s = tools().summarizeMinidumpFile(r.dumps[0]);
      assert.ok(s, 'dump could not be parsed');
      assert.equal(s.os, expectedOs);
      assert.ok(s.exception, JSON.stringify(s));
      assert.ok(s.moduleCount > 0);
      console.log(
        `    · dump ${(s.bytes / 1024).toFixed(0)} KB, exception ${s.exception.name || s.exception.codeHex}, fault module ${s.faultModule?.name ?? 'unparsed'}`,
      );
    });
    if (process.platform === 'linux') {
      // This scenario bypasses utilityHost, so the only way the child exits quickly is inheriting main process's core hardening
      await check(
        'Linux: direct utilityProcess inherits coredump_filter=0 from main process and exits quickly after crash',
        () => {
          assert.equal(
            filterValue(r.exit.coreFilterAtSpawn),
            0,
            `child coredump_filter=${r.exit.coreFilterAtSpawn}; main ${JSON.stringify(r.coreDumpShrink)} filter=${r.coreFilter}`,
          );
          assert.ok(
            !r.exit.timedOut && r.exit.ms >= 0 && r.exit.ms < QUICK_EXIT_MS,
            `exit=${JSON.stringify(r.exit)}`,
          );
        },
      );
    }
    console.log(
      `    · observed: exit=${JSON.stringify(r.exit)} gone=${JSON.stringify(r.gone)}\n    · classification: ${JSON.stringify(r.events[0]?.classification)}`,
    );
  },

  async 'main-crash'() {
    const run = await runScenario('main-crash');
    const r = run.result;
    const dir = path.join(run.dir, 'userData', 'crash-dumps');
    await check('main process crash: process exits abnormally on its own (not killed by timeout)', () => {
      assert.ok(
        run.exit.code !== 0 || run.exit.signal !== null,
        `exit info: ${JSON.stringify(run.exit)}`,
      );
      assert.equal(
        run.exit.timedOut,
        false,
        `did not exit after crash, killed by timeout: ${JSON.stringify(run.exit)}`,
      );
    });
    await check(
      process.platform === 'linux'
        ? 'Linux: main process shrank its own core before crash (coredump_filter=0) and exited quickly'
        : 'Non-Linux: core settings untouched',
      () => {
        assert.ok(r, `no result file. output:\n${run.output.slice(-1500)}`);
        if (process.platform === 'linux') {
          assert.deepEqual(
            r.coreDumpShrink,
            { status: 'applied' },
            JSON.stringify(r.coreDumpShrink),
          );
          assert.equal(
            filterValue(r.coreFilter),
            0,
            `main process coredump_filter=${r.coreFilter}`,
          );
          assert.ok(
            run.exit.ms < QUICK_EXIT_MS,
            `exited ${run.exit.ms} ms after crash: ${JSON.stringify(run.exit)}`,
          );
        } else {
          assert.deepEqual(r.coreDumpShrink, {
            status: 'skipped',
            reason: 'not-linux',
          });
          assert.equal(r.coreFilter, null);
        }
      },
    );
    const dumps = await waitForDumps(dir, 15_000);
    await check('main process crash left dump in expected directory', () => {
      assert.ok(dumps.length >= 1, `no .dmp in directory ${dir}`);
    });
    if (dumps.length === 0) return;
    await check('dump exception parsed and classified as access violation, not ISA issue', () => {
      const { summarizeMinidumpFile, classifySummaryException } = tools();
      const s = summarizeMinidumpFile(dumps[0].file);
      assert.ok(s, 'dump could not be parsed');
      assert.ok(s.exception, JSON.stringify(s));
      const c = classifySummaryException(s);
      assert.ok(c && c.isCrash, JSON.stringify(c));
      assert.equal(c.isIsa, false, JSON.stringify(c));
      assert.equal(c.kind, 'access-violation', JSON.stringify(c));
      console.log(
        `    · trigger ${run.result?.via ?? '?'}; exit ${JSON.stringify(run.exit)}; dump ${(s.bytes / 1024 / 1024).toFixed(1)} MB, exception ${s.exception.name || s.exception.codeHex} (${c.kind})`,
      );
    });
  },

  async 'whisper-probe'() {
    const run = await runScenario('whisper-probe');
    await check(
      'diagnostic worker native crash preserves main process and evidence',
      () => {
        assert.equal(run.exit.code, 0, run.output.slice(-2000));
        assert.ok(run.result, run.output.slice(-2000));
        assert.equal(run.result.report.status, 'exited');
        assert.equal(run.result.report.phase, 'loading-addon');
        assert.notEqual(run.result.report.exit.kind, 'clean');
        assert.equal(run.result.recovery.status, 'error');
        assert.match(run.result.recovery.error, /missing-addon/);
        assert.ok(run.result.events.some((e) => e.source === 'utility-exit'));
      },
    );
  },

  async 'utility-ill'() {
    const run = await runScenario('utility-ill');
    const r = run.result;
    await check('main process survives child crash and completes scenario', () => {
      assert.ok(r, `no result file. output:\n${run.output.slice(-1500)}`);
      assert.equal(run.exit.code, 0, run.output.slice(-1500));
      assert.ok(!r.exit.timedOut, 'timed out waiting for host exit');
    });
    if (!r) return;
    const info = r.exit.info;
    // Windows: utilityProcess exit event converts NTSTATUS to double and loses low bits (observed on windows-latest:
    // 18446744072635810000 for both illegal instruction and access violation), so host can only detect "crash", not ISA;
    // see child-process-gone (int32, accurate) and dump below for ISA detection
    const lossyHostCode = (c) => c.realCodeLost === true && c.isIsa === false;
    await check(
      'host classifies exit as crash (and identifies ISA issue when specific exception code is preserved)',
      () => {
        assert.ok(info, JSON.stringify(r.exit));
        assert.equal(info.killedByUs, false);
        assert.equal(info.classification.abnormal, true, JSON.stringify(info));
        assert.equal(info.classification.isCrash, true, JSON.stringify(info));
        if (lossyHostCode(info.classification)) {
          assert.equal(process.platform, 'win32', JSON.stringify(info));
          assert.equal(info.classification.kind, 'crash-unknown');
        } else {
          assert.equal(info.classification.isIsa, true, JSON.stringify(info));
          assert.equal(info.classification.kind, 'illegal-instruction');
        }
      },
    );
    await check('stderr tail captured (last clues before native crash)', () => {
      assert.ok(
        info.stderrTail.includes(
          'about to load the illegal-instruction module',
        ),
        JSON.stringify(info.stderrTail),
      );
    });
    await check(
      'crash-events contains host utility-exit event with stderr and classification',
      () => {
        const ev = r.events.find(
          (e) => e.source === 'utility-exit' && e.name === 'smoke-ill',
        );
        assert.ok(ev, JSON.stringify(r.events));
        assert.equal(ev.classification.isCrash, true);
        assert.ok(
          ev.classification.isIsa === true || lossyHostCode(ev.classification),
          JSON.stringify(ev),
        );
        assert.ok(String(ev.detail).includes('illegal-instruction module'));
      },
    );
    await check('app-layer child-process-gone also classified as ISA crash', () => {
      const ev = r.events.find(
        (e) => e.source === 'child-process-gone' && e.name === 'smoke-ill',
      );
      assert.ok(ev, JSON.stringify(r.events));
      assert.equal(ev.classification.isIsa, true, JSON.stringify(ev));
      assert.notEqual(ev.classification.kind, 'crashpad-lost-code');
    });
    await check('dump exception is illegal instruction (corroborates exit code classification)', () => {
      assert.ok(r.dumps.length >= 1, 'no dump');
      const { summarizeMinidumpFile, classifySummaryException } = tools();
      const s = summarizeMinidumpFile(r.dumps[0]);
      assert.ok(s?.exception, JSON.stringify(s));
      const c = classifySummaryException(s);
      assert.ok(c && c.isIsa, JSON.stringify({ exception: s.exception, c }));
      console.log(`    · dump exception ${s.exception.name || s.exception.codeHex}`);
    });
    if (process.platform === 'linux') {
      await check(
        'Linux: main process shrank its own core before crash (child process inherits from this)',
        () => {
          assert.deepEqual(
            r.coreDumpShrink,
            { status: 'applied' },
            JSON.stringify(r.coreDumpShrink),
          );
          assert.equal(
            filterValue(r.coreFilter),
            0,
            `main process coredump_filter=${r.coreFilter}`,
          );
        },
      );
      await checkLinuxWorkerHardening(r, 'Linux: ');
    }
    console.log(
      `    · observed: host exit code=${info?.code}, ${r.exit.msAfterCrash} ms after crash${r.exit.workerSelfView ? `; worker pre-crash self-view ${JSON.stringify(r.exit.workerSelfView)}` : ''}\n    · classification: ${JSON.stringify(info?.classification)}\n    · gone=${JSON.stringify(r.gone)}`,
    );

    if (process.platform === 'linux') {
      // Disable switch: when main process is not hardened (keeps system default), utilityHost's two hardening layers for worker still work independently
      const keep = await runScenario('utility-ill', {
        dirName: 'utility-ill-keep-core',
        env: { VIDEO_DUBBING_KEEP_SYSTEM_CORE: 'true' },
      });
      const k = keep.result;
      await check(
        'Linux (VIDEO_DUBBING_KEEP_SYSTEM_CORE=true): main process preserves system default core settings without hardening',
        () => {
          assert.ok(k, `no result file. output:\n${keep.output.slice(-1500)}`);
          assert.equal(keep.exit.code, 0, keep.output.slice(-1500));
          assert.deepEqual(
            k.coreDumpShrink,
            { status: 'skipped', reason: 'kept-by-env' },
            JSON.stringify(k.coreDumpShrink),
          );
          // Main process unchanged: matches this harness script itself (inherited by child processes by default)
          assert.equal(k.coreFilter, harnessCoreFilter());
        },
      );
      if (k) await checkLinuxWorkerHardening(k, 'Linux (main process unhardened): ');
      console.log(
        `    · observed (main process unhardened): main process filter=${k?.coreFilter} (harness ${harnessCoreFilter()}), ${k?.exit.msAfterCrash} ms after crash; worker pre-crash self-view ${JSON.stringify(k?.exit.workerSelfView)}`,
      );
    }
  },

  async 'restart-suppression'() {
    // Three launches share one userData
    const first = await runScenario('restart-crash', { dirName: 'restart' });
    const dir = first.dir;
    await check('1st launch: after recording in-flight mark, main process crashes on illegal instruction', () => {
      assert.ok(
        first.exit.code !== 0 || first.exit.signal !== null,
        JSON.stringify(first.exit),
      );
      assert.equal(
        first.exit.timedOut,
        false,
        `did not exit after crash, killed by timeout: ${JSON.stringify(first.exit)}`,
      );
      const state = first.result?.state;
      assert.ok(state, `no result. output:\n${first.output.slice(-1500)}`);
      assert.equal(state.cleanExit, false);
      assert.equal(state.inFlight.length, 1);
      assert.equal(state.inFlight[0].candidateKey, 'builtin:cpu');
    });
    if (process.platform === 'linux') {
      await check(
        'Linux: main process exits quickly after illegal instruction (relies on main process core hardening, not smoke harness)',
        () => {
          assert.deepEqual(
            first.result?.coreDumpShrink,
            { status: 'applied' },
            JSON.stringify(first.result?.coreDumpShrink),
          );
          assert.ok(
            first.exit.ms < QUICK_EXIT_MS,
            `exited ${first.exit.ms} ms after crash: ${JSON.stringify(first.exit)}`,
          );
        },
      );
    }
    const dumps = await waitForDumps(
      path.join(dir, 'userData', 'crash-dumps'),
      20_000,
      {
        settle: true,
      },
    );
    await check('dump was left behind and finished writing', () => {
      assert.ok(dumps.length >= 1, 'no dump');
    });
    if (dumps.length === 0) return;
    const stateFile = path.join(dir, 'userData', 'crash-state.json');
    await check(
      'state file remains after crash, marked as unclean exit with in-flight mark',
      () => {
        const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(state.cleanExit, false);
        assert.equal(state.inFlight.length, 1);
      },
    );

    const second = await runScenario('restart-check', { dirName: 'restart' });
    const r = second.result;
    await check('2nd launch: scenario finishes normally', () => {
      assert.ok(r, `no result. output:\n${second.output.slice(-1500)}`);
      assert.equal(second.exit.code, 0, second.output.slice(-1500));
    });
    if (!r) return;
    await check('previous abnormal exit detected with new dump + in-flight mark as evidence', () => {
      assert.equal(r.assessment.status, 'abnormal');
      assert.ok(
        r.assessment.evidence.includes('dump'),
        JSON.stringify(r.assessment.evidence),
      );
      assert.ok(r.assessment.evidence.includes('in-flight'));
      assert.equal(r.assessment.inFlight[0].candidateKey, 'builtin:cpu');
      const dump = r.assessment.newDumps[0];
      assert.ok(dump, 'no new dump read');
      assert.equal(
        dump.classification?.isIsa,
        true,
        JSON.stringify(dump.classification),
      );
    });
    await check(
      'backend suppressed: strong evidence, illegal instruction; x64 suppresses entire prebuilt family, other arches suppress only this candidate',
      () => {
        const s = r.suppression;
        assert.ok(s, 'no suppression record');
        assert.equal(s.reason, 'isa');
        assert.equal(s.evidence, 'strong');
        assert.equal(
          s.scope,
          IS_X64 ? 'family' : 'candidate',
          JSON.stringify(s),
        );
      },
    );
    await check('loader candidate filtering: suppressed candidate is skipped with reason', () => {
      assert.equal(r.usable, 0);
      assert.equal(r.skipped, 1);
      assert.match(r.skippedReason, /Suppressed after a previous run/);
    });
    await check('startup notice includes "auto-disabled" backend', () => {
      assert.ok(r.notice, 'no startup notice');
      assert.ok(r.notice.suppressed?.length >= 1, JSON.stringify(r.notice));
    });
    await check('crash-events recorded previous-run event', () => {
      assert.ok(
        r.events.some((e) => e.source === 'previous-run'),
        JSON.stringify(r.events),
      );
    });
    await check('suppression table written to state file and visible in diagnostic snapshot', () => {
      assert.ok(r.stateAfterStart.breaker.suppressions.length >= 1);
      assert.ok(r.snapshot.suppressions.length >= 1);
    });
    await check('manual reset: clears suppression and makes candidate usable again', () => {
      assert.ok(r.cleared >= 1);
      assert.equal(r.afterReset, null);
    });
    await check(
      'after 2nd launch exits cleanly, state file records cleanExit and empty suppression table',
      () => {
        const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(state.cleanExit, true);
        assert.equal(state.breaker.suppressions.length, 0);
      },
    );

    const third = await runScenario('restart-clean', { dirName: 'restart' });
    const c = third.result;
    await check('3rd launch: previous exit was clean, no notice or suppression', () => {
      assert.ok(c, `no result. output:\n${third.output.slice(-1500)}`);
      assert.equal(c.assessment.status, 'clean');
      assert.equal(c.notice, null);
      assert.equal(c.suppression, null);
    });
    console.log(
      `    · suppression: ${JSON.stringify(r.suppression)}\n    · notice: ${JSON.stringify(r.notice)}\n    · candidate filter: ${r.skippedReason}\n    · new dump classification: ${JSON.stringify(r.assessment.newDumps[0]?.classification)}`,
    );
  },
};

console.log(
  `Crash diagnostic smoke test · ${process.platform}/${process.arch} · work dir ${work}`,
);
await bundle();

if (scenarios.some((s) => s === 'main-crash' || NEEDS_BOOM.has(s))) {
  boomDir = buildBoom();
  if (!boomDir && process.env.SMOKE_REQUIRE_NATIVE === '1') {
    failures.push('boom fixture compilation failed (SMOKE_REQUIRE_NATIVE=1)');
  }
}

for (const scenario of scenarios) {
  console.log(`\n=== scenario: ${scenario} ===`);
  if (NEEDS_BOOM.has(scenario) && !boomDir) {
    console.log(
      '  - skip: no boom fixture (requires C compiler; SMOKE_REQUIRE_NATIVE=1 treats this as failure in CI)',
    );
    continue;
  }
  try {
    await handlers[scenario]();
  } catch (error) {
    failures.push(`${scenario} threw exception`);
    console.error(error.stack || error);
  }
}

if (process.env.SMOKE_KEEP !== '1') {
  try {
    // On Windows, Crashpad's handler process may still hold a lock on the newly written dump; retry a few times, and don't fail the run if cleanup fails
    fs.rmSync(work, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 300,
    });
  } catch (error) {
    console.warn(`Could not clean up work dir (${work}): ${error.message}`);
  }
} else console.log(`\nWork dir kept: ${work}`);

if (failures.length > 0) {
  console.error(
    `\nSmoke test failed (${failures.length}):\n  - ${failures.join('\n  - ')}`,
  );
  process.exit(1);
}
console.log(`\nSmoke test passed: ${passed} checks`);
