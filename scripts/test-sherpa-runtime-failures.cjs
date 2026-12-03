/**
 * Wiring tests for "turning silent failures into explicit errors" in the main-process sherpa runtime.
 *
 * Real-world scenario (GitHub Actions windows-latest with Chinese characters in path): the VAD constructor does not throw,
 * only writes `... Silero vad model file '...' does not exist` and `Errors in config` to stderr, then logs one line of
 * `vad is nullptr` per call and "succeeds" with 0 speech segments. The runtime must turn this into an error with a reason
 * and release the worker (otherwise the cached null VAD causes every subsequent request to fail silently).
 *
 * Drives the real sherpaFunasrRuntime.ts using a fake utilityProcess host (electron / store / host are stubbed).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const repoRoot = path.resolve(__dirname, '..');
const runtimeFile = path.join(
  repoRoot,
  'main/helpers/sherpaOnnx/sherpaFunasrRuntime.ts',
);

const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];

const fixture = {
  hosts: [],
  logs: [],
  language: 'en',
  /** Staging stub: paths in the map are treated as staged successfully; others are returned as-is (equivalent to falling back on staging failure) */
  staged: new Map(),
};

class FakeHost {
  constructor(options) {
    this.options = options;
    this.posted = [];
    this.messageListeners = [];
    this.exitListeners = [];
    this.killed = false;
  }
  onMessage(listener) {
    this.messageListeners.push(listener);
  }
  onExit(listener) {
    this.exitListeners.push(listener);
  }
  postMessage(message) {
    this.posted.push(message);
  }
  kill() {
    this.killed = true;
    queueMicrotask(() =>
      this.exitListeners.forEach((listener) =>
        listener({
          code: 0,
          killedByUs: true,
          classification: {},
          stderrTail: '',
        }),
      ),
    );
  }
  /** worker message from */
  emit(message) {
    this.messageListeners.forEach((listener) => listener(message));
  }
  /** worker write to stderr a line of */
  stderr(line) {
    this.options.onStderrLine?.(line);
  }
  lastRequest() {
    return this.posted[this.posted.length - 1];
  }
}

require.extensions['.ts'] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );

Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: { getPath: () => 'C:\\Users\\\u5f20\u4e09\\AppData\\Roaming\\SmartSub' },
    };
  }
  if (parent?.filename === runtimeFile) {
    switch (request) {
      case '../storeManager':
        return {
          logMessage: (message, level) =>
            fixture.logs.push({ message: String(message), level }),
          store: {
            get: (key) =>
              key === 'settings' ? { language: fixture.language } : undefined,
          },
        };
      case '../utils':
        return { getExtraResourcesPath: () => '/app/resources' };
      case './sherpaLibPaths':
        return {
          getSherpaLibDir: () => '/lib/sherpa',
          isSherpaLibInstalled: () => true,
        };
      case './nativeSafePath':
        return {
          ensureNativeSafeModelPath: (file) => fixture.staged.get(file) ?? file,
        };
      case '../crash/appUtilityHost':
        return {
          spawnAppUtilityHost: (options) => {
            const host = new FakeHost(options);
            fixture.hosts.push(host);
            return host;
          },
        };
      case '../crash/crashContext':
        return { beginCrashContext: () => () => {} };
      case '../crash/utilityHost':
        return {
          buildSherpaWorkerEnv: () => ({}),
          describeHostExit: () => 'exit',
        };
      default:
        break;
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

// Verbatim excerpts from a real Windows run (the Chinese username in the path was CI's `Chinese users-test`)
const WIN_REASON =
  "D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\csrc\\silero-vad-model-config.cc:Validate:60 Silero vad model file 'D:\\a\\_temp\\smartsub\\\u4e2d\u6587\u7528\u6237-test\\silero_vad.onnx' does not exist";
const WIN_GENERIC =
  'D:\\a\\sherpa-onnx\\sherpa-onnx\\sherpa-onnx\\c-api\\c-api.cc:SherpaOnnxCreateVoiceActivityDetector:1330 Errors in config';
const REASON_TEXT =
  "Silero vad model file 'D:\\a\\_temp\\smartsub\\\u4e2d\u6587\u7528\u6237-test\\silero_vad.onnx' does not exist";

const CJK_VAD = 'C:\\Users\\\u5f20\u4e09\\AppData\\Local\\SmartSub\\silero_vad.onnx';
const ASCII_VAD =
  'C:\\ProgramData\\SmartSub\\native-safe\\abc\\silero_vad.onnx';
const CJK_ASR = 'D:\\\u6a21\u578b\\sense-voice\\model.onnx';

const VAD_PARAMS = {
  vad_threshold: 0.5,
  vad_min_speech_duration_ms: 200,
  vad_min_silence_duration_ms: 300,
  vad_max_speech_duration_s: 0,
};

function senseVoiceModel(overrides = {}) {
  return {
    vadModel: CJK_VAD,
    modelType: 'sense_voice',
    asrModel: 'D:\\models\\sense-voice\\model.onnx',
    tokens: 'D:\\models\\sense-voice\\tokens.txt',
    params: { provider: 'cpu', num_threads: 2 },
    ...overrides,
  };
}

function freshRuntime() {
  delete require.cache[runtimeFile];
  fixture.hosts.length = 0;
  fixture.logs.length = 0;
  fixture.staged.clear();
  fixture.language = 'en';
  return require(runtimeFile).getSherpaFunasrRuntime();
}

async function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NULL_LINES = 40;

function failVadOnWorker(host) {
  host.stderr(WIN_REASON);
  host.stderr(WIN_GENERIC);
  for (let i = 0; i < NULL_LINES; i++) host.stderr('vad is nullptr');
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (error) {
    console.error(`✗ ${name}`);
    throw error;
  }
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new assert.AssertionError({ message: 'expected a rejection' });
}

async function main() {
  await test('transcribe: stderr arrives first, 0 speech segments + `vad is nullptr` -> rejects with reason and releases worker', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host = fixture.hosts[0];
    failVadOnWorker(host);
    host.emit({ type: 'done', id, segments: [], vadSegments: [] });
    const error = await rejection(result);
    assert.match(
      error.message,
      /^The local voice activity detection \(VAD\) model failed to load/,
    );
    assert.ok(error.message.includes(REASON_TEXT), error.message);
    assert.equal(
      host.killed,
      true,
      'the worker holding the null VAD is released',
    );
    assert.ok(
      fixture.logs.some(
        (l) => l.level === 'error' && l.message.includes(REASON_TEXT),
      ),
      'the native reason is logged at error level',
    );
  });

  await test('transcribe: uses Chinese copy for Chinese UI language', async () => {
    const runtime = freshRuntime();
    fixture.language = 'zh';
    const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host = fixture.hosts[0];
    failVadOnWorker(host);
    host.emit({ type: 'done', id, segments: [], vadSegments: [] });
    const error = await rejection(result);
    assert.ok(
      error.message.startsWith('The local voice activity detection (VAD) model failed to load'),
      error.message,
    );
  });

  await test('race: recognized even when done arrives before stderr (waits for stderr drain)', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host = fixture.hosts[0];
    host.emit({ type: 'done', id, segments: [], vadSegments: [] });
    await sleep(40);
    failVadOnWorker(host);
    const error = await rejection(result);
    assert.ok(error.message.includes(REASON_TEXT), error.message);
  });

  await test('genuine silence (0 speech segments without `vad is nullptr`) succeeds normally without releasing worker', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.transcribe(senseVoiceModel(), 'silence.wav');
    const host = fixture.hosts[0];
    host.emit({ type: 'done', id, segments: [], vadSegments: [] });
    assert.deepEqual(await result, { segments: [], vadSegments: [] });
    assert.equal(host.killed, false);
  });

  await test('not a silent failure when recognition results exist (even if `vad is nullptr` appeared in stderr)', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host = fixture.hosts[0];
    host.stderr('vad is nullptr');
    const segments = [{ start: 0, end: 1, text: 'hello' }];
    host.emit({
      type: 'done',
      id,
      segments,
      vadSegments: [{ start: 0, end: 1 }],
    });
    assert.deepEqual((await result).segments, segments);
    assert.equal(host.killed, false);
  });

  await test('only checks new `vad is nullptr` lines since this request started: earlier ones do not taint later silent files', async () => {
    const runtime = freshRuntime();
    const first = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host = fixture.hosts[0];
    host.stderr('vad is nullptr');
    host.stderr('vad is nullptr');
    host.emit({
      type: 'done',
      id: first.id,
      segments: [{ start: 0, end: 1, text: 'x' }],
      vadSegments: [],
    });
    await first.result;
    const second = runtime.transcribe(senseVoiceModel(), 'b.wav');
    host.emit({ type: 'done', id: second.id, segments: [], vadSegments: [] });
    assert.deepEqual(await second.result, { segments: [], vadSegments: [] });
    assert.equal(host.killed, false);
  });

  await test('detectSpeech: also turns silent null VAD into an error', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.detectSpeech('a.wav', CJK_VAD, VAD_PARAMS);
    const host = fixture.hosts[0];
    failVadOnWorker(host);
    host.emit({ type: 'done', id, segments: [] });
    const error = await rejection(result);
    assert.ok(error.message.includes(REASON_TEXT), error.message);
    assert.equal(host.killed, true);
  });

  await test('detectSpeech: genuine silence returns an empty array as usual', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.detectSpeech('a.wav', CJK_VAD, VAD_PARAMS);
    fixture.hosts[0].emit({ type: 'done', id, segments: [] });
    assert.deepEqual((await result).segments, []);
  });

  await test('worker released after failure: next request spawns a new worker and does not inherit old count', async () => {
    const runtime = freshRuntime();
    const first = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const firstHost = fixture.hosts[0];
    failVadOnWorker(firstHost);
    firstHost.emit({
      type: 'done',
      id: first.id,
      segments: [],
      vadSegments: [],
    });
    await rejection(first.result);
    await sleep(5);
    const second = runtime.transcribe(senseVoiceModel(), 'b.wav');
    assert.equal(fixture.hosts.length, 2, 'a new worker is spawned');
    fixture.hosts[1].emit({
      type: 'done',
      id: second.id,
      segments: [],
      vadSegments: [],
    });
    assert.deepEqual(await second.result, { segments: [], vadSegments: [] });
  });

  await test('worker replaced while waiting for stderr drain: still rejects with error without killing the new worker', async () => {
    const runtime = freshRuntime();
    const a = runtime.transcribe(senseVoiceModel(), 'a.wav');
    const host1 = fixture.hosts[0];
    failVadOnWorker(host1);
    host1.emit({ type: 'done', id: a.id, segments: [], vadSegments: [] });
    runtime.dispose(); // Released elsewhere while waiting for the worker
    await sleep(5);
    const b = runtime.transcribe(senseVoiceModel(), 'b.wav');
    const host2 = fixture.hosts[1];
    assert.ok(host2, 'a new worker serves the next request');
    const error = await rejection(a.result);
    assert.ok(error.message.includes(REASON_TEXT), error.message);
    assert.equal(host2.killed, false, 'the rebuilt worker is left alone');
    host2.emit({
      type: 'done',
      id: b.id,
      segments: [{ start: 0, end: 1, text: 'ok' }],
      vadSegments: [],
    });
    assert.equal((await b.result).segments.length, 1);
  });

  await test('Windows + VAD path still contains non-ASCII (falls back to original path on staging failure): error suggests Unified Storage Directory', async () => {
    await withPlatform('win32', async () => {
      const runtime = freshRuntime(); // Staging map has no entry -> original path
      const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
      const host = fixture.hosts[0];
      failVadOnWorker(host);
      host.emit({ type: 'done', id, segments: [], vadSegments: [] });
      const error = await rejection(result);
      assert.ok(
        error.message.includes('Unified Storage Directory'),
        error.message,
      );
    });
  });

  await test('Windows + VAD staged to ASCII path: cause is not the path, no extra path suggestion', async () => {
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      fixture.staged.set(CJK_VAD, ASCII_VAD);
      const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
      const host = fixture.hosts[0];
      assert.equal(host.lastRequest().vadModel, ASCII_VAD);
      failVadOnWorker(host);
      host.emit({ type: 'done', id, segments: [], vadSegments: [] });
      const error = await rejection(result);
      assert.equal(error.message.includes('Unified Storage Directory'), false);
      assert.ok(error.message.includes(REASON_TEXT));
    });
  });

  await test('worker throws `Please check your config!` and model path contains non-ASCII (Windows): appends path suggestion', async () => {
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      fixture.staged.set(CJK_VAD, ASCII_VAD);
      const { id, result } = runtime.transcribe(
        senseVoiceModel({ asrModel: CJK_ASR }),
        'a.wav',
      );
      fixture.hosts[0].emit({
        type: 'error',
        id,
        message: 'Error: Please check your config!',
      });
      const error = await rejection(result);
      assert.ok(
        error.message.startsWith('Error: Please check your config! '),
        error.message,
      );
      assert.ok(error.message.includes('Unified Storage Directory'));
    });
  });

  await test('nested model paths (qwen 4-part bundle) are also checked', async () => {
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      fixture.staged.set(CJK_VAD, ASCII_VAD);
      const { id, result } = runtime.transcribe(
        {
          vadModel: CJK_VAD,
          modelType: 'qwen3_asr',
          qwen: {
            convFrontend: 'D:\\models\\qwen\\conv.onnx',
            encoder: 'D:\\\u6a21\u578b\\qwen\\encoder.onnx',
            decoder: 'D:\\models\\qwen\\decoder.onnx',
            tokenizer: 'D:\\models\\qwen\\tokenizer',
          },
          params: { provider: 'cpu', num_threads: 2 },
        },
        'a.wav',
      );
      fixture.hosts[0].emit({
        type: 'error',
        id,
        message: 'Error: Please check your config!',
      });
      const error = await rejection(result);
      assert.ok(error.message.includes('Unified Storage Directory'));
    });
  });

  await test('other errors pass through unchanged: ASCII path, non-Windows, cancel, busy', async () => {
    // ASCII path (Windows)
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      fixture.staged.set(CJK_VAD, ASCII_VAD);
      const { id, result } = runtime.transcribe(senseVoiceModel(), 'a.wav');
      fixture.hosts[0].emit({
        type: 'error',
        id,
        message: 'Error: Please check your config!',
      });
      const error = await rejection(result);
      assert.equal(error.message, 'Error: Please check your config!');
    });
    // Not Windows + Chinese path
    await withPlatform('darwin', async () => {
      const runtime = freshRuntime();
      const { id, result } = runtime.transcribe(
        senseVoiceModel({ asrModel: CJK_ASR }),
        'a.wav',
      );
      fixture.hosts[0].emit({
        type: 'error',
        id,
        message: 'Error: Please check your config!',
      });
      const error = await rejection(result);
      assert.equal(error.message, 'Error: Please check your config!');
    });
    // cancel hold code
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      const { id, result } = runtime.transcribe(
        senseVoiceModel({ asrModel: CJK_ASR }),
        'a.wav',
      );
      fixture.hosts[0].emit({
        type: 'error',
        id,
        code: 'cancelled',
        message: 'cancelled',
      });
      const error = await rejection(result);
      assert.equal(error.message, 'cancelled');
      assert.equal(error.code, 'cancelled');
    });
  });

  await test('denoise: also gives path suggestion when denoiser model path contains non-ASCII (fallback on staging failure)', async () => {
    await withPlatform('win32', async () => {
      const runtime = freshRuntime();
      const { id, result } = runtime.denoise('in.wav', CJK_VAD, 'out.wav');
      fixture.hosts[0].emit({
        type: 'error',
        id,
        message: 'Error: Please check your config!',
      });
      const error = await rejection(result);
      assert.ok(error.message.includes('Unified Storage Directory'));
    });
  });

  await test('denoise success is unaffected (no VAD, no silent failure check)', async () => {
    const runtime = freshRuntime();
    const { id, result } = runtime.denoise('in.wav', ASCII_VAD, 'out.wav');
    fixture.hosts[0].emit({
      type: 'done',
      id,
      segments: [],
      sampleRate: 16000,
    });
    await result;
  });

  console.log(
    `sherpa runtime: silent native failures surfaced (${passed} cases)`,
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    require.extensions['.ts'] = originalTs;
  });
