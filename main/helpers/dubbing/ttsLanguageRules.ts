/**
 * Language-level frontend rule selection for local multilingual TTS (falls back to voice when language info is absent).
 *
 * sherpa-onnx ruleFsts is an OfflineTts model-level configuration and does not switch with sid, so
 * the Chinese phone/date/number FST in the Kokoro model bundle also rewrites numbers for English voices (e.g.,
 * `1` pronounced as "yi"). English dubbing skips these rules and delegates to Kokoro's espeak-ng
 * English frontend; Chinese dubbing keeps the original rules regardless of the selected sid.
 */

import { ttsBaseLanguage } from '../../../types/ttsLanguage';

interface VoiceLanguageProfile {
  id: string;
  lang: 'zh' | 'en';
}

interface VoiceAwareModelSpec {
  id: string;
  defaultVoiceId: string;
  voices: VoiceLanguageProfile[];
}

interface RuleFstModelRequest {
  ruleFsts?: string;
}

const KOKORO_MULTI_LANG_MODEL_ID = 'kokoro-multi-lang-v1_1';

function resolveVoice(
  spec: VoiceAwareModelSpec,
  voiceId: string | undefined,
): VoiceLanguageProfile | undefined {
  return (
    spec.voices.find((voice) => voice.id === voiceId) ??
    spec.voices.find((voice) => voice.id === spec.defaultVoiceId)
  );
}

export function resolveTtsModelRequestForVoice<T extends RuleFstModelRequest>(
  spec: VoiceAwareModelSpec,
  model: T,
  voiceId?: string,
  language?: string,
): T {
  const voice = resolveVoice(spec, voiceId);
  const effectiveLanguage = ttsBaseLanguage(language) ?? voice?.lang;
  if (
    spec.id !== KOKORO_MULTI_LANG_MODEL_ID ||
    effectiveLanguage !== 'en' ||
    !model.ruleFsts
  ) {
    return model;
  }

  const englishModel = { ...model };
  delete englishModel.ruleFsts;
  return englishModel;
}
