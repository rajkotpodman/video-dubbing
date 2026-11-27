import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';
import type { TtsSynthesizeResult } from './types';
import { streamPreviewAudio } from './previewStream';
import { TaskCancelledError } from '../../helpers/taskContext';
import { writePcmAsWav } from '../../helpers/dubbing/audioPipeline';
import {
  ELEVENLABS_PCM_SAMPLE_RATE,
  buildElevenLabsBody,
  buildElevenLabsTtsURL,
  buildElevenLabsVoicesURL,
  mapElevenLabsVoices,
  normalizeElevenLabsTtsBaseURL,
} from './elevenlabsTtsUtils';

/**
 * ElevenLabs TTS (REST text-to-speech/{voiceId}, xi-api-key).
 *
 * - `output_format=pcm_24000` outputs raw PCM directly, assembling WAV headers locally with zero ffmpeg transcoding;
 * - speedControl='native': voice_settings.speed (clamped to [0.7, 1.2] inside provider,
 *   with any excess handled by the alignment engine's cloud atempo re-measurement branch);
 * - Not directly reachable in mainland China: network errors include proxy guidance text.
 */

/** Guidance message for network unreachable errors (appended after the original error, displayed directly in the UI). */
const ELEVEN_NETWORK_HINT =
  'ElevenLabs is not directly reachable in mainland China. Please configure a system network proxy and retry, or switch to another dubbing provider.';

function toPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function readErrorDetail(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return '';
  }
  try {
    // ElevenLabs error shape: { detail: { status, message } } or { detail: '...' }
    const j = JSON.parse(text) as {
      detail?: { message?: unknown } | string;
    };
    if (typeof j?.detail === 'string') return j.detail;
    if (j?.detail?.message) return String(j.detail.message);
  } catch {
    /* non-JSON */
  }
  return text.slice(0, 200);
}

export async function synthesizeWithElevenLabs(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('ElevenLabs TTS: API key is required');
  const model = String(provider.model ?? '').trim() || 'eleven_multilingual_v2';
  const base = normalizeElevenLabsTtsBaseURL(provider.apiUrl);
  const url = buildElevenLabsTtsURL(base, request.voice).replace(
    '?',
    request.preview ? '/stream?' : '?',
  );
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (request.signal) signals.push(request.signal);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        buildElevenLabsBody(request.text, model, request.speed),
      ),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (request.signal?.aborted) throw new TaskCancelledError();
    const msg = e instanceof Error ? e.message : String(e);
    // Unify timeout (AbortSignal.timeout) and connection failures under network guidance.
    throw new Error(
      `ElevenLabs TTS: request failed (${msg}). ${ELEVEN_NETWORK_HINT}`,
    );
  }
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    if (res.status === 401) {
      // Distinguish restricted-permission keys (missing_permissions) from invalid keys in guidance.
      const hint = /missing the permission/i.test(detail)
        ? 'This key has restricted permissions: go to ElevenLabs dashboard ▸ API Keys, edit this key, and check the Text to Speech permission (or use an unrestricted key)'
        : 'Please check whether xi-api-key is valid';
      throw new Error(
        `ElevenLabs TTS: HTTP 401${detail ? ` - ${detail}` : ''}. ${hint}`,
      );
    }
    if (res.status === 402 && /library voices/i.test(detail)) {
      // Free accounts can only use premade/own voices via API; library voices return 402.
      throw new Error(
        `ElevenLabs TTS: HTTP 402 - ${detail}. This voice_id is a library voice (not available via API on free accounts): remove it from your voice list and use a default premade voice or a voice id added under dashboard ▸ My Voices instead`,
      );
    }
    throw new Error(
      `ElevenLabs TTS: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`,
    );
  }
  if (request.preview) return streamPreviewAudio(res.body, request, true);
  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length === 0) {
    throw new Error('ElevenLabs TTS: empty audio response');
  }
  const durationMs = writePcmAsWav(
    pcm,
    ELEVENLABS_PCM_SAMPLE_RATE,
    request.outWavPath,
  );
  return { wavPath: request.outWavPath, durationMs };
}

/**
 * Fetch the account voice list (GET /v1/voices, requires voices_read permission on the key):
 * returns id -> name so the "Dubbing Services" page can map unreadable voice_ids to voice names.
 */
export async function listElevenLabsVoices(
  provider: TtsProvider,
): Promise<import('../../../types/ttsVoice').TtsVoiceEntry[]> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('ElevenLabs TTS: API key is required');
  const base = normalizeElevenLabsTtsBaseURL(provider.apiUrl);
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  let res: Response;
  try {
    res = await fetch(buildElevenLabsVoicesURL(base), {
      method: 'GET',
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      `ElevenLabs TTS: request failed (${msg}). ${ELEVEN_NETWORK_HINT}`,
    );
  }
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    if (res.status === 401 && /missing the permission/i.test(detail)) {
      throw new Error(
        `ElevenLabs TTS: HTTP 401 - ${detail}. This key is missing the Voices read permission: go to dashboard ▸ API Keys, enable Voices read for this key, and retry`,
      );
    }
    throw new Error(
      `ElevenLabs TTS: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`,
    );
  }
  const voices = mapElevenLabsVoices(await res.json());
  if (voices.length === 0) {
    throw new Error('ElevenLabs TTS: account voice list is empty');
  }
  return voices;
}
