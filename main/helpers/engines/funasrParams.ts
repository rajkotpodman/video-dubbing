import { getNumericSetting } from './transcribeShared';

/** funasr/SenseVoice specific parameter mapping: unified SmartSub settings -> sherpa-onnx addon params. */

/** SmartSub language -> SenseVoice language tag (auto|zh|yue|en|ja|ko). */
export function getFunasrLanguage(language?: string): string {
  if (!language || language === 'auto') return 'auto';
  const n = language.toLowerCase();
  if (n.startsWith('yue') || n === 'zh-hk' || n === 'zh-yue') return 'yue';
  if (n.startsWith('zh')) return 'zh';
  if (n.startsWith('en')) return 'en';
  if (n.startsWith('ja')) return 'ja';
  if (n.startsWith('ko')) return 'ko';
  return 'auto';
}

export interface FunasrEngineSettings {
  funasrUseItn?: boolean;
  /** sherpa-onnx provider; P1 implements cpu only, cuda/coreml reserved */
  funasrProvider?: 'cpu' | 'cuda' | 'coreml';
  funasrNumThreads?: number;
  useVAD?: boolean;
  vadThreshold?: number;
  vadMinSilenceDuration?: number;
  vadMinSpeechDuration?: number;
  vadMaxSpeechDuration?: number;
}

export interface FunasrAddonParams {
  language: string;
  use_itn: boolean;
  provider: string;
  num_threads: number;
  vad_threshold: number;
  vad_min_silence_duration_ms: number;
  vad_min_speech_duration_ms: number;
  vad_max_speech_duration_s: number;
}

/** Build optional params for funasr (excluding audio_file / model files, injected by adapter). */
export function buildFunasrParams(
  settings: Record<string, unknown>,
  sourceLanguage?: string,
): FunasrAddonParams {
  const s = settings as FunasrEngineSettings;
  return {
    language: getFunasrLanguage(sourceLanguage), // 'auto' -> normalized to '' (auto) on engine side
    use_itn: s.funasrUseItn !== false, // ITN enabled by default
    provider: s.funasrProvider || 'cpu',
    num_threads:
      Number(s.funasrNumThreads) > 0 ? Number(s.funasrNumThreads) : 2,
    // VAD tuning reuses unified SmartSub switches (consistent with faster-whisper; safe if omitted).
    vad_threshold: getNumericSetting(s.vadThreshold, 0.5),
    vad_min_silence_duration_ms: getNumericSetting(
      s.vadMinSilenceDuration,
      100,
    ),
    vad_min_speech_duration_ms: getNumericSetting(s.vadMinSpeechDuration, 250),
    // SmartSub convention: 0 = unlimited; mapped accordingly on the addon side.
    vad_max_speech_duration_s: getNumericSetting(s.vadMaxSpeechDuration, 0),
  };
}
