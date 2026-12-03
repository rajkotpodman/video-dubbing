'use strict';
/**
 * Single built-in whisper.cpp addon probe case (one process per case; see
 * runCase in lib.mjs).
 * stdin receives UTF-8 JSON: { addon, model, audio, vadModel }. The result is
 * printed with `RESULT:<json>` at the end.
 *
 * If the addon cannot read the audio specified by fname_inp, it prints
 * `error: failed to read audio file` to stderr and continues; the Promise still
 * resolves, but no segments are produced.
 */
const fs = require('node:fs');

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));

function emit(result) {
  process.stdout.write(`RESULT:${JSON.stringify(result)}\n`, () =>
    process.exit(0),
  );
}

const message = (e) => String((e && e.message) || e);

function main() {
  const mod = { exports: {} };
  process.dlopen(mod, payload.addon);
  const params = {
    language: 'auto',
    model: payload.model,
    fname_inp: payload.audio || '',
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
  };
  mod.exports.whisper(params, (err, result) => {
    if (err) {
      emit({ ok: false, error: message(err) });
      return;
    }
    const transcription =
      result && Array.isArray(result.transcription) ? result.transcription : [];
    emit({
      ok: true,
      segments: transcription.length,
      text: transcription
        .map((s) => (Array.isArray(s) ? s[2] : ''))
        .join(' ')
        .trim()
        .slice(0, 120),
      keys: Object.keys(result || {}),
    });
  });
}

try {
  main();
} catch (e) {
  emit({ ok: false, error: message(e) });
}
