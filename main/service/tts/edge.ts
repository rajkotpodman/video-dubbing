import fs from 'fs';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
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

/**
 * Edge TTS (Microsoft Edge Read Aloud reverse-engineered API, via msedge-tts).
 *
 * Selection record (2026-07, task 5.3): msedge-tts v2.0.6 (released 2026-06, 32K weekly downloads, 41KB)
 * vs edge-tts-universal v1.4.0 (released 2026-02). Both fixed the 2025-12 outage
 * (tightened UA/WebSocket headers); msedge-tts is updated more frequently, smaller, and passed real synthesis tests -> selected.
 * This channel is positioned as "free trial tier, no availability guarantee": the endpoint may break again at any time, and error messages guide users to switch.
 */

/** speed (1 = normal speed) -> Edge rate percentage string (+20% / -10%). */
export function speedToEdgeRate(speed: number | undefined): string {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return '+0%';
  const pct = Math.round((Math.min(3, Math.max(0.5, s)) - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

/** Guidance message for outage errors (appended after the original error, displayed directly in the UI). */
const EDGE_OUTAGE_HINT =
  'Edge TTS free channel is unavailable (the reverse-engineered API may have changed or been restricted). Availability is not guaranteed for this channel; consider switching to a local model or an OpenAI-compatible provider.';

function toPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Single-segment synthesis: collect mp3 stream -> transcode uniformly via ffmpeg to 16-bit PCM mono wav. */
export async function synthesizeWithEdge(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;
  const mp3 = await synthesizeEdgeMp3(
    request.text,
    request.voice,
    speedToEdgeRate(request.speed),
    timeoutMs,
    request.signal,
    request.preview ? request : undefined,
  );
  if (!Buffer.isBuffer(mp3)) return mp3;

  const tmp = `${request.outWavPath}.edge-${Date.now()}.mp3`;
  fs.writeFileSync(tmp, mp3);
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

function synthesizeEdgeMp3(
  text: string,
  voice: string,
  rate: string,
  timeoutMs: number,
  signal?: AbortSignal,
  previewRequest?: TtsSegmentRequest,
): Promise<Buffer | TtsSynthesizeResult> {
  return new Promise<Buffer | TtsSynthesizeResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TaskCancelledError());
      return;
    }
    const tts = new MsEdgeTTS();
    const previewAbort = new AbortController();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      previewAbort.abort();
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        tts.close();
      } catch {
        /* ignore */
      }
      fn();
    };
    const onAbort = () => finish(() => reject(new TaskCancelledError()));
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new Error(
              `Edge TTS request timed out (${timeoutMs / 1000}s). ${EDGE_OUTAGE_HINT}`,
            ),
          ),
        ),
      timeoutMs,
    );
    signal?.addEventListener('abort', onAbort, { once: true });

    (async () => {
      await tts.setMetadata(
        voice,
        OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      );
      if (settled) return;
      const { audioStream } = await tts.toStream(text, { rate });
      if (settled) {
        audioStream.destroy();
        return;
      }
      if (previewRequest) {
        try {
          const result = await streamPreviewAudio(audioStream, {
            ...previewRequest,
            signal: AbortSignal.any([
              previewAbort.signal,
              ...(signal ? [signal] : []),
            ]),
          });
          finish(() => resolve(result));
        } catch (error) {
          finish(() => reject(error));
        }
        return;
      }
      const chunks: Buffer[] = [];
      audioStream.on('data', (c: Buffer) => chunks.push(c));
      audioStream.on('end', () =>
        finish(() => {
          const buf = Buffer.concat(chunks);
          if (buf.length === 0) {
            reject(new Error(`Edge TTS returned empty audio. ${EDGE_OUTAGE_HINT}`));
          } else {
            resolve(buf);
          }
        }),
      );
      audioStream.on('error', (e: Error) =>
        finish(() =>
          reject(
            new Error(`Edge TTS stream error: ${e.message}. ${EDGE_OUTAGE_HINT}`),
          ),
        ),
      );
    })().catch((e) =>
      finish(() =>
        reject(
          new Error(
            `Edge TTS connection failed: ${e instanceof Error ? e.message : String(e)}. ${EDGE_OUTAGE_HINT}`,
          ),
        ),
      ),
    );
  });
}
