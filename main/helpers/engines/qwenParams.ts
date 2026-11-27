import { getNumericSetting } from './transcribeShared';

/**
 * Qwen3-ASR specific parameter mapping: unified SmartSub settings -> sherpa-onnx addon parameters.
 *
 * Decoding parameter defaults match upstream sherpa-onnx `OfflineQwen3ASRModelConfig`:
 *   max_total_len=512, max_new_tokens=128, temperature=1e-6, top_p=0.8, seed=42.
 * Note: the Node binding calls memset(0) on this config before overwriting present keys,
 * so every field must be explicitly provided.
 *
 * Current scope: 0.6B / 1.7B, CPU, segment-level timestamps. Language is handled internally
 * by the Qwen prompt; sherpa's qwen3Asr config does not expose a language field, so
 * sourceLanguage is neither accepted nor mapped here.
 *
 * Segment-length safety clamp (openspec fix-qwen-asr-long-segments, design D2/D3): audio, prompt,
 * and generated text share the same max_total_len. When a single VAD segment is too long, text is
 * silently truncated; if longer still, audio is truncated and only the first token remains
 * (often `language`). Therefore qwen **does not follow SmartSub's "0 = unlimited" convention**:
 * 0/unset/invalid -> default 15s, explicit values hard-clamped to <=20s. VAD max speech is only
 * a soft limit, which reduces the chance of exceeding the budget but cannot eliminate it.
 * Values come from sherpa-onnx v1.13.2 defaults (512/128) and local probes; re-verify when upgrading sherpa.
 */

/** Default max speech segment duration (seconds): used for unset / 0 (SmartSub "unlimited") / invalid values. */
export const QWEN_DEFAULT_MAX_SPEECH_S = 15;
/** Hard upper bound for max speech segment duration (seconds): explicit values above this are clamped to it. */
export const QWEN_HARD_MAX_SPEECH_S = 20;

export interface QwenEngineSettings {
  /** sherpa-onnx provider; P2 only implements cpu, cuda is reserved for future phases. */
  qwenProvider?: 'cpu' | 'cuda';
  qwenNumThreads?: number;
  qwenMaxTotalLen?: number;
  qwenMaxNewTokens?: number;
  qwenTemperature?: number;
  qwenTopP?: number;
  qwenSeed?: number;
  useVAD?: boolean;
  vadThreshold?: number;
  vadMinSilenceDuration?: number;
  vadMinSpeechDuration?: number;
  vadMaxSpeechDuration?: number;
}

export interface QwenAddonParams {
  provider: string;
  num_threads: number;
  max_total_len: number;
  max_new_tokens: number;
  temperature: number;
  top_p: number;
  seed: number;
  vad_threshold: number;
  vad_min_silence_duration_ms: number;
  vad_min_speech_duration_ms: number;
  vad_max_speech_duration_s: number;
}

/**
 * Segment-length safety clamp: constrains any input to what Qwen3-ASR can handle.
 * - Unset / non-numeric / non-finite / 0 (SmartSub "unlimited" semantics) / negative -> default 15s;
 * - > 20 -> hard cap 20s;
 * - (0, 20] -> kept as-is.
 * Unlike FireRed: 0 maps to the default rather than the cap, because "auto" should take the more conservative value.
 */
export function clampQwenMaxSpeech(raw: unknown): number {
  const v = getNumericSetting(raw, 0);
  if (v <= 0) return QWEN_DEFAULT_MAX_SPEECH_S;
  return Math.min(v, QWEN_HARD_MAX_SPEECH_S);
}

/** Assemble optional qwen parameters (excluding audio_file / model files, injected by adapter). */
export function buildQwenParams(
  settings: Record<string, unknown>,
): QwenAddonParams {
  const s = settings as QwenEngineSettings;
  return {
    // P2 only implements cpu (design D7); invalid/unset falls back to cpu.
    provider: s.qwenProvider === 'cuda' ? 'cuda' : 'cpu',
    num_threads: Number(s.qwenNumThreads) > 0 ? Number(s.qwenNumThreads) : 2,
    max_total_len: getNumericSetting(s.qwenMaxTotalLen, 512),
    max_new_tokens: getNumericSetting(s.qwenMaxNewTokens, 128),
    temperature: getNumericSetting(s.qwenTemperature, 1e-6),
    top_p: getNumericSetting(s.qwenTopP, 0.8),
    seed: getNumericSetting(s.qwenSeed, 42),
    // VAD tuning reuses unified SmartSub switches (consistent with funasr / faster-whisper).
    vad_threshold: getNumericSetting(s.vadThreshold, 0.5),
    vad_min_silence_duration_ms: getNumericSetting(
      s.vadMinSilenceDuration,
      100,
    ),
    vad_min_speech_duration_ms: getNumericSetting(s.vadMinSpeechDuration, 250),
    // Segment-length safety clamp: Qwen's token budget cannot fit long segments, so "unlimited" is disallowed; default 15s, hard-clamped <=20s.
    vad_max_speech_duration_s: clampQwenMaxSpeech(s.vadMaxSpeechDuration),
  };
}

/** Tokens consumed per second of audio (~13). From sherpa-onnx v1.13.2; re-verify on upgrade. */
export const QWEN_AUDIO_TOKENS_PER_SECOND = 13;
/** Tokens consumed by prompt scaffolding (~15). From sherpa-onnx v1.13.2; re-verify on upgrade. */
export const QWEN_PROMPT_TOKENS = 15;

/**
 * Estimate tokens needed to decode a VAD segment: prompt + audio + full generation reserve.
 * Above max_total_len, text is silently truncated when the generation loop hits the ceiling;
 * for even longer segments, audio itself is truncated and the loop exits on step 1, leaving only the first token
 * (see openspec fix-qwen-asr-long-segments design Context).
 */
export function estimateQwenTokens(
  durationS: number,
  maxNewTokens: number,
): number {
  return (
    QWEN_PROMPT_TOKENS +
    Math.ceil(durationS * QWEN_AUDIO_TOKENS_PER_SECOND) +
    maxNewTokens
  );
}

export interface QwenOverBudget {
  /** Number of segments exceeding the decoding budget. */
  count: number;
  /** Total valid VAD segments evaluated (segments with non-positive or non-finite duration are excluded). */
  total: number;
  /** Segment with the highest estimated token count (seconds). */
  longest: { start: number; end: number; tokens: number };
  /** Longest segment duration that fits under the current budget (seconds, floored to 1 decimal place). */
  fitSeconds: number;
}

/**
 * Find VAD segments in transcription results that exceed the decoding budget. Returns null if no VAD info or no over-budget segments exist.
 * Used only for warning logs; does not alter transcription results.
 */
export function findQwenOverBudgetSegments(
  params: Pick<QwenAddonParams, 'max_total_len' | 'max_new_tokens'>,
  vadSegments: ReadonlyArray<{ start: number; end: number }> | undefined,
): QwenOverBudget | null {
  if (!vadSegments?.length) return null;
  let count = 0;
  let total = 0;
  let longest: QwenOverBudget['longest'] | null = null;
  for (const segment of vadSegments) {
    const start = Number(segment.start);
    const end = Number(segment.end);
    const duration = end - start;
    if (!Number.isFinite(duration) || duration <= 0) continue;
    total += 1;
    const tokens = estimateQwenTokens(duration, params.max_new_tokens);
    if (tokens <= params.max_total_len) continue;
    count += 1;
    if (!longest || tokens > longest.tokens) longest = { start, end, tokens };
  }
  if (!longest) return null;
  const fitSeconds =
    Math.floor(
      Math.max(
        0,
        (params.max_total_len - QWEN_PROMPT_TOKENS - params.max_new_tokens) /
          QWEN_AUDIO_TOKENS_PER_SECOND,
      ) * 10,
    ) / 10;
  return { count, total, longest, fitSeconds };
}
