import fs from 'fs';
import path from 'path';
import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';
import type { TtsSynthesizeResult } from './types';
import { streamPreviewAudio } from './previewStream';
import { TaskCancelledError } from '../../helpers/taskContext';
import {
  transcodeToPcm16Wav,
  readWavInfo,
} from '../../helpers/dubbing/audioPipeline';
import {
  buildAzureEndpoint,
  buildAzureSsml,
  buildAzureVoicesListURL,
  mapAzureVoices,
} from './azureUtils';

/**
 * Azure Speech TTS (REST `cognitiveservices/v1`, direct subscription key).
 *
 * - `X-Microsoft-OutputFormat: riff-24khz-16bit-mono-pcm` outputs standard WAV directly;
 *   only falls back to ffmpeg transcoding if validation on disk fails (same double-guard as openaiCompatible);
 * - `speedControl='ssml'`: `speed` is converted to `prosody rate` via `buildAzureSsml`;
 * - Billing includes SSML markup characters (noted in UI tips).
 */

const AZURE_OUTPUT_FORMAT = 'riff-24khz-16bit-mono-pcm';

function toPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Map HTTP status code to an actionable error message (401/403 points to key and region mismatch). */
export function azureErrorHint(status: number, detail: string): string {
  if (status === 401 || status === 403) {
    return `Azure TTS: HTTP ${status}${detail ? ` - ${detail}` : ''}. Please check that the Subscription Key matches the Region (the key must belong to the Speech resource in the specified region)`;
  }
  if (status === 404) {
    return `Azure TTS: HTTP 404${detail ? ` - ${detail}` : ''}. Synthesis endpoint not found: please verify Region matches the resource region and leave Endpoint blank (auto-constructed as https://{region}.tts.speech.microsoft.com); the portal "Endpoint" domain (*.api.cognitive.*) is not the TTS endpoint`;
  }
  if (status === 429) {
    return `Azure TTS: HTTP 429 Too Many Requests (F0 free tier has low concurrency/rate quotas); lower concurrency or try again later${detail ? ` - ${detail}` : ''}`;
  }
  return `Azure TTS: HTTP ${status}${detail ? ` - ${detail}` : ''}`;
}

export async function synthesizeWithAzure(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('Azure TTS: Subscription Key is required');
  const url = buildAzureEndpoint(
    provider.region as string | undefined,
    provider.endpoint as string | undefined,
  );
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (request.signal) signals.push(request.signal);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': AZURE_OUTPUT_FORMAT,
        'User-Agent': 'Video Dubbing',
      },
      body: buildAzureSsml(request.text, request.voice, request.speed),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (request.signal?.aborted) throw new TaskCancelledError();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      `Azure TTS: request failed (${msg}). Please check your network, region, and endpoint configuration`,
    );
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      /* ignore */
    }
    throw new Error(azureErrorHint(res.status, detail));
  }
  if (request.preview) return streamPreviewAudio(res.body, request);
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length === 0) throw new Error('Azure TTS: empty audio response');

  // Direct output is already standard WAV: if validation on disk passes, return without transcoding.
  fs.mkdirSync(path.dirname(request.outWavPath), { recursive: true });
  fs.writeFileSync(request.outWavPath, audio);
  try {
    const info = readWavInfo(request.outWavPath);
    if (info.bitsPerSample === 16 && info.channels === 1) {
      return { wavPath: request.outWavPath, durationMs: info.durationMs };
    }
  } catch {
    /* non-standard WAV -> transcode */
  }
  const tmp = `${request.outWavPath}.azure-${Date.now()}`;
  fs.writeFileSync(tmp, audio);
  try {
    await transcodeToPcm16Wav(tmp, request.outWavPath, {
      signal: request.signal,
    });
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
  return {
    wavPath: request.outWavPath,
    durationMs: readWavInfo(request.outWavPath).durationMs,
  };
}

/**
 * Fetch regional voice list (`GET voices/list`, same credentials as synthesis): returns id -> name
 * (`ShortName` -> localized name + locale) to populate the voice name mapping on the TTS Provider page.
 */
export async function listAzureVoices(
  provider: TtsProvider,
): Promise<import('../../../types/ttsVoice').TtsVoiceEntry[]> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('Azure TTS: Subscription Key is required');
  const url = buildAzureVoicesListURL(
    provider.region as string | undefined,
    provider.endpoint as string | undefined,
  );
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey,
        'User-Agent': 'Video Dubbing',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      `Azure TTS: request failed (${msg}). Please check your network, region, and endpoint configuration`,
    );
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      /* ignore */
    }
    throw new Error(azureErrorHint(res.status, detail));
  }
  const voices = mapAzureVoices(await res.json());
  if (voices.length === 0) {
    throw new Error('Azure TTS: voice list is empty');
  }
  return voices;
}
