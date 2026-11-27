import os from 'os';
import path from 'path';
import fs from 'fs';
import {
  TTS_XIAOMI_MIMO,
  isTtsProviderConfigured,
  type TtsProvider,
} from '../../../types/ttsProvider';
import { synthesizeSegment, defaultVoiceOf } from './index';

export interface TtsTestResult {
  ok: boolean;
  /** Missing required configuration (key / base url / voices) for frontend prompt to fill config first. */
  needsConfig?: boolean;
  /** Failure reason (server error / outage guidance, etc.), displayed directly by the frontend. */
  detail?: string;
}

const TEST_TIMEOUT_MS = 20_000;

/**
 * Cloud TTS instance connectivity self-test: synthesizes a real short phrase (TTS has no zero-cost probe, aligned with design decision 2).
 * Billing impact is negligible ("Hello", 5 characters); success proves credentials, model, and voice work end-to-end.
 * Return structure aligns with ASR testConnection (ok / needsConfig / detail).
 */
export async function testTtsConnection(
  provider: TtsProvider,
): Promise<TtsTestResult> {
  if (!isTtsProviderConfigured(provider)) {
    return { ok: false, needsConfig: true };
  }
  const voice = defaultVoiceOf(provider);
  if (!voice) return { ok: false, needsConfig: true };

  const outWavPath = path.join(
    os.tmpdir(),
    `video-dubbing-tts-test-${Date.now()}.wav`,
  );
  try {
    const result = await synthesizeSegment(provider, {
      text: provider.type === TTS_XIAOMI_MIMO ? '\u4f60\u597d' : 'Hello',
      voice,
      outWavPath,
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    return result.durationMs > 0
      ? { ok: true }
      : { ok: false, detail: 'empty audio' };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      if (fs.existsSync(outWavPath)) fs.unlinkSync(outWavPath);
    } catch {
      /* ignore */
    }
  }
}
