import fs from 'fs';
import path from 'path';
import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';
import type { TtsSynthesizeResult } from './types';
import { streamPreviewAudio } from './previewStream';
import {
  transcodeToPcm16Wav,
  readWavInfo,
} from '../../helpers/dubbing/audioPipeline';

/** Normalize Base URL: require http(s); strip mistakenly appended /audio/speech suffix; remove trailing slashes. */
export function normalizeTtsBaseURL(apiUrl?: string): string {
  const trimmed = apiUrl?.trim();
  if (!trimmed) throw new Error('Cloud TTS: API base URL is required');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      'Cloud TTS: API base URL must start with http:// or https://',
    );
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(
      'Cloud TTS: API base URL must start with http:// or https://',
    );
  }
  let normalizedPath = parsed.pathname.replace(/\/+$/, '');
  normalizedPath = normalizedPath.replace(/\/audio\/speech$/i, '');
  parsed.pathname = normalizedPath || '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

/** Valid OpenAI speed range is 0.25-4.0; invalid values fall back to 1. */
export function clampOpenAiSpeed(speed: number | undefined): number {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(4, Math.max(0.25, s));
}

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
    const j = JSON.parse(text) as {
      error?: { message?: unknown };
      message?: unknown;
    };
    if (j?.error?.message) return String(j.error.message);
    if (j?.message) return String(j.message);
  } catch {
    /* Not JSON */
  }
  return text.slice(0, 200);
}

const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');

/**
 * OpenAI-compatible /audio/speech synthesis: requests wav directly; if the endpoint
 * ignores response_format and returns mp3 or another format, sniffs the header bytes
 * and converts uniformly to 16-bit PCM mono wav via ffmpeg.
 */
export async function synthesizeWithOpenAiCompatible(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const base = normalizeTtsBaseURL(provider.apiUrl);
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('Cloud TTS: API key is required');
  const model = String(provider.model ?? 'tts-1').trim() || 'tts-1';
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (request.signal) signals.push(request.signal);

  const res = await fetch(`${base}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      input: request.text,
      voice: request.voice,
      speed: clampOpenAiSpeed(request.speed),
      response_format: 'wav',
    }),
    signal: AbortSignal.any(signals),
  });
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new Error(
      `Cloud TTS: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`,
    );
  }
  if (request.preview) return streamPreviewAudio(res.body, request);
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length === 0) throw new Error('Cloud TTS: empty audio response');

  if (audio.subarray(0, 4).equals(RIFF_MAGIC)) {
    // Already wav: still normalize to 16-bit PCM mono (some endpoints return float/multi-channel wav).
    const info = tryReadWav(audio, request.outWavPath);
    if (info) {
      return { wavPath: request.outWavPath, durationMs: info };
    }
  }
  // Non-wav (mp3/opus, etc.) or non-standard wav: write temp file -> transcode via ffmpeg.
  const tmp = `${request.outWavPath}.src-${Date.now()}`;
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

/** If the response is standard 16-bit PCM mono wav, write directly to disk and return duration; otherwise return null to transcode. */
function tryReadWav(audio: Buffer, outPath: string): number | null {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, audio);
  try {
    const info = readWavInfo(outPath);
    if (info.bitsPerSample === 16 && info.channels === 1) {
      return info.durationMs;
    }
  } catch {
    /* Non-standard wav -> transcode */
  }
  return null;
}
