import {
  ASR_DEEPGRAM,
  ASR_ELEVENLABS,
  ASR_GLADIA,
  ASR_OPENAI_COMPATIBLE,
} from '../../../types/asrProvider';
import { transcribeWithOpenAiCompatible } from './openaiCompatible';
import { transcribeWithElevenLabs } from './elevenlabs';
import { transcribeWithDeepgram } from './deepgram';
import { transcribeWithGladia } from './gladia';
import type { AsrTranscriber } from './types';

/**
 * Cloud ASR service dispatch table: routes to a specific implementation by provider.type (aligned with translation's TRANSLATOR_MAP).
 * Adding a new provider = adding one mapping entry + one transcribe implementation; no changes needed in the cloud engine adapter.
 */
export const ASR_TRANSCRIBER_MAP: Record<string, AsrTranscriber> = {
  [ASR_OPENAI_COMPATIBLE]: transcribeWithOpenAiCompatible,
  [ASR_ELEVENLABS]: transcribeWithElevenLabs,
  [ASR_DEEPGRAM]: transcribeWithDeepgram,
  [ASR_GLADIA]: transcribeWithGladia,
};

export function getAsrTranscriber(
  type: string | undefined,
): AsrTranscriber | undefined {
  if (!type) return undefined;
  return ASR_TRANSCRIBER_MAP[type];
}

export type { AsrTranscribeInput, AsrTranscribeResult } from './types';
