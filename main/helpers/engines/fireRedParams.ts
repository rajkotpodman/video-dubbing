import { getNumericSetting } from './transcribeShared';

/**
 * FireRedASR-AED specific parameter mapping: unified SmartSub settings -> sherpa-onnx addon params.
 *
 * Key differences from qwen:
 * - FireRedASR-AED uses beam search; sherpa's `fireRedAsr` config **does not expose numeric decoding hyperparameters**
 *   (no max_new_tokens / temperature, etc.), so there is no memset(0) zeroing pitfall like qwen.
 * - **Does not accept language**: FireRedASR handles Chinese/English internally, and the sherpa config has no language field.
 *
 * Segment length safety guard (design D8): FireRedASR-AED only supports <=60s inputs (>60s easily hallucinates,
 * >200s triggers positional encoding errors). Therefore fireRed **does not follow the SmartSub "0 = unlimited" convention**:
 * defaults to 30s, and the effective value is hard-clamped to (0, 60] -- 0/unset/out-of-range all converge into the safe range.
 */

/** FireRedASR-AED default max speech segment duration (seconds): leaves ample safety margin under the 60s hard limit. */
export const FIRERED_DEFAULT_MAX_SPEECH_S = 30;
/** FireRedASR-AED hard upper limit for max speech segment duration (seconds): exceeding this causes hallucinations or positional encoding errors. */
export const FIRERED_HARD_MAX_SPEECH_S = 60;

export interface FireRedEngineSettings {
  /** sherpa-onnx provider; only cpu is implemented in this phase, cuda is reserved for future phases. */
  fireRedProvider?: 'cpu' | 'cuda';
  fireRedNumThreads?: number;
  useVAD?: boolean;
  vadThreshold?: number;
  vadMinSilenceDuration?: number;
  vadMinSpeechDuration?: number;
  vadMaxSpeechDuration?: number;
}

export interface FireRedAddonParams {
  provider: string;
  num_threads: number;
  vad_threshold: number;
  vad_min_silence_duration_ms: number;
  vad_min_speech_duration_ms: number;
  vad_max_speech_duration_s: number;
}

/**
 * Segment length safety guard: clamps any input into the safe range for FireRedASR-AED.
 * - Unset / non-numeric -> defaults to 30s;
 * - 0 (SmartSub "unlimited" semantics) or > 60 -> hard cap 60s (never allows unlimited);
 * - (0, 60] -> used as-is.
 */
export function clampFireRedMaxSpeech(raw: unknown): number {
  const v = getNumericSetting(raw, FIRERED_DEFAULT_MAX_SPEECH_S);
  if (v <= 0 || v > FIRERED_HARD_MAX_SPEECH_S) return FIRERED_HARD_MAX_SPEECH_S;
  return v;
}

/** Build optional params for fireRed (excluding audio_file / model files, injected by adapter). */
export function buildFireRedParams(
  settings: Record<string, unknown>,
): FireRedAddonParams {
  const s = settings as FireRedEngineSettings;
  return {
    // Only cpu is implemented in this phase (design D6); invalid/unset falls back to cpu.
    provider: s.fireRedProvider === 'cuda' ? 'cuda' : 'cpu',
    num_threads:
      Number(s.fireRedNumThreads) > 0 ? Number(s.fireRedNumThreads) : 2,
    // VAD tuning reuses unified SmartSub switches (consistent with funasr / qwen / faster-whisper).
    vad_threshold: getNumericSetting(s.vadThreshold, 0.5),
    vad_min_silence_duration_ms: getNumericSetting(
      s.vadMinSilenceDuration,
      100,
    ),
    vad_min_speech_duration_ms: getNumericSetting(s.vadMinSpeechDuration, 250),
    // Segment length safety guard: FireRedASR-AED disallows "unlimited", defaults to 30s and hard-clamps to <=60s.
    vad_max_speech_duration_s: clampFireRedMaxSpeech(s.vadMaxSpeechDuration),
  };
}
