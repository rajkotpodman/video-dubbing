import fs from 'fs';
import path from 'path';
import type { TtsProvider } from '../../../types/ttsProvider';
import { logMessage } from '../../helpers/storeManager';
import {
  buildElevenAddVoiceURL,
  buildElevenDeleteVoiceURL,
  elevenCloneErrorHint,
  extractElevenVoiceId,
  mapElevenClonedVoices,
} from './elevenlabsVoiceCloneUtils';
import {
  buildElevenLabsVoicesURL,
  normalizeElevenLabsTtsBaseURL,
} from './elevenlabsTtsUtils';

/**
 * ElevenLabs Instant Voice Cloning (IVC): upload reference audio -> returns voice_id immediately (no training polling).
 * Reuses the provider's xi-api-key credential.
 */

function apiKeyOf(provider: TtsProvider): string {
  const key = String(provider.apiKey ?? '').trim();
  if (!key)
    throw new Error('ElevenLabs Clone: Please configure the API Key on the "Dubbing Services" page first');
  return key;
}

async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const json = JSON.parse(text);
    return (
      json?.detail?.message ??
      json?.detail?.status ??
      (typeof json?.detail === 'string' ? json.detail : undefined) ??
      text
    );
  } catch {
    return text;
  }
}

/** Create an instant cloned voice and return voice_id. */
export async function addElevenVoice(
  provider: TtsProvider,
  req: {
    name: string;
    refWavPath: string;
    /** Server-side background noise removal (remove_background_noise). */
    removeNoise?: boolean;
    signal?: AbortSignal;
  },
): Promise<string> {
  const apiKey = apiKeyOf(provider);
  const form = new FormData();
  form.append('name', req.name);
  if (req.removeNoise) form.append('remove_background_noise', 'true');
  form.append(
    'files',
    new Blob([fs.readFileSync(req.refWavPath)], { type: 'audio/wav' }),
    path.basename(req.refWavPath),
  );

  const signals = [AbortSignal.timeout(120_000)];
  if (req.signal) signals.push(req.signal);
  const res = await fetch(buildElevenAddVoiceURL(provider.apiUrl as string), {
    method: 'POST',
    headers: { 'xi-api-key': apiKey },
    body: form,
    signal: AbortSignal.any(signals),
  });
  if (!res.ok) {
    throw new Error(
      elevenCloneErrorHint(res.status, await readErrorMessage(res)),
    );
  }
  const voiceId = extractElevenVoiceId(await res.json().catch(() => null));
  if (!voiceId) {
    throw new Error('ElevenLabs Clone: response is missing voice_id');
  }
  return voiceId;
}

/** Instant cloned voices in the account (category==='cloned'; used for "Fetch from platform"). */
export async function listElevenClonedVoices(
  provider: TtsProvider,
): Promise<Array<{ id: string; name: string }>> {
  const res = await fetch(
    buildElevenLabsVoicesURL(
      normalizeElevenLabsTtsBaseURL(provider.apiUrl as string),
    ),
    {
      method: 'GET',
      headers: { 'xi-api-key': apiKeyOf(provider) },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) {
    const detail = await readErrorMessage(res);
    if (res.status === 401 && /missing the permission/i.test(detail)) {
      throw new Error(
        `ElevenLabs Clone: This key is missing the Voices read permission (HTTP 401). Go to dashboard ▸ API Keys, check Voices read, and retry`,
      );
    }
    throw new Error(elevenCloneErrorHint(res.status, detail));
  }
  return mapElevenClonedVoices(await res.json().catch(() => null));
}

/** Delete cloud voice (best-effort sync when explicitly checked; failures are only logged). */
export async function deleteElevenVoice(
  provider: TtsProvider,
  voiceId: string,
): Promise<void> {
  try {
    const res = await fetch(
      buildElevenDeleteVoiceURL(provider.apiUrl as string, voiceId),
      {
        method: 'DELETE',
        headers: { 'xi-api-key': apiKeyOf(provider) },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!res.ok) {
      logMessage(
        `elevenlabs delete voice ${voiceId} failed: HTTP ${res.status} ${await readErrorMessage(res)}`,
        'warning',
      );
    }
  } catch (e) {
    logMessage(`elevenlabs delete voice ${voiceId} failed: ${e}`, 'warning');
  }
}
