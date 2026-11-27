/**
 * Shared pure utilities for engine transcription implementations: numeric fallback, language normalization,
 * SRT timestamp formatting, VAD settings normalization, and whisper.cpp flash attention backend detection.
 * Depends on no engine implementation; reused by builtin / faster-whisper / localCli adapters.
 */
import type { WhisperBackend } from '../../../types/addon';

export function getNumericSetting(
  value: unknown,
  defaultValue: number,
): number {
  return typeof value === 'number' && isFinite(value) ? value : defaultValue;
}

export function getWhisperLanguage(language?: string): string {
  if (!language || language === 'auto') {
    return 'auto';
  }

  const normalized = language.toLowerCase();
  // Map all Chinese variants (Simplified/Traditional/TW/HK, etc.) to `zh`:
  // Whisper has the strongest training coverage on `zh` for Mandarin accuracy;
  // Cantonese should be passed explicitly by selecting `yue` from the dropdown.
  if (normalized.startsWith('zh')) {
    return 'zh';
  }

  return normalized;
}

/**
 * Whether to enable flash attention (`flash_attn` context parameter) for built-in whisper.cpp.
 *
 * Upstream enables it by default since v1.8.0. In upstream same-machine A/B benchmarks, both Metal and CUDA
 * show clear encoder/decoder speedups (CUDA benchmarks currently cover Blackwell GPUs only), so enable it for those backends.
 * CoreML runs the encoder on ANE, so FA only applies to the Metal-backed decoder.
 *
 * Keep existing behavior (disabled) for other backends due to missing benchmark data or known risks:
 * - cpu: no benchmark data;
 * - vulkan: released addon's ggml predates the Vulkan FA shared-memory out-of-bounds write fix
 *   (llama.cpp #29988, manifesting as NVIDIA DeviceLost crashes, released with whisper.cpp v1.9.5);
 * - custom: user-supplied addon with unknown build version.
 * Before enabling other backends, run A/B tests (latency + transcript output) with that backend's addon.
 *
 * This app only uses standard token_timestamps; FA only conflicts with DTW token timestamps, so it is unaffected.
 */
export function shouldUseFlashAttn(backend: WhisperBackend): boolean {
  return backend === 'metal' || backend === 'coreml' || backend === 'cuda';
}

export function secondsToSrtTime(seconds: number): string {
  const totalMs = Math.round(Math.max(0, seconds || 0) * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  const pad = (value: number, len = 2) => String(value).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

export interface VadSettings {
  useVAD: boolean;
  vadThreshold: number;
  vadMinSpeechDuration: number;
  vadMinSilenceDuration: number;
  vadMaxSpeechDuration: number;
  vadSpeechPad: number;
  vadSamplesOverlap: number;
}

/** Master switch for anti-hallucination / anti-repetition (global setting settings.reduceRepetition). */
export function isReduceRepetitionEnabled(
  settings: Record<string, unknown> | undefined,
): boolean {
  return settings?.reduceRepetition === true;
}

/**
 * Anti-hallucination / anti-repetition parameter bundle for faster-whisper: returns overrides only when enabled,
 * and an empty object when disabled (missing keys fall back to faster-whisper defaults in sidecar, preserving behavior).
 * - condition_on_previous_text=false: disconnects prior context feeding, most effective at breaking repetition/hallucination cascades
 * - no_repeat_ngram_size=3 / repetition_penalty=1.1: forbids repeated n-grams and penalizes repeated tokens
 * - hallucination_silence_threshold=2.0: skips long silences (relies on word_timestamps, already enabled)
 */
export function getFasterWhisperAntiRepetitionParams(
  settings: Record<string, unknown> | undefined,
): Record<string, number | boolean> {
  if (!isReduceRepetitionEnabled(settings)) return {};
  return {
    condition_on_previous_text: false,
    no_repeat_ngram_size: 3,
    repetition_penalty: 1.1,
    hallucination_silence_threshold: 2.0,
  };
}

/** Normalize VAD parameters from store settings (each engine maps these to its own field names). */
export function getVadSettings(settings: Record<string, unknown>): VadSettings {
  return {
    useVAD: settings?.useVAD !== false,
    vadThreshold: getNumericSetting(settings?.vadThreshold, 0.5),
    vadMinSpeechDuration: getNumericSetting(
      settings?.vadMinSpeechDuration,
      250,
    ),
    vadMinSilenceDuration: getNumericSetting(
      settings?.vadMinSilenceDuration,
      100,
    ),
    vadMaxSpeechDuration: getNumericSetting(settings?.vadMaxSpeechDuration, 0),
    vadSpeechPad: getNumericSetting(settings?.vadSpeechPad, 200),
    vadSamplesOverlap: getNumericSetting(settings?.vadSamplesOverlap, 0.1),
  };
}
