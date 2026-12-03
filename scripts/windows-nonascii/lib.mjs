/**
 * Shared utilities for the Windows Chinese-path verification scripts
 * (probe-*.mjs and the following assertion scripts).
 *
 * Background: the native libraries (sherpa-onnx FileExists/ReadWave/WriteWave
 * and whisper.cpp audio decoding) use narrow-character APIs to open files,
 * so Windows cannot open paths containing Chinese characters when it is not
 * using the UTF-8 code page.
 * A Chinese Windows username may place the default installation directory,
 * userData, and %TEMP% under a Chinese path. These utilities create a directory
 * with a Chinese name to simulate that environment.
 *
 * Each case runs in a separate child process; native libraries write directly
 * to stderr (for example, `vad is nullptr`). This avoids a native crash from
 * one case affecting attribution of the other application cases.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

/** Use a non-ASCII directory name with any ANSI code page to simulate a Chinese username. */
export const NON_ASCII_DIR = '\u4e2d\u6587\u7528\u6237-test';

/** with scripts/fetch-sherpa-native.mjs of getPlatformKey() consistent. */
export function sherpaPlatformKey() {
  const arch = process.arch === 'ia32' ? 'ia32' : process.arch;
  if (process.platform === 'win32') {
    return `win-${arch === 'arm64' ? 'x64' : arch}`;
  }
  if (process.platform === 'darwin') return `darwin-${arch}`;
  return `linux-${arch}`;
}

/** Sherpa native library directory: prioritize environment variables; otherwise use the fetch-sherpa-native.mjs output directory. */
export function sherpaLibDir() {
  return (
    process.env.SHERPA_ONNX_LIB_DIR ||
    path.join(
      repoRoot,
      'extraResources',
      'sherpa',
      'native',
      sherpaPlatformKey(),
    )
  );
}

function regValue(name) {
  const r = spawnSync(
    'reg.exe',
    [
      'query',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage',
      '/v',
      name,
    ],
    { encoding: 'utf8' },
  );
  const m = /REG_SZ\s+(\S+)/.exec(r.stdout || '');
  return m ? m[1] : null;
}

/** Machine information;Windows Upper band ANSI / OEM code page(ACP for 65001 means enabled UTF-8 code page). */
export function machineInfo() {
  const info = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    release: os.release(),
  };
  if (process.platform === 'win32') {
    info.acp = regValue('ACP');
    info.oemcp = regValue('OEMCP');
  }
  return info;
}

/** Create a new pair of working directories:ascii(control)with nonAscii(Contains Chinese directory name). */
export function prepareWorkDirs(label) {
  const base = process.env.RUNNER_TEMP || os.tmpdir();
  const root = path.join(base, `smartsub-nonascii-${label}-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  const ascii = path.join(root, 'ascii');
  const nonAscii = path.join(root, NON_ASCII_DIR);
  fs.mkdirSync(ascii, { recursive: true });
  fs.mkdirSync(nonAscii, { recursive: true });
  return { root, ascii, nonAscii };
}

export function copyInto(dir, src, name = path.basename(src)) {
  const dest = path.join(dir, name);
  fs.copyFileSync(src, dest);
  return dest;
}

/** ASCII-only nested directory beyond MAX_PATH; each component stays below 255. */
export function makeLongAudioDir(root) {
  const directory = path.join(
    root,
    'a'.repeat(80),
    'b'.repeat(80),
    'c'.repeat(80),
  );
  if (/[^\x00-\x7F]/.test(directory) || directory.length < 260) {
    throw new Error('Long-path fixture requires an ASCII temporary root');
  }
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function ffmpegPath() {
  for (const id of ['@ffmpeg-installer/ffmpeg', 'ffmpeg-static']) {
    try {
      const mod = require(id);
      const p = typeof mod === 'string' ? mod : mod && mod.path;
      if (p && fs.existsSync(p)) return p;
    } catch {
      /* try next one */
    }
  }
  return 'ffmpeg';
}

/** Generated using the included real-person voice samples 16kHz mono PCM16 wav(The same format as the temporary audio used for transcribe by the app). */
export function makeSpeechWav(dest) {
  const src = path.join(repoRoot, 'extraResources', 'sample-onboarding.mp3');
  const r = spawnSync(
    ffmpegPath(),
    [
      '-y',
      '-v',
      'error',
      '-i',
      src,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      dest,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0 || !fs.existsSync(dest)) {
    throw new Error(`ffmpeg failed: ${r.stderr || r.error || r.status}`);
  }
  return dest;
}

/** child process environment:Add the native library directory to PATH(Windows on PATH The key name case is not fixed). */
export function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  const libDir = extra.SHERPA_ONNX_LIB_DIR || process.env.SHERPA_ONNX_LIB_DIR;
  if (libDir) {
    const key =
      Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    env[key] = `${libDir}${path.delimiter}${env[key] || ''}`;
  }
  return env;
}

/**
 * Run a use case script in a separate child process:payload by stdin to UTF-8 JSON incoming(Avoid command line
 * Parameter encoding problem),The use case script converts the results to `RESULT:<json>` print to stdout the last line of.
 */
export function runCase(
  script,
  payload,
  { env = {}, timeoutMs = 180000 } = {},
) {
  const r = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ repoRoot, ...payload }),
    encoding: 'utf8',
    env: childEnv(env),
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  });
  const line = (r.stdout || '')
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('RESULT:'));
  let result = null;
  if (line) {
    try {
      result = JSON.parse(line.slice('RESULT:'.length));
    } catch {
      /* keep null */
    }
  }
  return {
    status: r.status,
    signal: r.signal,
    spawnError: r.error ? String(r.error) : null,
    stderr: r.stderr || '',
    result,
  };
}

/** stderr The number of rows in which a certain feature string appears. */
export function countLines(text, pattern) {
  return text.split(/\r?\n/).filter((l) => pattern.test(l)).length;
}

/** stderr The first few lines after deduplication(Exclude specified characteristics),Used to show the specific reasons given by the native library. */
export function sampleLines(text, { exclude, limit = 6 } = {}) {
  const seen = new Set();
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || (exclude && exclude.test(l)) || seen.has(l)) continue;
    seen.add(l);
    out.push(l);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * assertion collector:One failure does not interrupt,Run through them all and then summarize them(process.exitCode Pressed by the caller failed settings).
 * Output each item PASS / FAIL,and reserved to job summary Use.
 */
export function createChecks() {
  const rows = [];
  return {
    rows,
    check(name, ok, detail = '') {
      rows.push({ name, ok: Boolean(ok), detail });
      console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n        ${detail}` : ''}`,
      );
      return Boolean(ok);
    },
    /** Information for reference only,Not counted as passing / failed */
    note(message) {
      console.log(`INFO  ${message}`);
    },
    get failed() {
      return rows.filter((r) => !r.ok).length;
    },
  };
}

/** append to GitHub Actions of job summary(Ignored when running locally). */
export function appendSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${markdown}\n`);
}
