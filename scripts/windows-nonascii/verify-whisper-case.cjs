'use strict';
/**
 * Single built-in whisper.cpp fix verification case (one process per case; see `runCase` in lib.mjs).
 * stdin receives UTF-8 JSON: `{ repoRoot, addon, model, audio, vadModel }`;
 * the result is printed to stdout as `RESULT:<json>`.
 *
 * Unlike the probe (`whisper-case.cjs`): this calls the addon through the app's `withNativeSafeAudioInput`
 * (the same wrapper layer used in `addonLoader.ts` for `whisperAsync`) to verify that on Windows an audio path
 * containing Chinese characters can still be transcribed normally after being replaced with a PCM buffer.
 */
const fs = require('node:fs');
const { promisify } = require('node:util');
const { requireRepoTs } = require('./ts-require.cjs');

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const { withNativeSafeAudioInput } = requireRepoTs(
  'main/helpers/engines/whisperAudioInput.ts',
);

function emit(result) {
  process.stdout.write(`RESULT:${JSON.stringify(result)}\n`, () =>
    process.exit(0),
  );
}

const message = (e) => String((e && e.message) || e);

async function main() {
  const mod = { exports: {} };
  process.dlopen(mod, payload.addon);

  const logs = [];
  let usedPcm = false;
  const raw = promisify(mod.exports.whisper);
  // Inside the wrapper, before reaching the addon: record whether the addon call receives buffered input
  const whisperAsync = withNativeSafeAudioInput(
    (params) => {
      usedPcm =
        params.pcmf32 instanceof Float32Array && params.fname_inp === '';
      return raw(params);
    },
    { log: (text, level) => logs.push(`${level}: ${text}`) },
  );

  const result = await whisperAsync({
    language: 'auto',
    model: payload.model,
    fname_inp: payload.audio,
    use_gpu: false,
    flash_attn: false,
    no_prints: false,
    comma_in_time: false,
    translate: false,
    no_timestamps: false,
    audio_ctx: 0,
    max_len: 0,
    print_progress: false,
    vad: Boolean(payload.vadModel),
    vad_model: payload.vadModel || '',
  });
  const transcription =
    result && Array.isArray(result.transcription) ? result.transcription : [];
  emit({
    ok: true,
    usedPcm,
    segments: transcription.length,
    text: transcription
      .map((s) => (Array.isArray(s) ? s[2] : ''))
      .join(' ')
      .trim(),
    logs,
  });
}

main().catch((e) => emit({ ok: false, error: message(e) }));
