/**
 * Pure utilities (no network / fs / electron) for Volcengine Doubao "Large Speech Synthesis Model"
 * (V3 unidirectional streaming HTTP, `/api/v3/tts/unidirectional`), covered by test:dubbing unit tests.
 *
 * Separate from ASR-side volcengineUtils (different endpoint and response format): TTS business
 * status codes are in chunked stream JSON frames (`{code, message, data}`, where data is base64 audio
 * and the terminal frame has code=20000000), while the HTTP layer also uses 401/403/429.
 */

export const VOLC_TTS_URL =
  'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
/** format=pcm direct output: 24kHz 16-bit mono little-endian raw PCM. */
export const VOLC_TTS_SAMPLE_RATE = 24000;

/**
 * Build auth headers: single API Key from the new "Doubao Speech" console (`X-Api-Key`, same key system
 * as Doubao Dictation ASR; Volcengine Ark / LLM inference API Keys are not interchangeable and will return 401).
 * `X-Api-Resource-Id` selects the model version and billing product, and must match the voice version.
 */
export function buildVolcTtsHeaders(
  apiKey: unknown,
  resourceId: unknown,
  requestId: string,
): Record<string, string> {
  return {
    'X-Api-Key': String(apiKey ?? '').trim(),
    'X-Api-Resource-Id': String(resourceId ?? '').trim() || 'seed-tts-2.0',
    'X-Api-Request-Id': requestId,
    'Content-Type': 'application/json',
  };
}

/**
 * Route synthesis resource version by voice: voices starting with `S_` are cloned voice slots purchased
 * in the console and must use `seed-icl-2.0` (Voice Cloning ICL 2.0 character edition); others use the instance config.
 */
export function volcResourceIdForVoice(
  voice: unknown,
  configured: unknown,
): string {
  if (typeof voice === 'string' && voice.startsWith('S_')) {
    return 'seed-icl-2.0';
  }
  return String(configured ?? '').trim();
}

/**
 * speed (rate multiplier) -> `audio_params.speech_rate`: officially -50 = 0.5x speed,
 * 0 = normal speed, 100 = 2x speed, which is linear `(speed - 1) * 100`, clamped to [-50, 100]
 * (i.e., speed [0.5, 2.0], fully covering the practical alignment engine range).
 * Returns null for invalid values or if converted value is ~0 (caller omits field to use server default).
 */
export function speedToVolcSpeechRate(
  speed: number | undefined,
): number | null {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return null;
  const rate = Math.round((s - 1) * 100);
  if (rate === 0) return null;
  return Math.min(100, Math.max(-50, rate));
}

/**
 * Build request body: `user.uid` is a required arbitrary caller identifier, fixed to the app name (same as ASR side).
 * `format=pcm` (official docs note wav returns multiple headers in streaming mode and cannot be used);
 * omits speech_rate when null.
 */
export function buildVolcTtsBody(
  text: string,
  speaker: string,
  speed?: number,
): Record<string, unknown> {
  const speechRate = speedToVolcSpeechRate(speed);
  return {
    user: { uid: 'video-subtitle-master' },
    req_params: {
      text,
      speaker,
      audio_params: {
        format: 'pcm',
        sample_rate: VOLC_TTS_SAMPLE_RATE,
        ...(speechRate !== null ? { speech_rate: speechRate } : {}),
      },
    },
  };
}

/** Structured output of parseVolcTtsStream (success/failure judgment is left to the caller). */
export interface VolcTtsStreamResult {
  /** Base64-decoded audio chunks concatenated in order (raw PCM). */
  pcm: Buffer;
  /** Code of the first error frame (not 0 and not 20000000); null if no error. */
  errorCode: number | null;
  /** Terminal frame code (20000000 on normal completion); null if no terminal frame seen. */
  endCode: number | null;
  /** Message carried by the error or terminal frame (first seen is recorded). */
  message: string;
}

/**
 * Extract top-level JSON frames from the full chunked response (brace scanning, supporting both
 * "line-delimited" and "unseparated concatenated" formats), skipping braces/escapes inside strings per JSON rules.
 */
export function createVolcTtsChunkParser(strict = false) {
  let depth = 0;
  let pending = '';
  let inString = false;
  let escaped = false;
  return {
    push(text: string): string[] {
      const out: string[] = [];
      for (const ch of text) {
        if (!depth && ch !== '{') {
          if (strict && !/\s/.test(ch))
            throw new Error('Doubao TTS: invalid JSON stream');
          continue;
        }
        pending += ch;
        if (strict && pending.length > 2 * 1024 * 1024)
          throw new Error('Doubao TTS: JSON audio frame exceeds 2 MiB');
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
          out.push(pending);
          pending = '';
        }
      }
      return out;
    },
    finish() {
      if (strict && depth) throw new Error('Doubao TTS: truncated JSON stream');
    },
  };
}

function extractJsonChunks(text: string): string[] {
  return createVolcTtsChunkParser().push(text);
}

/** Backpressure-aware PCM bridge. Cancelling preview immediately cancels the HTTP reader. */
export function volcTtsPcmStream(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parser = createVolcTtsChunkParser(true);
  const frames: string[] = [];
  let eof = false;
  let ended = false;
  let cancelled = false;
  let pcmBytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!cancelled) {
          while (frames.length) {
            const chunk = JSON.parse(frames.shift()!);
            if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk))
              throw new Error('Doubao TTS: invalid response frame');
            const code = Number(chunk.code ?? chunk.header?.code);
            if (!Number.isFinite(code))
              throw new Error('Doubao TTS: missing response code');
            if (code !== 0 && code !== 20000000)
              throw new Error(
                volcTtsErrorHint(
                  200,
                  code,
                  String(chunk.message ?? chunk.header?.message ?? ''),
                ),
              );
            if (ended) throw new Error('Doubao TTS: data after completion');
            if (code === 20000000) ended = true;
            if (chunk.data != null && chunk.data !== '') {
              if (typeof chunk.data !== 'string')
                throw new Error('Doubao TTS: invalid base64 audio');
              const pcm = Buffer.from(chunk.data, 'base64');
              if (pcm.toString('base64') !== chunk.data)
                throw new Error('Doubao TTS: invalid base64 audio');
              if (pcm.length) {
                pcmBytes += pcm.length;
                controller.enqueue(pcm);
                return;
              }
            }
          }
          if (eof) {
            parser.finish();
            if (!ended) throw new Error('Doubao TTS: incomplete audio response');
            if (pcmBytes % 2)
              throw new Error('Doubao TTS: incomplete PCM sample');
            controller.close();
            reader.releaseLock();
            return;
          }
          const result = await reader.read();
          if (cancelled) return;
          eof = result.done;
          frames.push(
            ...parser.push(
              eof
                ? decoder.decode()
                : decoder.decode(result.value, { stream: true }),
            ),
          );
        }
      } catch (error) {
        if (!cancelled) controller.error(error);
        await reader.cancel().catch(() => {});
      }
    },
    async cancel() {
      cancelled = true;
      frames.length = 0;
      await reader.cancel().catch(() => {});
    },
  });
}

/**
 * Parse full chunked stream text (verified on live device 2026-07: normal streams use line-delimited JSON frames;
 * HTTP 401 etc. error bodies have the form `{"header":{"code":45000010,"message":...}}`):
 * - Audio frame (code=0 with non-empty data) -> base64 decode and concatenate PCM in order;
 * - Terminal frame (code=20000000) -> record endCode;
 * - Error frame (top-level code or header.code not 0 and not 20000000) -> record first
 *   errorCode + message and stop (subsequent frames are not consumed);
 * - Unparseable frames are skipped (tolerant of partial/empty lines).
 */
export function parseVolcTtsStream(text: string): VolcTtsStreamResult {
  const result: VolcTtsStreamResult = {
    pcm: Buffer.alloc(0),
    errorCode: null,
    endCode: null,
    message: '',
  };
  const buffers: Buffer[] = [];
  for (const raw of extractJsonChunks(text)) {
    let chunk: {
      code?: unknown;
      message?: unknown;
      data?: unknown;
      header?: { code?: unknown; message?: unknown };
    };
    try {
      chunk = JSON.parse(raw);
    } catch {
      continue;
    }
    const code = Number(chunk?.code ?? chunk?.header?.code ?? 0);
    if (code === 0) {
      if (typeof chunk?.data === 'string' && chunk.data) {
        buffers.push(Buffer.from(chunk.data, 'base64'));
      }
      continue;
    }
    if (code === 20000000) {
      result.endCode = code;
      if (!result.message) result.message = String(chunk?.message ?? '');
      continue;
    }
    result.errorCode = code;
    result.message = String(chunk?.message ?? chunk?.header?.message ?? '');
    break;
  }
  result.pcm = Buffer.concat(buffers);
  return result;
}

/**
 * Error classification -> actionable message (design decision 5, revised per 2026-07 live testing):
 * Dual-track evaluation of HTTP layer and in-stream business codes.
 * - HTTP 401/403: Credentials (observed invalid Key = 401 + header.code 45000010
 *   "Invalid X-Api-Key"; Ark Key is incompatible / service not activated);
 * - HTTP 429 or message containing concurrency/quota: concurrency rate limit;
 * - 45000000 + speaker/permission: unauthorized voice (e.g. unpurchased voice / unauthorized cloned voice);
 * - 55000000 + mismatch: live testing showed both "bad voice id" and "resource version mismatch" return this code,
 *   so the message covers both causes;
 * - 40402003: single-request text too long (guarded by maxCharsPerRequest beforehand, serves as fallback).
 */
export function volcTtsErrorHint(
  httpStatus: number,
  code: number | null,
  message: string,
): string {
  const detail = [
    code !== null ? `code ${code}` : '',
    (message ?? '').trim().slice(0, 200),
  ]
    .filter(Boolean)
    .join(' ');
  const suffix = detail ? ` - ${detail}` : '';
  const msg = (message ?? '').toLowerCase();

  if (httpStatus === 401 || httpStatus === 403) {
    return `Doubao TTS: HTTP ${httpStatus}${suffix}. Please check your API Key: it must be issued by the "Doubao Speech" console (Volcengine Ark / LLM inference Keys are incompatible), and ensure the Speech Synthesis Large Model service is enabled on your account`;
  }
  if (httpStatus === 429 || /concurrency|quota/.test(msg)) {
    return `Doubao TTS: Concurrency/quota limit reached${suffix}. Please lower this instance's concurrency (default 2) or try again later; free quotas and character-based plans have limited concurrency caps`;
  }
  if (code === 45000000 && /speaker|permission/.test(msg)) {
    return `Doubao TTS: Voice unavailable${suffix}. Please check if the voice id spelling is correct and whether your account has enabled the product for this voice; for cloned voices (starting with S_), confirm training is complete and belongs to the current account`;
  }
  if (code === 55000000 && /mismatch/.test(msg)) {
    return `Doubao TTS: Invalid voice id or resource version mismatch${suffix}. Please check the voice id spelling; 2.0 voices (*_uranus_bigtts, etc.) require seed-tts-2.0, and 1.0 voices (*_mars/moon_bigtts, etc.) require seed-tts-1.0`;
  }
  if (code === 40402003) {
    return `Doubao TTS: Single-request text too long${suffix}. Please split this subtitle line`;
  }
  return `Doubao TTS: Synthesis failed (HTTP ${httpStatus}${suffix})`;
}
