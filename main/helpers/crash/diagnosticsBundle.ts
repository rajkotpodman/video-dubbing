/**
 * Diagnostics bundle collection, assembly, and writing (pure logic + zip; no Electron dependency, easy to unit-test).
 *
 * All data sources are injected via DiagnosticsSources: the real implementation lives in ipcDiagnosticsHandlers.ts,
 * while unit tests use fake data to exercise the entire "collect -> assemble -> write zip -> unpack & verify" pipeline.
 *
 * Privacy boundaries (all unit-tested):
 * - Settings only export whitelisted keys; path settings only report "is set / contains non-ASCII / contains spaces", never the value;
 * - Logs are passed line-by-line through sanitize (API keys, etc.) and redact (home directory -> ~);
 * - Dumps include only summaries by default (exception code, fault module, CPU model, module names); raw .dmp files require explicit opt-in;
 * - If any part fails during collection, an error note is written only for that part while others export normally—
 *   right after an app crash is precisely when the bundle needs to succeed even in a "half-broken" environment.
 */
import fs from 'fs';
import path from 'path';
import { ZipFile } from 'yazl';
import type { MinidumpSummary } from './minidumpSummary';
import type {
  DiagnosticsDumpPreview,
  DiagnosticsPreview,
} from '../../../types/diagnostics';

export const LOG_RETENTION_DAYS = 7;
/** When a single day's log exceeds this size, only the tail is kept (most recent entries are most useful) and marked truncated in the manifest. */
export const MAX_LOG_BYTES_PER_DAY = 20 * 1024 * 1024;

export interface DiagnosticsSources {
  now: number;
  appVersion: string;
  crashReporterEnabled: boolean;
  /** List of log files, sorted by date descending */
  listLogFiles(): Promise<Array<{ date: string; size: number }>>;
  readLog(
    date: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean } | null>;
  readCrashEvents(): Promise<{
    current: string | null;
    rotated: string | null;
  }>;
  listDumps(): Array<{ file: string; size: number; mtimeMs: number }>;
  summarizeDump(file: string): MinidumpSummary | null;
  system(): Promise<unknown>;
  gpu(): Promise<unknown>;
  settings(): { settings: unknown; userConfig: unknown };
  addon(): unknown;
}

export interface DiagnosticsDump {
  /** File name (without directory) */
  name: string;
  /** Disk path: used only to read raw dumps, never written into the bundle */
  file: string;
  size: number;
  mtimeMs: number;
  summary: MinidumpSummary | null;
}

export interface DiagnosticsInput {
  now: number;
  appVersion: string;
  logs: Array<{ date: string; text: string; truncated: boolean }>;
  crashEvents: { current: string | null; rotated: string | null };
  dumps: DiagnosticsDump[];
  system: unknown;
  gpu: unknown;
  settings: unknown;
  addon: unknown;
  /** Parts that failed to collect, formatted like "gpu: timeout" */
  collectErrors: string[];
}

export interface BundleOptions {
  includeRawDumps: boolean;
  /** Mask sensitive values (API keys, etc.), i.e. utils.sanitizeLogMessage */
  sanitize: (text: string) => string;
  /** Home directory -> ~ */
  redact: (text: string) => string;
}

export type BundleEntry =
  | { name: string; content: string; mtime: Date }
  | { name: string; filePath: string; mtime: Date };

export interface BundleManifest {
  format: 1;
  generatedAt: string;
  appVersion: string;
  logDays: string[];
  logsTruncated: string[];
  crashEventLines: number;
  dumpSummaries: number;
  rawDumps: string[];
  collectErrors: string[];
  files: Array<{ name: string; bytes: number }>;
}

export interface BuildResult {
  root: string;
  entries: BundleEntry[];
  manifest: BundleManifest;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** YYYYMMDD-HHmmss in local timezone, used in file names. */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function diagnosticsRootName(now: number): string {
  return `video-dubbing-diagnostics-${formatStamp(now)}`;
}

export function diagnosticsFileName(now: number): string {
  return `${diagnosticsRootName(now)}.zip`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Sanitization
// ---------------------------------------------------------------------------

/** Recursively apply fn to all string values; keys remain unchanged. */
export function mapStringsDeep(
  value: unknown,
  fn: (text: string) => string,
  depth = 12,
): unknown {
  if (typeof value === 'string') return fn(value);
  if (depth <= 0 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => mapStringsDeep(item, fn, depth - 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = mapStringsDeep(item, fn, depth - 1);
  }
  return out;
}

/** Collapse multiple lines into one line to keep JSONL one-entry-per-line. */
function collapseLines(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ');
}

/**
 * Application logs (one JSONL per day): parse line-by-line, process string fields, and write each line back.
 * Never pass a whole JSONL line directly to sanitize—it treats the line as a JSON object and pretty-prints it, breaking one-entry-per-line.
 * Truncated/corrupted lines (partially written during a crash) are kept by sanitizing as text and collapsing to a single line.
 */
export function sanitizeLogJsonl(
  text: string,
  options: Pick<BundleOptions, 'sanitize' | 'redact'>,
): string {
  const { sanitize, redact } = options;
  const clean = (s: string) => redact(sanitize(s));
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        // Process all string fields (not just message): other fields may also contain the home directory
        out.push(JSON.stringify(mapStringsDeep(parsed, clean)));
        continue;
      }
    } catch {
      // Fall through to plain-text handling below
    }
    out.push(collapseLines(clean(line)));
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

/** crash-events.jsonl: already sanitized when written, re-sanitized across all strings here (defense in depth). */
export function sanitizeEventsJsonl(
  text: string,
  options: Pick<BundleOptions, 'sanitize' | 'redact'>,
): { text: string; lines: number } {
  const clean = (s: string) => options.redact(options.sanitize(s));
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.stringify(mapStringsDeep(JSON.parse(line), clean)));
    } catch {
      out.push(collapseLines(clean(line)));
    }
  }
  return { text: out.length ? `${out.join('\n')}\n` : '', lines: out.length };
}

// ---------------------------------------------------------------------------
// Settings snapshot (whitelist)
// ---------------------------------------------------------------------------

/** Keys in settings that can be exported verbatim: strictly switches, enums, and numbers—no paths, URLs, or credentials. */
const SETTINGS_PLAIN_KEYS = [
  'language',
  'useLocalWhisper',
  'useCuda',
  'gpuMode',
  'macAccelMode',
  'maxContext',
  'useVAD',
  'vadThreshold',
  'vadMinSpeechDuration',
  'vadMinSilenceDuration',
  'vadMaxSpeechDuration',
  'vadSpeechPad',
  'vadSamplesOverlap',
  'reduceRepetition',
  'fasterWhisperDevice',
  'fasterWhisperComputeType',
  'funasrProvider',
  'funasrUseItn',
  'funasrNumThreads',
  'qwenProvider',
  'qwenNumThreads',
  'fireRedProvider',
  'fireRedNumThreads',
  'parakeetProvider',
  'parakeetNumThreads',
  'proxyMode',
  'closeAction',
  'preventSleepDuringTask',
  'checkUpdateOnStartup',
  'useCustomTempDir',
  'taskViewMode',
  'videoDownloadQuality',
  'videoDownloadEngine',
  'videoDownloadConcurrency',
] as const;

/** Path settings: only report "whether customized / whether non-ASCII or spaces could cause issues", never export the path itself. */
const SETTINGS_PATH_KEYS = [
  'storageRoot',
  'modelsPath',
  'customTempDir',
  'fasterWhisperModelsPath',
  'funasrModelsPath',
  'qwenModelsPath',
  'fireRedModelsPath',
  'parakeetModelsPath',
  'ttsModelsPath',
] as const;

/** Keys in userConfig (last used task configuration) related to engines and pipeline. */
const USER_CONFIG_KEYS = [
  'sourceLanguage',
  'targetLanguage',
  'transcriptionEngine',
  'model',
  'useEmbeddedSubtitles',
  'translateContent',
  'maxConcurrentTasks',
  'subtitleOutputFormat',
  'speakerDiarization',
  'speakerDiarizationCount',
  'subtitleOutcome',
] as const;

const MAX_PLAIN_STRING = 64;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Allow only primitives; truncate strings. Objects / arrays even under whitelisted keys are dropped to prevent credential smuggling. */
function plainValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.slice(0, MAX_PLAIN_STRING);
  return undefined;
}

export function describePathSetting(value: unknown): {
  set: boolean;
  nonAscii: boolean;
  hasSpace: boolean;
} {
  if (typeof value !== 'string' || !value.trim()) {
    return { set: false, nonAscii: false, hasSpace: false };
  }
  return {
    set: true,
    // eslint-disable-next-line no-control-regex
    nonAscii: /[^\x00-\x7F]/.test(value),
    hasSpace: /\s/.test(value),
  };
}

export interface PathFlags {
  nonAscii: boolean;
  hasSpace: boolean;
}

/**
 * Directories actually used at runtime: data directory (userData), install directory (where bundled VAD / denoise models and native libraries live),
 * and temp directory (where extracted 16k WAVs are placed). Paths themselves are not exported—only whether non-ASCII / spaces could cause issues.
 * When a Windows username contains non-ASCII characters, default userData and temp paths contain non-ASCII characters, a common cause of native libraries failing to open files.
 */
export function describeRuntimePaths(inputs: {
  userData: unknown;
  install: unknown;
  temp: unknown;
}): {
  userDataPath: PathFlags;
  installPath: PathFlags;
  tempPath: PathFlags;
} {
  const flags = (value: unknown): PathFlags => {
    const { nonAscii, hasSpace } = describePathSetting(value);
    return { nonAscii, hasSpace };
  };
  return {
    userDataPath: flags(inputs.userData),
    installPath: flags(inputs.install),
    tempPath: flags(inputs.temp),
  };
}

export function buildSettingsSnapshot(
  settings: unknown,
  userConfig: unknown,
): Record<string, unknown> {
  const s = asRecord(settings);
  const plain: Record<string, unknown> = {};
  for (const key of SETTINGS_PLAIN_KEYS) {
    const value = plainValue(s[key]);
    if (value !== undefined) plain[key] = value;
  }

  const paths: Record<string, unknown> = {};
  for (const key of SETTINGS_PATH_KEYS) {
    paths[key] = describePathSetting(s[key]);
  }

  const last = asRecord(s.lastUsedTranscription);
  const lastUsedTranscription =
    typeof last.engine === 'string'
      ? {
          engine: last.engine.slice(0, MAX_PLAIN_STRING),
          ...(typeof last.model === 'string'
            ? { model: last.model.slice(0, MAX_PLAIN_STRING) }
            : {}),
        }
      : undefined;

  const u = asRecord(userConfig);
  const task: Record<string, unknown> = {};
  for (const key of USER_CONFIG_KEYS) {
    const value = plainValue(u[key]);
    if (value !== undefined) task[key] = value;
  }

  return {
    settings: plain,
    pathSettings: paths,
    ...(lastUsedTranscription ? { lastUsedTranscription } : {}),
    lastTaskConfig: task,
  };
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** Return value on success; on failure record an error and return { error } without throwing. */
async function settle<T>(
  label: string,
  errors: string[],
  run: () => Promise<T> | T,
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    const message = errorMessage(error);
    errors.push(`${label}: ${message}`);
    return { error: message };
  }
}

export async function collectDiagnosticsInput(
  sources: DiagnosticsSources,
): Promise<DiagnosticsInput> {
  const collectErrors: string[] = [];

  const logs: DiagnosticsInput['logs'] = [];
  const logFiles = await settle('logs', collectErrors, () =>
    sources.listLogFiles(),
  );
  if (Array.isArray(logFiles)) {
    for (const file of logFiles.slice(0, LOG_RETENTION_DAYS)) {
      try {
        const read = await sources.readLog(file.date, MAX_LOG_BYTES_PER_DAY);
        if (read) logs.push({ date: file.date, ...read });
      } catch (error) {
        collectErrors.push(`logs ${file.date}: ${errorMessage(error)}`);
      }
    }
  }

  const events = await settle('crashEvents', collectErrors, () =>
    sources.readCrashEvents(),
  );
  const crashEvents =
    'error' in events ? { current: null, rotated: null } : events;

  const dumps: DiagnosticsDump[] = [];
  const dumpList = await settle('dumps', collectErrors, () =>
    sources.listDumps(),
  );
  if (Array.isArray(dumpList)) {
    for (const dump of dumpList) {
      let summary: MinidumpSummary | null = null;
      try {
        summary = sources.summarizeDump(dump.file);
      } catch (error) {
        collectErrors.push(
          `dump ${path.basename(dump.file)}: ${errorMessage(error)}`,
        );
      }
      dumps.push({
        name: path.basename(dump.file),
        file: dump.file,
        size: dump.size,
        mtimeMs: dump.mtimeMs,
        summary,
      });
    }
  }

  const system = await settle('system', collectErrors, () => sources.system());
  const gpu = await settle('gpu', collectErrors, () => sources.gpu());
  const settings = await settle('settings', collectErrors, () => {
    const { settings: s, userConfig } = sources.settings();
    return buildSettingsSnapshot(s, userConfig);
  });
  const addon = await settle('addon', collectErrors, () => sources.addon());

  return {
    now: sources.now,
    appVersion: sources.appVersion,
    logs,
    crashEvents,
    dumps,
    system,
    gpu,
    settings,
    addon,
    collectErrors,
  };
}

/** Summary shown to the user before export; any unreadable item is treated as "none". */
export async function previewDiagnostics(
  sources: DiagnosticsSources,
): Promise<DiagnosticsPreview> {
  let logDays = 0;
  let logBytes = 0;
  try {
    const files = (await sources.listLogFiles()).slice(0, LOG_RETENTION_DAYS);
    logDays = files.length;
    logBytes = files.reduce(
      (sum, f) => sum + Math.min(f.size, MAX_LOG_BYTES_PER_DAY),
      0,
    );
  } catch {
    // Treat unreadable as none
  }

  let crashEventCount = 0;
  try {
    const events = await sources.readCrashEvents();
    for (const text of [events.current, events.rotated]) {
      if (text)
        crashEventCount += text.split('\n').filter((l) => l.trim()).length;
    }
  } catch {
    // Same as above
  }

  const dumps: DiagnosticsDumpPreview[] = [];
  let dumpBytes = 0;
  try {
    for (const dump of sources.listDumps()) {
      let summary: MinidumpSummary | null = null;
      try {
        summary = sources.summarizeDump(dump.file);
      } catch {
        summary = null;
      }
      dumps.push({
        name: path.basename(dump.file),
        size: dump.size,
        mtimeMs: dump.mtimeMs,
        exception: summary?.exception?.name ?? null,
        faultModule: summary?.faultModule?.name ?? null,
      });
      dumpBytes += dump.size;
    }
  } catch {
    // Same as above
  }

  return {
    logDays,
    logBytes,
    crashEventCount,
    dumps,
    dumpBytes,
    crashReporterEnabled: sources.crashReporterEnabled,
    suggestedFileName: diagnosticsFileName(sources.now),
  };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

const README = `Video Dubbing diagnostics bundle

This bundle was generated locally by Video Dubbing. Nothing is uploaded automatically.

Contents
- logs/            Application logs of the last 7 days (API keys masked, home directory replaced by ~)
- crash/           Crash events and minidump summaries; raw dumps only if you opted in
- system.json      OS, CPU (with instruction-set flags), memory
- gpu.json         GPU environment and available Windows driver versions
- settings.json    A whitelisted subset of settings (no API keys or provider configs; paths are not included)
- addon.json       whisper addon installation provenance and hashes, load history, crash-breaker state and last 6 explicit diagnostic tests

Privacy
- No API keys, provider configurations, media or subtitle files.
- Logs may still mention file names; feel free to review them before sharing.
- Raw dumps (crash/dumps/*.dmp, only if selected) may contain fragments of memory at crash time.
`;

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Keep only safe characters in file names to prevent path traversal or invalid characters in zip entries. */
function safeEntryName(name: string): string {
  return path.basename(name).replace(/[^\w.\-]/g, '_') || 'dump.dmp';
}

export function buildBundleEntries(
  input: DiagnosticsInput,
  options: BundleOptions,
): BuildResult {
  const root = diagnosticsRootName(input.now);
  const mtime = new Date(input.now);
  const entries: BundleEntry[] = [];
  const sizes: Array<{ name: string; bytes: number }> = [];
  const clean = (s: string) => options.redact(options.sanitize(s));

  const addText = (name: string, content: string) => {
    entries.push({ name: `${root}/${name}`, content, mtime });
    sizes.push({ name, bytes: Buffer.byteLength(content, 'utf8') });
  };
  const addJson = (name: string, value: unknown) =>
    // Native diagnostic text can contain quoted values inside JSON snapshots too.
    addText(name, toJson(mapStringsDeep(value, clean)));

  addText('README.txt', README);

  const logDays: string[] = [];
  const logsTruncated: string[] = [];
  for (const log of input.logs) {
    addText(`logs/${log.date}.jsonl`, sanitizeLogJsonl(log.text, options));
    logDays.push(log.date);
    if (log.truncated) logsTruncated.push(log.date);
  }

  let crashEventLines = 0;
  const eventFiles: Array<[string, string | null]> = [
    ['crash/crash-events.jsonl', input.crashEvents.current],
    ['crash/crash-events.1.jsonl', input.crashEvents.rotated],
  ];
  for (const [name, text] of eventFiles) {
    if (!text) continue;
    const sanitized = sanitizeEventsJsonl(text, options);
    if (!sanitized.lines) continue;
    addText(name, sanitized.text);
    crashEventLines += sanitized.lines;
  }

  addJson(
    'crash/dump-summaries.json',
    input.dumps.map((dump) => ({
      name: dump.name,
      bytes: dump.size,
      modified: new Date(dump.mtimeMs).toISOString(),
      summary: dump.summary,
    })),
  );

  const rawDumps: string[] = [];
  if (options.includeRawDumps) {
    for (const dump of input.dumps) {
      const name = `crash/dumps/${safeEntryName(dump.name)}`;
      entries.push({
        name: `${root}/${name}`,
        filePath: dump.file,
        mtime: new Date(dump.mtimeMs),
      });
      sizes.push({ name, bytes: dump.size });
      rawDumps.push(name);
    }
  }

  addJson('system.json', input.system);
  addJson('gpu.json', input.gpu);
  addJson('settings.json', input.settings);
  addJson('addon.json', input.addon);

  const manifest: BundleManifest = {
    format: 1,
    generatedAt: new Date(input.now).toISOString(),
    appVersion: input.appVersion,
    logDays,
    logsTruncated,
    crashEventLines,
    dumpSummaries: input.dumps.length,
    rawDumps,
    collectErrors: input.collectErrors.map(clean),
    files: sizes,
  };
  entries.push({
    name: `${root}/manifest.json`,
    content: toJson(manifest),
    mtime,
  });

  return { root, entries, manifest };
}

// ---------------------------------------------------------------------------
// GitHub issue prefill
// ---------------------------------------------------------------------------

export const ISSUE_URL_BASE =
  'https://github.com/rajkotpodman/video-dubbing/issues/new';

export interface IssueSummary {
  appVersion: string;
  /** e.g. "win32 10.0.19045 (x64)" */
  os: string;
  cpuModel: string | null;
  gpuNames: string[];
  /** One-line description of the most recent crash, e.g. "illegal-instruction (0xC000001D)"; null if none */
  latestCrash: string | null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Prefilled new-issue URL: includes only the environment summary, no log contents.
 * Logs are attached manually by the user as a zip file.
 */
export function buildIssueUrl(
  summary: IssueSummary,
  language: 'zh' | 'en',
): string {
  const zh = language === 'zh';
  const lines = [
    zh ? '**\u73af\u5883**' : '**Environment**',
    `- Video Dubbing: ${clip(summary.appVersion, 32)}`,
    `- OS: ${clip(summary.os, 80)}`,
    `- CPU: ${clip(summary.cpuModel ?? 'unknown', 120)}`,
    ...(summary.gpuNames.length
      ? [`- GPU: ${clip(summary.gpuNames.slice(0, 4).join(', '), 200)}`]
      : []),
    ...(summary.latestCrash
      ? [
          `- ${zh ? '\u6700\u8fd1\u4e00\u6b21\u5d29\u6e83' : 'Latest crash'}: ${clip(summary.latestCrash, 120)}`,
        ]
      : []),
    '',
    zh ? '**\u53d1\u751f\u4e86\u4ec0\u4e48**' : '**What happened**',
    zh
      ? '\uff08\u8bf7\u63cf\u8ff0\u64cd\u4f5c\u6b65\u9aa4\u548c\u73b0\u8c61\uff0c\u5e76\u628a\u5bfc\u51fa\u7684\u8bca\u65ad\u5305 zip \u62d6\u8fdb\u6765\u4e0a\u4f20\uff09'
      : '(Describe the steps and what you saw, then drag the exported diagnostics zip here)',
    '',
  ];
  const url = new URL(ISSUE_URL_BASE);
  url.searchParams.set('title', zh ? '\u95ea\u9000\u53cd\u9988' : 'Crash report');
  url.searchParams.set('body', lines.join('\n'));
  return url.toString();
}

// ---------------------------------------------------------------------------
// zip
// ---------------------------------------------------------------------------

/**
 * Write zip: write to a temporary file first and rename, so failures leave no half-written file.
 * yazl file-read errors (such as a dump deleted before export) are reported only via 'error' events and must be listened to,
 * otherwise they become uncaught exceptions.
 */
export async function writeZipFile(
  target: string,
  entries: BundleEntry[],
): Promise<number> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  const zip = new ZipFile();
  for (const entry of entries) {
    if ('filePath' in entry) {
      zip.addFile(entry.filePath, entry.name, { mtime: entry.mtime });
    } else {
      zip.addBuffer(Buffer.from(entry.content, 'utf8'), entry.name, {
        mtime: entry.mtime,
      });
    }
  }
  const out = fs.createWriteStream(temp);
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.outputStream.on('error', reject);
      out.on('error', reject);
      out.on('close', resolve);
      zip.outputStream.pipe(out);
      zip.end();
    });
    await fs.promises.rename(temp, target);
  } catch (error) {
    out.destroy();
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return (await fs.promises.stat(target)).size;
}
