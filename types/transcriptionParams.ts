/**
 * Task-level advanced parameters supported for pass-through by the faster-whisper sidecar.
 *
 * When unset (undefined), fields are omitted from the sidecar payload so faster-whisper uses its own defaults;
 * non-numeric, non-finite, out-of-conservative-range, or fractional values for integer parameters are also ignored
 * to prevent imported or legacy configs from bypassing UI validation. beam_size / best_of require a newer
 * runtime that includes the corresponding allowlist.
 */
export const FASTER_WHISPER_ADVANCED_PARAM_SPECS = [
  {
    settingKey: 'fasterWhisperBeamSize',
    runtimeKey: 'beam_size',
    min: 1,
    max: 20,
    step: 1,
    integer: true,
    engineDefault: 5,
  },
  {
    settingKey: 'fasterWhisperBestOf',
    runtimeKey: 'best_of',
    min: 1,
    max: 20,
    step: 1,
    integer: true,
    engineDefault: 5,
  },
  {
    settingKey: 'fasterWhisperTemperature',
    runtimeKey: 'temperature',
    min: 0,
    max: 1,
    step: 0.1,
    integer: false,
    engineDefault: [0, 0.2, 0.4, 0.6, 0.8, 1] as const,
  },
  {
    settingKey: 'fasterWhisperCompressionRatioThreshold',
    runtimeKey: 'compression_ratio_threshold',
    min: 0,
    max: 10,
    step: 0.1,
    integer: false,
    engineDefault: 2.4,
  },
  {
    settingKey: 'fasterWhisperLogProbThreshold',
    runtimeKey: 'log_prob_threshold',
    min: -5,
    max: 0,
    step: 0.1,
    integer: false,
    engineDefault: -1,
  },
  {
    settingKey: 'fasterWhisperNoSpeechThreshold',
    runtimeKey: 'no_speech_threshold',
    min: 0,
    max: 1,
    step: 0.1,
    integer: false,
    engineDefault: 0.6,
  },
] as const;

export type FasterWhisperAdvancedParamSpec =
  (typeof FASTER_WHISPER_ADVANCED_PARAM_SPECS)[number];

export type FasterWhisperAdvancedSettingKey =
  (typeof FASTER_WHISPER_ADVANCED_PARAM_SPECS)[number]['settingKey'];

export type FasterWhisperAdvancedRuntimeKey =
  (typeof FASTER_WHISPER_ADVANCED_PARAM_SPECS)[number]['runtimeKey'];

export type FasterWhisperAdvancedParams = Partial<
  Record<FasterWhisperAdvancedRuntimeKey, number>
>;

/** Advanced decoding fields only apply to faster-whisper; other engines neither display nor consume them. */
export function supportsFasterWhisperAdvancedParams(
  engine: unknown,
): engine is 'fasterWhisper' {
  return engine === 'fasterWhisper';
}

export function isValidFasterWhisperAdvancedParamValue(
  value: unknown,
  spec: Pick<FasterWhisperAdvancedParamSpec, 'min' | 'max' | 'integer'>,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= spec.min &&
    value <= spec.max &&
    (!spec.integer || Number.isInteger(value))
  );
}

/**
 * Map namespaced fields from the task form to sidecar parameters.
 * The returned object contains only explicit settings that passed type and range validation; an empty object preserves default engine behavior completely.
 */
export function buildFasterWhisperAdvancedParams(
  config: Record<string, unknown> | undefined,
): FasterWhisperAdvancedParams {
  const params: Record<string, number> = {};
  for (const spec of FASTER_WHISPER_ADVANCED_PARAM_SPECS) {
    const value = config?.[spec.settingKey];
    if (isValidFasterWhisperAdvancedParamValue(value, spec)) {
      params[spec.runtimeKey] = value;
    }
  }
  return params as FasterWhisperAdvancedParams;
}
