import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LOG_RETENTION_DAYS,
  buildBundleEntries,
  buildIssueUrl,
  buildSettingsSnapshot,
  collectDiagnosticsInput,
  describePathSetting,
  describeRuntimePaths,
  diagnosticsFileName,
  formatStamp,
  previewDiagnostics,
  sanitizeEventsJsonl,
  sanitizeLogJsonl,
  writeZipFile,
  type DiagnosticsSources,
} from '../../main/helpers/crash/diagnosticsBundle';
import { createPathRedactor } from '../../main/helpers/crash/crashEvents';
import { summarizeMinidumpFile } from '../../main/helpers/crash/minidumpSummary';
import { buildMinidump } from './minidumpFixture';
import { assert, finish, test } from './testkit';

// Other places in the repo import it this way too; it has no type declarations, so treat it as any in tests
// eslint-disable-next-line @typescript-eslint/no-require-imports
const decompress = require('decompress') as (
  input: string,
) => Promise<Array<{ path: string; data: Buffer; type: string }>>;

const HOME = '/Users/alice';
const SECRET = 'sk-abcdefghijklmnop1234';
const NOW = new Date(2026, 9, 9, 15, 30, 12).getTime();

/** Same contract as the real sanitizeLogMessage: masks values like apiKey: "xxx". */
const sanitize = (text: string) =>
  text.replace(/(apiKey["']?\s*[:=]\s*["'])[^"']+/gi, '$1sk-****');
const redact = createPathRedactor([HOME]);
const options = { sanitize, redact };

function logLine(message: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ timestamp: 1, message, type: 'info', ...extra });
}

const tmpDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-diag-'));
  tmpDirs.push(dir);
  return dir;
}

function writeDump(dir: string, name: string, exceptionCode: number) {
  const file = path.join(dir, name);
  const buffer = buildMinidump({
    os: 'windows',
    arch: 'x64',
    cpu: { family: 6, model: 58, stepping: 9 },
    modules: [{ name: `${HOME}\\addon.node`, base: 0x10000n, size: 0x5000 }],
    exception: { code: exceptionCode, address: 0x10100n },
  });
  fs.writeFileSync(file, buffer);
  return { file, size: buffer.length, mtimeMs: NOW - 1000, buffer };
}

function makeSources(
  dir: string,
  overrides: Partial<DiagnosticsSources> = {},
): DiagnosticsSources & { dumps: ReturnType<typeof writeDump>[] } {
  const dumps = [
    writeDump(dir, 'aaaa-1111.dmp', 0xc000001d),
    writeDump(dir, 'bbbb-2222.dmp', 0xc0000005),
  ];
  const logs: Record<string, string> = {
    '2026-10-09': [
      logLine(`start ${HOME}/Movies/a.mp4`),
      logLine(`call failed apiKey: "${SECRET}" for provider`),
      '{"timestamp":2,"message":"cut off by a cr',
    ].join('\n'),
    '2026-10-08': logLine('older day'),
  };
  const events = JSON.stringify({
    ts: 5,
    source: 'child-process-gone',
    detail: `at ${HOME}/x apiKey: "${SECRET}"`,
    context: [{ engine: 'builtin', model: 'ggml-tiny.bin' }],
  });
  return {
    dumps,
    now: NOW,
    appVersion: '4.1.0',
    crashReporterEnabled: true,
    listLogFiles: async () => [
      { date: '2026-10-09', size: logs['2026-10-09'].length },
      { date: '2026-10-08', size: logs['2026-10-08'].length },
    ],
    readLog: async (date) =>
      logs[date]
        ? { text: logs[date], truncated: date === '2026-10-08' }
        : null,
    readCrashEvents: async () => ({ current: `${events}\n`, rotated: null }),
    listDumps: () =>
      dumps.map((d) => ({ file: d.file, size: d.size, mtimeMs: d.mtimeMs })),
    summarizeDump: (file) => summarizeMinidumpFile(file),
    system: async () => ({
      os: { platform: 'win32' },
      cpu: { model: 'Fake CPU' },
    }),
    gpu: async () => ({ gpus: [{ name: 'GTX 1060' }], where: `${HOME}\\gpu` }),
    settings: () => ({
      settings: {
        gpuMode: 'auto',
        useVAD: true,
        proxyUrl: `http://user:${SECRET}@proxy:8080`,
        customTempDir: `${HOME}/\u4e34\u65f6`,
        translationProviders: [{ apiKey: SECRET }],
        storageRoot: 'D:\\\u6a21\u578b',
      },
      userConfig: { model: 'tiny', sourceLanguage: 'en', apiKey: SECRET },
    }),
    addon: () => ({
      active: { backend: 'cpu' },
      installed: [
        {
          version: '13.0.2',
          info: {
            provenance: {
              source: 'gitcode',
              releaseVersion: '2026.10.21',
              packageSha256: 'a'.repeat(64),
              addonSha256: 'b'.repeat(64),
            },
          },
        },
      ],
      diagnosticProbes: [
        {
          backend: 'vulkan',
          status: 'exited',
          nativeDeviceLines: ['ggml_vulkan: 0 = AMD Radeon(TM) 780M'],
          stderrTail: `at ${HOME}/addon.node apiKey: "${SECRET}"`,
          exit: { code: -1073741819, kind: 'access-violation' },
        },
      ],
      history: [
        { backend: 'cuda', path: `${HOME}/addons/addon.node`, success: false },
      ],
    }),
    ...overrides,
  };
}

async function zipEntries(file: string) {
  const files = await decompress(file);
  const byName = new Map(
    files.filter((f) => f.type === 'file').map((f) => [f.path, f.data]),
  );
  return byName;
}

async function main() {
  await test('Filename and timestamp formatted according to local time zone', () => {
    assert.equal(formatStamp(NOW), '20261009-153012');
    assert.equal(
      diagnosticsFileName(NOW),
      'video-dubbing-diagnostics-20261009-153012.zip',
    );
  });

  await test('Settings snapshot is whitelist-only; objects, credentials, paths, and proxy URLs never appear', () => {
    const snapshot = buildSettingsSnapshot(
      {
        gpuMode: 'auto',
        language: 'zh',
        useVAD: true,
        vadThreshold: 0.5,
        proxyMode: 'custom',
        proxyUrl: `http://user:${SECRET}@proxy:8080`,
        customTempDir: '/Users/alice/\u4e34\u65f6',
        storageRoot: 'D:\\\u6a21\u578b \u5e93',
        selectedCudaDevice: 'GPU-123',
        translationProviders: [{ apiKey: SECRET }],
        // Objects smuggled under whitelisted keys must also be discarded
        funasrProvider: { apiKey: SECRET },
        lastUsedTranscription: {
          engine: 'builtin',
          model: 'tiny',
          asrProviderId: 'p1',
        },
      },
      {
        model: 'small',
        sourceLanguage: 'en',
        manuscriptPath: '/Users/alice/a.txt',
        apiKey: SECRET,
      },
    );
    const text = JSON.stringify(snapshot);
    for (const leaked of [
      SECRET,
      'alice',
      'proxy:8080',
      'GPU-123',
      'p1',
      '\u6a21\u578b',
      '\u4e34\u65f6',
    ]) {
      assert.ok(!text.includes(leaked), `should not appear ${leaked}`);
    }
    const s = snapshot.settings as Record<string, unknown>;
    assert.equal(s.gpuMode, 'auto');
    assert.equal(s.vadThreshold, 0.5);
    assert.equal(s.proxyMode, 'custom');
    assert.equal(s.funasrProvider, undefined);
    const paths = snapshot.pathSettings as Record<string, any>;
    assert.deepEqual(paths.customTempDir, {
      set: true,
      nonAscii: true,
      hasSpace: false,
    });
    assert.deepEqual(paths.storageRoot, {
      set: true,
      nonAscii: true,
      hasSpace: true,
    });
    assert.deepEqual(paths.modelsPath, {
      set: false,
      nonAscii: false,
      hasSpace: false,
    });
    assert.deepEqual(snapshot.lastUsedTranscription, {
      engine: 'builtin',
      model: 'tiny',
    });
    assert.deepEqual(snapshot.lastTaskConfig, {
      model: 'small',
      sourceLanguage: 'en',
    });
  });

  await test('Settings snapshot: missing or mistyped input does not throw', () => {
    for (const bad of [null, undefined, 'x', 42, [], [1]]) {
      const snapshot = buildSettingsSnapshot(bad, bad);
      assert.deepEqual(snapshot.settings, {});
      assert.deepEqual(snapshot.lastTaskConfig, {});
    }
    assert.deepEqual(describePathSetting(undefined), {
      set: false,
      nonAscii: false,
      hasSpace: false,
    });
    assert.deepEqual(describePathSetting('   '), {
      set: false,
      nonAscii: false,
      hasSpace: false,
    });
    assert.deepEqual(describePathSetting('C:\\a b'), {
      set: true,
      nonAscii: false,
      hasSpace: true,
    });
  });

  await test('Runtime path flags: data / install / temp dirs only export nonAscii and hasSpace, never the paths', () => {
    // Windows username contains CJK characters: userData and default temp dirs are non-ASCII; Program Files install dir has spaces
    const flags = describeRuntimePaths({
      userData: 'C:\\Users\\\u5f20\u4e09\\AppData\\Roaming\\SmartSub',
      install: 'C:\\Program Files\\SmartSub\\resources',
      temp: 'C:\\Users\\\u5f20\u4e09\\AppData\\Local\\Temp\\whisper-subtitles',
    });
    assert.deepEqual(flags, {
      userDataPath: { nonAscii: true, hasSpace: false },
      installPath: { nonAscii: false, hasSpace: true },
      tempPath: { nonAscii: true, hasSpace: false },
    });
    assert.ok(!JSON.stringify(flags).includes('\u5f20\u4e09'));
    assert.ok(!JSON.stringify(flags).includes('SmartSub'));

    // Non-ASCII install directory (e.g. installed in D:\\\u8f6f\u4ef6) should also be detected, since bundled VAD / denoise models live there
    assert.deepEqual(
      describeRuntimePaths({
        userData: 'C:\\SmartSub\\data',
        install: 'D:\\\u8f6f\u4ef6\\SmartSub',
        temp: 'C:\\SmartSub\\temp',
      }),
      {
        userDataPath: { nonAscii: false, hasSpace: false },
        installPath: { nonAscii: true, hasSpace: false },
        tempPath: { nonAscii: false, hasSpace: false },
      },
    );

    // Do not throw when paths are unavailable, and do not falsely flag them as problematic
    assert.deepEqual(
      describeRuntimePaths({ userData: undefined, install: '', temp: null }),
      {
        userDataPath: { nonAscii: false, hasSpace: false },
        installPath: { nonAscii: false, hasSpace: false },
        tempPath: { nonAscii: false, hasSpace: false },
      },
    );
  });

  await test('App logs: sanitize line-by-line preserving one entry per line; malformed lines are kept and folded to a single line', () => {
    const input = [
      logLine(`open ${HOME}/a.mp4`),
      logLine(`apiKey: "${SECRET}"`),
      '',
      '{"timestamp":3,"message":"half written',
      '   ',
      JSON.stringify({ not: 'a log entry', path: `${HOME}/x` }),
    ].join('\n');
    const out = sanitizeLogJsonl(input, options);
    const lines = out.split('\n').filter(Boolean);
    assert.equal(lines.length, 4);
    assert.equal(JSON.parse(lines[0]).message, 'open ~/a.mp4');
    assert.ok(!out.includes(SECRET));
    assert.ok(!out.includes('alice'));
    // No extra blank lines except the trailing newline (multiline entries would break JSONL)
    assert.ok(out.endsWith('\n'));
    assert.equal(out.split('\n').length, 5);
    assert.equal(sanitizeLogJsonl('', options), '');
  });

  await test('When log sanitizer expands text into multiple lines, output remains single-line JSON', () => {
    const multiline = (text: string) => text.replace('X', 'a\nb\nc');
    const out = sanitizeLogJsonl(logLine('X'), { sanitize: multiline, redact });
    assert.equal(out.split('\n').filter(Boolean).length, 1);
    assert.equal(JSON.parse(out.trim()).message, 'a\nb\nc');
  });

  await test('Crash events: credentials and user directories in nested strings are sanitized and lines are counted', () => {
    const { text, lines } = sanitizeEventsJsonl(
      [
        JSON.stringify({
          ts: 1,
          detail: `${HOME}/x apiKey: "${SECRET}"`,
          context: [{ model: `${HOME}/m.bin` }],
        }),
        'garbage {',
      ].join('\n'),
      options,
    );
    assert.equal(lines, 2);
    assert.ok(!text.includes('alice'));
    assert.ok(!text.includes(SECRET));
    assert.ok(text.includes('~/m.bin'));
  });

  await test('Full round-trip: collect -> assemble -> write zip -> extract, both contents and privacy boundaries are correct', async () => {
    const dir = tmp();
    const sources = makeSources(dir);
    const input = await collectDiagnosticsInput(sources);
    const { root, entries, manifest } = buildBundleEntries(input, {
      includeRawDumps: false,
      ...options,
    });
    const target = path.join(dir, 'out', 'bundle.zip');
    const bytes = await writeZipFile(target, entries);
    assert.equal(bytes, fs.statSync(target).size);
    assert.deepEqual(
      fs.readdirSync(path.dirname(target)),
      ['bundle.zip'],
      'No temporary files should be left behind',
    );

    const files = await zipEntries(target);
    const names = [...files.keys()].sort();
    assert.deepEqual(names, [
      `${root}/README.txt`,
      `${root}/addon.json`,
      `${root}/crash/crash-events.jsonl`,
      `${root}/crash/dump-summaries.json`,
      `${root}/gpu.json`,
      `${root}/logs/2026-10-08.jsonl`,
      `${root}/logs/2026-10-09.jsonl`,
      `${root}/manifest.json`,
      `${root}/settings.json`,
      `${root}/system.json`,
    ]);

    // No raw dumps by default, but summaries are always included
    assert.ok(!names.some((n) => n.endsWith('.dmp')));
    const summaries = JSON.parse(
      files.get(`${root}/crash/dump-summaries.json`)!.toString(),
    );
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].summary.exception.name, 'ILLEGAL_INSTRUCTION');
    assert.equal(summaries[0].summary.faultModule.name, 'addon.node');
    assert.equal(summaries[1].summary.exception.name, 'ACCESS_VIOLATION');
    assert.equal(summaries[0].name, 'aaaa-1111.dmp');

    // Privacy: no credentials, username, proxy URL, or custom paths appear in any file
    for (const [name, data] of files) {
      const text = data.toString();
      for (const leaked of [SECRET, 'alice', 'proxy:8080', '\u4e34\u65f6', '\u6a21\u578b']) {
        assert.ok(!text.includes(leaked), `${name} should not contain ${leaked}`);
      }
    }
    assert.ok(
      files
        .get(`${root}/logs/2026-10-09.jsonl`)!
        .toString()
        .includes('~/Movies/a.mp4'),
    );
    assert.ok(
      files
        .get(`${root}/addon.json`)!
        .toString()
        .includes('~/addons/addon.node'),
    );
    assert.ok(files.get(`${root}/gpu.json`)!.toString().includes('~'));
    const probes = JSON.parse(
      files.get(`${root}/addon.json`)!.toString(),
    ).diagnosticProbes;
    assert.equal(probes[0].exit.kind, 'access-violation');
    assert.match(probes[0].nativeDeviceLines[0], /780M/);
    assert.match(probes[0].stderrTail, /~\/addon.node/);
    const provenance = JSON.parse(files.get(`${root}/addon.json`)!.toString())
      .installed[0].info.provenance;
    assert.equal(provenance.source, 'gitcode');
    assert.equal(provenance.releaseVersion, '2026.10.21');
    assert.equal(provenance.packageSha256, 'a'.repeat(64));
    assert.equal(provenance.addonSha256, 'b'.repeat(64));

    // Manifest matches actual bundle contents
    const parsed = JSON.parse(files.get(`${root}/manifest.json`)!.toString());
    assert.deepEqual(parsed, JSON.parse(JSON.stringify(manifest)));
    assert.equal(parsed.appVersion, '4.1.0');
    assert.deepEqual(parsed.logDays, ['2026-10-09', '2026-10-08']);
    assert.deepEqual(parsed.logsTruncated, ['2026-10-08']);
    assert.equal(parsed.crashEventLines, 1);
    assert.equal(parsed.dumpSummaries, 2);
    assert.deepEqual(parsed.rawDumps, []);
    assert.deepEqual(parsed.collectErrors, []);
    for (const file of parsed.files) {
      const data = files.get(`${root}/${file.name}`);
      assert.ok(data, file.name);
      assert.equal(data.length, file.bytes, file.name);
    }

    // Settings are whitelisted only
    const settings = JSON.parse(files.get(`${root}/settings.json`)!.toString());
    assert.equal(settings.settings.gpuMode, 'auto');
    assert.equal(settings.settings.proxyUrl, undefined);
  });

  await test('Include raw dumps when opted in: bytes match original files and names are sanitized', async () => {
    const dir = tmp();
    const sources = makeSources(dir);
    const input = await collectDiagnosticsInput(sources);
    // Craft a name with path separators and invalid characters; entry name must not allow path traversal
    input.dumps[0] = { ...input.dumps[0], name: '..\\..\\evil name.dmp' };
    const { root, entries, manifest } = buildBundleEntries(input, {
      includeRawDumps: true,
      ...options,
    });
    const target = path.join(dir, 'with-dumps.zip');
    await writeZipFile(target, entries);
    const files = await zipEntries(target);
    const dumpNames = [...files.keys()]
      .filter((n) => n.endsWith('.dmp'))
      .sort();
    assert.equal(dumpNames.length, 2);
    for (const name of dumpNames) {
      assert.ok(name.startsWith(`${root}/crash/dumps/`), name);
      assert.ok(!name.slice(`${root}/crash/dumps/`.length).includes('/'), name);
      assert.ok(!name.includes('..'.concat('/')), name);
    }
    const second = files.get(`${root}/crash/dumps/bbbb-2222.dmp`);
    assert.ok(second);
    assert.ok(second.equals(sources.dumps[1].buffer));
    assert.equal(manifest.rawDumps.length, 2);
  });

  await test('Partial collection failure: remaining parts export normally, errors recorded in manifest', async () => {
    const dir = tmp();
    const sources = makeSources(dir, {
      gpu: async () => {
        throw new Error('gpu detection timed out');
      },
      system: () => {
        throw new Error(`boom at ${HOME}/x`);
      },
      readLog: async (date) => {
        if (date === '2026-10-08') throw new Error('EIO');
        return { text: logLine('ok day'), truncated: false };
      },
      readCrashEvents: async () => {
        throw new Error('events unreadable');
      },
      summarizeDump: () => {
        throw new Error('bad dump');
      },
    });
    const input = await collectDiagnosticsInput(sources);
    const { root, entries, manifest } = buildBundleEntries(input, {
      includeRawDumps: false,
      ...options,
    });
    const target = path.join(dir, 'partial.zip');
    await writeZipFile(target, entries);
    const files = await zipEntries(target);

    assert.deepEqual(manifest.logDays, ['2026-10-09']);
    assert.ok(!files.has(`${root}/crash/crash-events.jsonl`));
    assert.equal(
      JSON.parse(files.get(`${root}/gpu.json`)!.toString()).error,
      'gpu detection timed out',
    );
    assert.ok(
      files.get(`${root}/system.json`)!.toString().includes('boom at ~/x'),
    );
    assert.ok(files.has(`${root}/settings.json`));
    const joined = manifest.collectErrors.join('\n');
    for (const part of [
      'gpu:',
      'system:',
      'crashEvents:',
      'logs 2026-10-08:',
      'dump aaaa-1111.dmp:',
    ]) {
      assert.ok(joined.includes(part), part);
    }
    // Dumps whose summary failed are still listed with summary set to null
    const summaries = JSON.parse(
      files.get(`${root}/crash/dump-summaries.json`)!.toString(),
    );
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].summary, null);
    // Error messages in the manifest are also sanitized
    assert.ok(!joined.includes('alice'));
  });

  await test('Unreadable log list does not affect other sections', async () => {
    const dir = tmp();
    const input = await collectDiagnosticsInput(
      makeSources(dir, {
        listLogFiles: async () => {
          throw new Error('logs dir missing');
        },
      }),
    );
    assert.deepEqual(input.logs, []);
    assert.ok(input.collectErrors[0].startsWith('logs:'));
    assert.equal(input.dumps.length, 2);
  });

  await test(`Only the most recent ${LOG_RETENTION_DAYS} days of logs are collected`, async () => {
    const dir = tmp();
    const dates = Array.from(
      { length: 10 },
      (_, i) => `2026-10-${String(10 - i).padStart(2, '0')}`,
    );
    const read: string[] = [];
    const input = await collectDiagnosticsInput(
      makeSources(dir, {
        listLogFiles: async () => dates.map((date) => ({ date, size: 1 })),
        readLog: async (date) => {
          read.push(date);
          return { text: logLine(date), truncated: false };
        },
      }),
    );
    assert.equal(input.logs.length, LOG_RETENTION_DAYS);
    assert.deepEqual(read, dates.slice(0, LOG_RETENTION_DAYS));
  });

  await test('Dump deleted before export: writeZipFile fails cleanly with no leftover files or uncaught exception', async () => {
    const dir = tmp();
    const sources = makeSources(dir);
    const input = await collectDiagnosticsInput(sources);
    fs.rmSync(sources.dumps[0].file);
    const { entries } = buildBundleEntries(input, {
      includeRawDumps: true,
      ...options,
    });
    const target = path.join(dir, 'broken', 'bundle.zip');
    await assert.rejects(writeZipFile(target, entries), /ENOENT/);
    assert.ok(!fs.existsSync(target));
    const leftovers = fs.existsSync(path.dirname(target))
      ? fs.readdirSync(path.dirname(target))
      : [];
    assert.deepEqual(leftovers, []);
  });

  await test('Preview: reports log days/size, event count, dump exceptions, and fault modules', async () => {
    const dir = tmp();
    const sources = makeSources(dir);
    const preview = await previewDiagnostics(sources);
    assert.equal(preview.logDays, 2);
    assert.ok(preview.logBytes > 0);
    assert.equal(preview.crashEventCount, 1);
    assert.equal(preview.dumps.length, 2);
    assert.deepEqual(preview.dumps[0], {
      name: 'aaaa-1111.dmp',
      size: sources.dumps[0].size,
      mtimeMs: sources.dumps[0].mtimeMs,
      exception: 'ILLEGAL_INSTRUCTION',
      faultModule: 'addon.node',
    });
    assert.equal(
      preview.dumpBytes,
      sources.dumps[0].size + sources.dumps[1].size,
    );
    assert.equal(preview.crashReporterEnabled, true);
    assert.equal(
      preview.suggestedFileName,
      'video-dubbing-diagnostics-20261009-153012.zip',
    );
  });

  await test('Preview: failure in any source is treated as empty without throwing', async () => {
    const dir = tmp();
    const preview = await previewDiagnostics(
      makeSources(dir, {
        crashReporterEnabled: false,
        listLogFiles: async () => {
          throw new Error('x');
        },
        readCrashEvents: async () => {
          throw new Error('x');
        },
        listDumps: () => {
          throw new Error('x');
        },
      }),
    );
    assert.equal(preview.logDays, 0);
    assert.equal(preview.logBytes, 0);
    assert.equal(preview.crashEventCount, 0);
    assert.deepEqual(preview.dumps, []);
    assert.equal(preview.crashReporterEnabled, false);
  });

  await test('Prefilled issue: environment summary only, no logs; params round-trip; long fields are truncated', () => {
    const url = buildIssueUrl(
      {
        appVersion: '4.1.0',
        os: 'win32 10.0.19045 (x64)',
        cpuModel: 'Intel(R) Xeon(R) CPU E3-1230 V2',
        gpuNames: ['GTX 1060'],
        latestCrash: 'illegal-instruction (ILLEGAL_INSTRUCTION 0xC000001D)',
      },
      'zh',
    );
    const parsed = new URL(url);
    assert.equal(
      parsed.origin + parsed.pathname,
      'https://github.com/rajkotpodman/video-dubbing/issues/new',
    );
    assert.equal(parsed.searchParams.get('title'), '\u95ea\u9000\u53cd\u9988');
    const body = parsed.searchParams.get('body') ?? '';
    for (const expected of [
      'Video Dubbing: 4.1.0',
      'win32 10.0.19045 (x64)',
      'E3-1230 V2',
      'GTX 1060',
      '0xC000001D',
      '\u8bca\u65ad\u5305',
    ]) {
      assert.ok(body.includes(expected), expected);
    }

    const en =
      new URL(
        buildIssueUrl(
          {
            appVersion: '1',
            os: 'x',
            cpuModel: null,
            gpuNames: [],
            latestCrash: null,
          },
          'en',
        ),
      ).searchParams.get('body') ?? '';
    assert.ok(en.includes('Environment'));
    assert.ok(en.includes('CPU: unknown'));
    assert.ok(!en.includes('GPU:'));
    assert.ok(!en.includes('Latest crash'));

    const long = buildIssueUrl(
      {
        appVersion: '1',
        os: 'x'.repeat(5000),
        cpuModel: 'y'.repeat(5000),
        gpuNames: ['z'.repeat(5000)],
        latestCrash: 'w'.repeat(5000),
      },
      'en',
    );
    assert.ok(long.length < 2500, `URL too long: ${long.length}`);
  });

  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  finish('diagnostics');
}

main();
