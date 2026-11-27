import {
  TTS_AZURE_SPEECH,
  TTS_EDGE,
  TTS_ELEVENLABS,
  TTS_OPENAI_COMPATIBLE,
  TTS_VOLCENGINE,
  TTS_XIAOMI_MIMO,
  getTtsCapabilities,
  parseTtsVoices,
  type TtsProvider,
  type TtsSegmentRequest,
} from '../../../types/ttsProvider';
import { synthesizeWithOpenAiCompatible } from './openaiCompatible';
import { synthesizeWithEdge } from './edge';
import { synthesizeWithAzure } from './azure';
import { synthesizeWithElevenLabs } from './elevenlabs';
import { synthesizeWithVolcengine } from './volcengine';
import { synthesizeWithXiaomiMimo } from './xiaomiMimo';
import type { TtsSynthesizer, TtsSynthesizeResult } from './types';

/**
 * Cloud TTS service dispatch table: routes by provider.type to the specific implementation (aligned with ASR_TRANSCRIBER_MAP).
 * Adding a new provider = adding one mapping entry + one synthesize implementation.
 */
export const TTS_SYNTHESIZER_MAP: Record<string, TtsSynthesizer> = {
  [TTS_OPENAI_COMPATIBLE]: synthesizeWithOpenAiCompatible,
  [TTS_EDGE]: synthesizeWithEdge,
  [TTS_AZURE_SPEECH]: synthesizeWithAzure,
  [TTS_ELEVENLABS]: synthesizeWithElevenLabs,
  [TTS_VOLCENGINE]: synthesizeWithVolcengine,
  [TTS_XIAOMI_MIMO]: synthesizeWithXiaomiMimo,
};

export function getTtsSynthesizer(
  type: string | undefined,
): TtsSynthesizer | undefined {
  if (!type) return undefined;
  return TTS_SYNTHESIZER_MAP[type];
}

/**
 * Unified entry point: pre-dispatch guard (per-request character limit, v1 does not auto-split) + dispatch.
 * Concurrency gating is held by the caller (dubbingProcessor via cloudProviderGate); no duplicate rate limiting here.
 */
export async function synthesizeSegment(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const synthesizer = getTtsSynthesizer(provider.type);
  if (!synthesizer) {
    throw new Error(`Cloud TTS: unknown provider type '${provider.type}'`);
  }
  const caps = getTtsCapabilities(provider.type);
  if (
    caps.maxCharsPerRequest &&
    request.text.length > caps.maxCharsPerRequest
  ) {
    throw new Error(
      `Single line of text exceeds this provider's per-request limit (${request.text.length} > ${caps.maxCharsPerRequest} chars); please split this subtitle line`,
    );
  }
  return synthesizer(provider, request);
}

/** Default preview/synthesis voice for an instance: first entry in the candidate pool. */
export function defaultVoiceOf(provider: TtsProvider): string {
  return parseTtsVoices(provider)[0] ?? '';
}

export type { TtsSynthesizeResult } from './types';
