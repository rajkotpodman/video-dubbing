'use strict';
/**
 * Crash diagnostic smoke test Electron-side script (launched by smoke.mjs; not part of application code).
 *
 * Module loading order matches the application: set userData -> startCrashReporting() -> initCrashDiagnostics() after app ready,
 * then trigger a real native crash according to SMOKE_SCENARIO, write the observed results to result-<scenario>.json,
 * and let smoke.mjs read and assert on it after the process exits.
 *
 * All modules under test come from the same CJS SMOKE_BUNDLE: modules like nativeGuard and runLifecycle hold in-process state
 * and must have only a single instance; otherwise what is written by "mark in-flight" and read on startup reconciliation would differ.
 *
 * Environment variables: SMOKE_SCENARIO, SMOKE_WORK (working directory), SMOKE_BUNDLE (esbuild bundle),
 * SMOKE_BOOM_DIR (boom sample library directory, only needed for real native crash scenarios).
 * In addition, the product's own flag VIDEO_DUBBING_KEEP_SYSTEM_CORE is passed through: smoke.mjs uses it to disable the main process's system core hardening
 * so that the host wrapper's second layer of hardening for individual workers can be verified independently.
 */
const { app, utilityProcess } = require('electron');
const fs = require('fs');
const path = require('path');

const scenario = process.env.SMOKE_SCENARIO;
const work = process.env.SMOKE_WORK;
const bundle = process.env.SMOKE_BUNDLE;
const boomDir = process.env.SMOKE_BOOM_DIR || '';

if (!scenario || !work || !bundle) {
  console.error('missing SMOKE_SCENARIO / SMOKE_WORK / SMOKE_BUNDLE');
  process.exit(2);
}

const resultFile = path.join(work, `result-${scenario}.json`);
const writeResult = (data) =>
  fs.writeFileSync(resultFile, JSON.stringify(data, null, 2));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.setPath('userData', path.join(work, 'userData'));
app.dock?.hide();

const m = require(bundle);
// Consistent with bootstrap.ts: after userData, before any child process
m.startCrashReporting();

const logs = [];
const gone = [];
app.on('child-process-gone', (_event, details) => gone.push(details));

const boomFile = (name) => path.join(boomDir, `${name}.node`);

/**
 * Load the boom sample in this process: uses the same process.dlopen path as loading the whisper addon,
 * so the crash occurs inside napi_register_module_v1 after the library is loaded (with JS on the call stack).
 */
function dlopenBoom(name) {
  const file = boomFile(name);
  if (!boomDir || !fs.existsSync(file))
    throw new Error(`missing boom sample: ${file}`);
  process.dlopen({ exports: {} }, file);
}

function listDumps() {
  return m.listDumpFiles(m.getCrashDumpsDir()).map((d) => d.file);
}

function readEvents() {
  const file = m.getCrashEventsFile();
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

function readState() {
  const file = m.getRunStateFile();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

async function waitFor(predicate, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(50);
  }
  return false;
}

/**
 * Linux: read /proc/<pid|self>/coredump_filter (hexadecimal text).
 * On machines where core_pattern pipes core dumps to systemd-coredump / apport (such as GitHub runners),
 * a crashing process has to wait for the core dump to finish writing before exiting; the product sets the main process value to 0 in startCrashReporting, and child processes inherit it.
 * The smoke test does not set this on behalf of the product and only reads it for assertions, so fast exit in crash scenarios genuinely tests the product's hardening.
 */
function readCoreFilter(target) {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readFileSync(`/proc/${target}/coredump_filter`, 'utf8').trim();
  } catch (error) {
    return `unreadable: ${error.code || error.message}`;
  }
}

/** Linux: read the core soft limit in /proc/<pid>/limits (sampled from the host side for diagnostics only; do not assert on it). */
function readCoreLimit(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  try {
    const line = fs
      .readFileSync(`/proc/${pid}/limits`, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('Max core file size'));
    return line ? line.replace(/\s+/g, ' ') : null;
  } catch (error) {
    return `unreadable: ${error.code || error.message}`;
  }
}

/** Linux: current process state (S sleeping / D disk sleep / Z zombie ...), used to see where it is stuck if it fails to exit after a crash. */
function readProcState(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  try {
    const line = fs
      .readFileSync(`/proc/${pid}/status`, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('State:'));
    return line ? line.replace(/\s+/g, ' ') : null;
  } catch (error) {
    return `unreadable: ${error.code || error.message}`;
  }
}

/** Trigger a real native crash in a utilityProcess (Electron's process.crash is available in child processes). */
async function crashUtility(serviceName) {
  const workerFile = path.join(work, `crash-worker-${serviceName}.js`);
  fs.writeFileSync(
    workerFile,
    'setTimeout(() => process.crash(), 100);\nsetInterval(() => {}, 1000);\n',
  );
  // Intentionally bypass the host wrapper and do not harden it: this scenario checks Electron's native crash reporting to the application layer,
  // and verifies that relying solely on the main process's own core hardening allows spawned child processes to exit quickly (child processes inherit coredump_filter).
  const child = utilityProcess.fork(workerFile, [], {
    serviceName,
    stdio: 'pipe',
  });
  let coreFilterAtSpawn = null;
  child.once('spawn', () => {
    if (child.pid !== undefined) coreFilterAtSpawn = readCoreFilter(child.pid);
  });
  const started = Date.now();
  const exit = await new Promise((resolve) => {
    child.once('exit', (code) => resolve({ code, ms: Date.now() - started }));
    setTimeout(() => resolve({ code: null, ms: -1, timedOut: true }), 30000);
  });
  return { ...exit, coreFilterAtSpawn };
}

/**
 * Start a utilityProcess using the actual host wrapper used by the application, have it load the boom-ill sample,
 * and observe: host exit classification, crash events, dumps, and on Linux how long it takes to exit after the crash (whether the host's core hardening works).
 */
async function crashUtilityHost(serviceName) {
  const workerFile = path.join(work, `ill-worker-${serviceName}.js`);
  const selfViewFile = path.join(work, `ill-worker-${serviceName}-self.json`);
  fs.writeFileSync(
    workerFile,
    [
      "const fs = require('fs');",
      `const boom = ${JSON.stringify(boomFile('boom-ill'))};`,
      `const selfViewFile = ${JSON.stringify(selfViewFile)};`,
      "console.error('smoke: the worker is about to load the illegal-instruction module');",
      "process.parentPort.postMessage({ type: 'armed' });",
      'setTimeout(() => {',
      // Core settings seen by the worker right before crashing: written synchronously to disk and read by the host after the crash.
      // This is the exact value the kernel will use; host-side sampling after armed can be delayed by the host event loop.
      '  try {',
      "    const limit = fs.readFileSync('/proc/self/limits', 'utf8').split('\\n').find((l) => l.startsWith('Max core file size'));",
      "    const filter = fs.readFileSync('/proc/self/coredump_filter', 'utf8').trim();",
      "    fs.writeFileSync(selfViewFile, JSON.stringify({ limit: limit ? limit.replace(/\\s+/g, ' ') : null, filter }));",
      '  } catch (error) {',
      '    fs.writeFileSync(selfViewFile, JSON.stringify({ error: String((error && error.code) || error) }));',
      '  }',
      '  process.dlopen({ exports: {} }, boom);',
      '}, 200);',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );
  const host = m.spawnUtilityHost({
    workerFile,
    serviceName,
    logLabel: 'smoke worker',
    env: process.env,
    log: (message, level) => logs.push({ level, message }),
    recordExit: m.recordUtilityExit,
    expectKill: m.expectUtilityKill,
  });
  let armedAt = 0;
  // Linux: sample the core soft limit and process state before and after the crash so that if hardening fails, we can tell whether it was not applied or applied yet still failed to exit.
  const samples = {};
  host.onMessage((message) => {
    if (message && message.type === 'armed') {
      armedAt = Date.now();
      samples.coreLimitAtArmed = readCoreLimit(host.pid);
      // worker crashes after 200 ms; sample again 50 ms before the crash
      setTimeout(() => {
        samples.coreLimitBeforeCrash = readCoreLimit(host.pid);
      }, 150);
    }
  });
  const readSelfView = () => {
    try {
      return JSON.parse(fs.readFileSync(selfViewFile, 'utf8'));
    } catch {
      return null;
    }
  };
  const exit = await new Promise((resolve) => {
    host.onExit((info) =>
      resolve({
        info,
        // Time from when the worker reports "armed" until the host receives exit, minus its own 200 ms delay
        msAfterCrash: armedAt ? Date.now() - armedAt - 200 : null,
        ...samples,
      }),
    );
    setTimeout(
      () =>
        resolve({
          info: null,
          msAfterCrash: -1,
          timedOut: true,
          ...samples,
          procStateAtTimeout: readProcState(host.pid),
        }),
      60000,
    );
  });
  exit.workerSelfView = readSelfView();
  return exit;
}

app.whenReady().then(async () => {
  m.initCrashDiagnostics((message, level) => logs.push({ level, message }));

  const base = {
    scenario,
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    reporterStarted: m.isCrashReporterStarted(),
    crashDumpsPath: app.getPath('crashDumps'),
    expectedCrashDumpsDir: m.getCrashDumpsDir(),
    // Main process's own system core hardening (Linux): applied by the product inside startCrashReporting; only read the result here
    coreDumpShrink: m.getCoreDumpShrink(),
    coreFilter: readCoreFilter('self'),
  };
  const fakeAddon = path.join(work, 'fake-addon.node');
  const candidateKey = 'builtin:cpu';

  if (scenario === 'whisper-probe') {
    const probe = (addonPath) =>
      m.runWhisperProbe({
        request: { model: 'diagnostic-fixture', backend: 'vulkan', vad: true },
        addonPath,
        addonSource: 'builtin',
        params: { pcmf32: new Float32Array([0.1, 0.2]) },
        clean: (text) => text,
        timeoutMs: 15000,
        spawn: (onStderrLine) =>
          m.spawnUtilityHost({
            workerFile: path.resolve(
              __dirname,
              '../../extraResources/diagnostics/whisper-probe.cjs',
            ),
            serviceName: 'video-dubbing-whisper-diagnostic',
            logLabel: 'whisper diagnostic',
            env: { ...process.env },
            onStderrLine,
            log: (message, level) => logs.push({ message, level }),
            recordExit: m.recordUtilityExit,
            expectKill: m.expectUtilityKill,
          }),
      });
    const report = await probe(boomFile('boom-segv'));
    const recovery = await probe(path.join(work, 'missing-addon.node'));
    writeResult({ ...base, report, recovery, events: readEvents(), logs });
    m.markCleanExit();
    app.exit(0);
    return;
  }

  if (scenario === 'main-crash') {
    // Main process native crash (access violation): this process will terminate; dump and exit code are checked externally by smoke.mjs.
    // Use process.dlopen if the boom sample is available (simulating an addon crash); otherwise fall back to Electron's built-in process.crash.
    const via = boomDir ? 'boom-segv' : 'process.crash';
    writeResult({ ...base, note: 'about-to-crash', via });
    setTimeout(
      () => (boomDir ? dlopenBoom('boom-segv') : process.crash()),
      300,
    );
    return;
  }

  if (scenario === 'utility-crash') {
    const exit = await crashUtility('smoke-crash');
    // Ordering between child-process-gone and exit is not guaranteed; wait for it to arrive
    await waitFor(() => gone.length > 0, 5000);
    // Events are synchronous; the dump is written by a Crashpad subprocess, so wait briefly
    await waitFor(() => listDumps().length > 0, 8000);
    writeResult({
      ...base,
      exit,
      gone,
      events: readEvents(),
      logs,
      dumps: listDumps(),
    });
    app.exit(0);
    return;
  }

  if (scenario === 'utility-ill') {
    const exit = await crashUtilityHost('smoke-ill');
    await waitFor(() => gone.length > 0, 5000);
    await waitFor(() => listDumps().length > 0, 10000);
    writeResult({
      ...base,
      exit,
      gone,
      events: readEvents(),
      logs,
      dumps: listDumps(),
    });
    app.exit(0);
    return;
  }

  if (scenario === 'restart-crash') {
    // First run: simulate "whisper transcription in progress" (mark in-flight), then hit an illegal instruction in the main process
    fs.writeFileSync(fakeAddon, 'not a real addon');
    m.beginNativeCall({
      engine: 'whisper-builtin',
      backend: 'cpu',
      candidateKey,
      candidatePath: fakeAddon,
      phase: 'transcribe',
    });
    writeResult({ ...base, note: 'about-to-crash', state: readState() });
    setTimeout(() => dlopenBoom('boom-ill'), 300);
    return;
  }

  if (scenario === 'restart-check') {
    // Second run (same userData): should detect the previous abnormal exit, suppress this candidate, and allow manual reset
    const assessment = m.getPreviousRunAssessment();
    const notice = m.getPreviousRunNotice();
    const suppression = m.lookupSuppression(candidateKey);
    const candidate = {
      backend: 'cpu',
      variant: null,
      source: 'builtin',
      path: fakeAddon,
    };
    const partition = m.partitionCandidates([candidate], (key) =>
      m.lookupSuppression(key),
    );
    const stateAfterStart = readState();
    const snapshot = m.snapshotBreaker();
    const cleared = m.resetSuppressions();
    const afterReset = m.lookupSuppression(candidateKey);
    m.markCleanExit();
    writeResult({
      ...base,
      assessment,
      notice,
      suppression,
      usable: partition.usable.length,
      skipped: partition.skipped.length,
      skippedReason: partition.skipped[0]
        ? m.describeSuppressed(partition.skipped[0].suppression)
        : null,
      stateAfterStart,
      snapshot,
      cleared,
      afterReset,
      events: readEvents(),
      logs,
    });
    app.exit(0);
    return;
  }

  if (scenario === 'restart-clean') {
    // Third run: the previous run exited cleanly, so there should no longer be any notice or suppression
    const assessment = m.getPreviousRunAssessment();
    writeResult({
      ...base,
      assessment,
      notice: m.getPreviousRunNotice(),
      suppression: m.lookupSuppression(candidateKey),
      stateAfterStart: readState(),
    });
    m.markCleanExit();
    app.exit(0);
    return;
  }

  writeResult({ ...base, error: `unknown scenario: ${scenario}` });
  app.exit(3);
});
