/**
 * Pure utilities for ElevenLabs TTS (no network / fs / electron), covered by test:dubbing unit tests.
 * Separate from ASR-side elevenlabsUtils (different endpoints and conversion semantics, not shared).
 */

import {
  normalizeTtsVoiceMetadata,
  type TtsVoiceEntry,
} from '../../../types/ttsVoice';

const ELEVENLABS_DEFAULT_BASE = 'https://api.elevenlabs.io/v1';

/** Conservative speed range recommended by docs; out-of-range values return 422 on some models, and residuals go to atempo re-measurement. */
export const ELEVENLABS_SPEED_MIN = 0.7;
export const ELEVENLABS_SPEED_MAX = 1.2;

/** pcm_24000 output: 24kHz 16-bit mono little-endian raw PCM. */
export const ELEVENLABS_OUTPUT_FORMAT = 'pcm_24000';
export const ELEVENLABS_PCM_SAMPLE_RATE = 24000;

/**
 * Normalize Base URL: empty/invalid -> official default; strip accidentally pasted /text-to-speech suffix; strip trailing slash.
 */
export function normalizeElevenLabsTtsBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) return ELEVENLABS_DEFAULT_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return ELEVENLABS_DEFAULT_BASE;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return ELEVENLABS_DEFAULT_BASE;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname =
    normalizedPath.replace(/\/text-to-speech(\/[^/]*)?$/i, '') || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/** Build synthesis endpoint: `{base}/text-to-speech/{voiceId}?output_format=pcm_24000`. */
export function buildElevenLabsTtsURL(
  baseURL: string,
  voiceId: string,
): string {
  return `${baseURL.replace(/\/$/, '')}/text-to-speech/${encodeURIComponent(
    voiceId.trim(),
  )}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;
}

/** Build account voice list endpoint: `{base}/voices` (GET, requires voices_read permission). */
export function buildElevenLabsVoicesURL(baseURL: string): string {
  return `${baseURL.replace(/\/$/, '')}/voices`;
}

/** /v1/voices response -> [{id, name}] (lenient parsing, malformed entries skipped). */
export function mapElevenLabsVoices(raw: unknown): TtsVoiceEntry[] {
  const voices = (raw as { voices?: unknown })?.voices;
  if (!Array.isArray(voices)) return [];
  const out: TtsVoiceEntry[] = [];
  for (const v of voices) {
    const id = String((v as { voice_id?: unknown })?.voice_id ?? '').trim();
    const name = String((v as { name?: unknown })?.name ?? '').trim();
    if (id)
      out.push({
        id,
        name: name || id,
        ...normalizeTtsVoiceMetadata({
          lang: v?.labels?.language,
          gender: v?.labels?.age === 'child' ? 'child' : v?.labels?.gender,
          styles: [v?.labels?.use_case, v?.labels?.descriptive].filter(Boolean),
        }),
      });
  }
  return out;
}

/** Clamp speed to conservative range [0.7, 1.2]; invalid values fall back to 1. */
export function clampElevenLabsSpeed(speed: number | undefined): number {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(ELEVENLABS_SPEED_MAX, Math.max(ELEVENLABS_SPEED_MIN, s));
}

/** Request body: omit voice_settings when speed ≈ 1 (use the voice's default settings). */
export function buildElevenLabsBody(
  text: string,
  modelId: string,
  speed?: number,
): {
  text: string;
  model_id: string;
  voice_settings?: { speed: number };
} {
  const clamped = clampElevenLabsSpeed(speed);
  return {
    text,
    model_id: modelId,
    ...(Math.abs(clamped - 1) > 1e-3
      ? { voice_settings: { speed: clamped } }
      : {}),
  };
}
