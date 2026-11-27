import { v4 as uuidv4 } from 'uuid';
import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';
import type { TtsSynthesizeResult } from './types';
import { TaskCancelledError } from '../../helpers/taskContext';
import { writePcmAsWav } from '../../helpers/dubbing/audioPipeline';
import { streamPreviewAudio } from './previewStream';
import {
  VOLC_TTS_SAMPLE_RATE,
  VOLC_TTS_URL,
  buildVolcTtsBody,
  buildVolcTtsHeaders,
  parseVolcTtsStream,
  volcResourceIdForVoice,
  volcTtsErrorHint,
  volcTtsPcmStream,
} from './volcengineTtsUtils';

/**
 * Volcengine Doubao TTS synthesis (V3 unidirectional streaming HTTP, X-Api-Key auth).
 *
 * - Full synthesis validates the complete JSON stream; preview incrementally parses PCM and limits to 3 seconds;
 * - `format=pcm` (24kHz) builds WAV header locally and writes to disk without ffmpeg (same path as ElevenLabs);
 * - speedControl='native': converts speed to audio_params.speech_rate [-50,100];
 * - Dual-track errors: HTTP 401/403/429 + in-stream business codes (45000000/55000000, etc.),
 *   producing targeted guidance via volcTtsErrorHint; no automatic retry (fallback is single-line rerun on failed rows).
 */
export async function synthesizeWithVolcengine(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('Doubao TTS: API Key is required');
  // Cloned voices starting with S_ automatically switch to seed-icl-2.0 (voice cloning resource); standard voices keep the instance configuration.
  const resourceId = volcResourceIdForVoice(request.voice, provider.resourceId);
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (request.signal) signals.push(request.signal);

  let res: Response;
  try {
    res = await fetch(VOLC_TTS_URL, {
      method: 'POST',
      headers: buildVolcTtsHeaders(apiKey, resourceId, uuidv4()),
      body: JSON.stringify(
        buildVolcTtsBody(request.text, request.voice, request.speed),
      ),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (request.signal?.aborted) throw new TaskCancelledError();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Doubao TTS: Request failed (${msg}). Please check your network connection`);
  }

  if (!res.ok) {
    let bodyText: string;
    try {
      bodyText = await res.text();
    } catch (error) {
      if (request.signal?.aborted) throw new TaskCancelledError();
      throw error;
    }
    const parsed = parseVolcTtsStream(bodyText);
    throw new Error(
      volcTtsErrorHint(
        res.status,
        parsed.errorCode,
        parsed.message || bodyText.slice(0, 200),
      ),
    );
  }
  if (!res.body) throw new Error('Doubao TTS: empty audio response');
  if (request.signal?.aborted) {
    await res.body.cancel();
    throw new TaskCancelledError();
  }
  const stream = volcTtsPcmStream(res.body);
  if (request.preview) return streamPreviewAudio(stream, request, true);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    if (request.signal?.aborted) throw new TaskCancelledError();
  } catch (error) {
    if (request.signal?.aborted) throw new TaskCancelledError();
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const pcm = Buffer.concat(chunks);
  if (!pcm.length) throw new Error('Doubao TTS: empty audio response');
  const durationMs = writePcmAsWav(
    pcm,
    VOLC_TTS_SAMPLE_RATE,
    request.outWavPath,
  );
  return { wavPath: request.outWavPath, durationMs };
}

function toPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
