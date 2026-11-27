/**
 * Pure utilities for ElevenLabs Instant Voice Cloning (IVC) (no network / fs / electron),
 * covered by test:voice-clone unit tests. Base normalization reuses elevenlabsTtsUtils.
 */
import { normalizeElevenLabsTtsBaseURL } from './elevenlabsTtsUtils';

/** Create voice endpoint: `{base}/voices/add` (POST multipart). */
export function buildElevenAddVoiceURL(apiUrl?: string): string {
  return `${normalizeElevenLabsTtsBaseURL(apiUrl)}/voices/add`;
}

/** Delete voice endpoint: `{base}/voices/{voiceId}` (DELETE). */
export function buildElevenDeleteVoiceURL(
  apiUrl: string | undefined,
  voiceId: string,
): string {
  return `${normalizeElevenLabsTtsBaseURL(apiUrl)}/voices/${encodeURIComponent(
    voiceId.trim(),
  )}`;
}

/** /v1/voices/add response -> voice_id (returns null if missing). */
export function extractElevenVoiceId(payload: unknown): string | null {
  const id = (payload as { voice_id?: unknown })?.voice_id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/**
 * /v1/voices response -> account instant cloned voices [{id, name}] (`category==='cloned'`;
 * premade/professional/generated are all excluded — only the IVC category can be directly wired back to synthesis).
 */
export function mapElevenClonedVoices(
  raw: unknown,
): Array<{ id: string; name: string }> {
  const voices = (raw as { voices?: unknown })?.voices;
  if (!Array.isArray(voices)) return [];
  const out: Array<{ id: string; name: string }> = [];
  for (const v of voices) {
    const rec = v as {
      voice_id?: unknown;
      name?: unknown;
      category?: unknown;
    };
    if (String(rec?.category ?? '') !== 'cloned') continue;
    const id = String(rec?.voice_id ?? '').trim();
    if (id) out.push({ id, name: String(rec?.name ?? '').trim() || id });
  }
  return out;
}

/**
 * Targeted error hints: 401/403 credentials, plan without IVC (free tier), voice_limit_reached
 * slot limit, sample quality rejection (audio/sample validation); others fall back to raw message.
 */
export function elevenCloneErrorHint(
  httpStatus: number,
  message: string,
): string {
  const raw = ` (HTTP ${httpStatus}: ${(message || 'unknown').slice(0, 200)})`;
  if (httpStatus === 401 || httpStatus === 403) {
    return `ElevenLabs Clone: Invalid or unauthorized API Key${raw}. Check the key and ensure your plan includes Instant Voice Cloning (Starter or higher)`;
  }
  const text = (message || '').toLowerCase();
  if (
    text.includes('subscription') ||
    text.includes('upgrade your plan') ||
    text.includes('can_not_use_instant_voice_cloning')
  ) {
    return `ElevenLabs Clone: Current plan does not include Instant Voice Cloning${raw}. Free tier does not support IVC; Starter (~$5/month) or higher is required — no configuration change needed after upgrading`;
  }
  if (text.includes('voice_limit') || text.includes('voice limit')) {
    return `ElevenLabs Clone: Voice slot limit reached${raw}. Delete unused cloned voices in the ElevenLabs console or upgrade your plan`;
  }
  if (
    text.includes('sample') ||
    text.includes('audio') ||
    text.includes('quality') ||
    text.includes('too short') ||
    text.includes('too long')
  ) {
    return `ElevenLabs Clone: Reference audio failed server validation${raw}. Please replace it with clearer audio of 1–2 minutes in length`;
  }
  return `ElevenLabs Clone: Request failed${raw}`;
}
