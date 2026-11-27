/**
 * Subtitle outcome intent presets. Shown in the UI as "Recognition Strategy"
 * under "More Settings > Expert"; general users get an appropriate preset
 * indirectly via "Scenario" (formerly "Subtitle Quality", and the 4th tier
 * was formerly "Custom", now "Manual").
 *
 * Consolidates three overlapping and mutually overriding mechanism knobs
 * (maxContext / useVAD / reduceRepetition) into a single radio choice
 * ("Video Type / Desired Result": Most Accurate Text / Balanced / Cleanest & Most Stable / Manual),
 * and maps them differentially per engine to underlying recognition parameters
 * (derived per-task at runtime, never written back to global settings).
 * See openspec/changes/subtitle-outcome-presets for design.
 *
 * Shared pure mapping for engine execution and materializing expert controls.
 * No Electron or renderer dependencies.
 */
function getNumericSetting(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export const TASK_VAD_SPECS = [
  { key: 'vadThreshold', min: 0, max: 1, step: 0.01, fallback: 0.5 },
  { key: 'vadMinSpeechDuration', min: 0, max: 2000, step: 10, fallback: 250 },
  { key: 'vadMinSilenceDuration', min: 0, max: 2000, step: 10, fallback: 100 },
  { key: 'vadMaxSpeechDuration', min: 0, max: 60, step: 1, fallback: 0 },
  { key: 'vadSpeechPad', min: 0, max: 1000, step: 10, fallback: 200 },
  { key: 'vadSamplesOverlap', min: 0, max: 1, step: 0.01, fallback: 0.1 },
] as const;
export const TASK_VAD_FIELDS = TASK_VAD_SPECS.map((spec) => spec.key);

/**
 * Whether the engine reads "Recognition Strategy" (the outcome tier) and the task-level VAD knobs at all.
 * The cloud and local-command engines hand the audio to someone else and never call
 * `resolveEffectiveSettings`, so the UI shows a one-line note for them instead of a choice
 * that would do nothing.
 */
export function supportsOutcomeStrategy(engine: string | undefined): boolean {
  return engine !== 'cloud' && engine !== 'localCli';
}

export function supportsTaskVadField(
  engine: string | undefined,
  key: string,
): boolean {
  if (!supportsOutcomeStrategy(engine)) return false;
  if (key === 'vadSamplesOverlap') return isBuiltinEngineId(engine);
  if (key === 'vadSpeechPad')
    return isBuiltinEngineId(engine) || engine === 'fasterWhisper';
  return true;
}

export type SubtitleOutcome = 'accurate' | 'balanced' | 'clean' | 'custom';

export const SUBTITLE_OUTCOMES: SubtitleOutcome[] = [
  'accurate',
  'balanced',
  'clean',
  'custom',
];

export const DEFAULT_SUBTITLE_OUTCOME: SubtitleOutcome = 'balanced';

/** Three VAD sensitivity presets (aligned with VAD_PRESETS in settings.tsx: Quiet/Standard/Noisy). */
interface VadTuning {
  vadThreshold: number;
  vadMinSpeechDuration: number;
  vadMinSilenceDuration: number;
  vadMaxSpeechDuration: number;
}
const VAD_QUIET: VadTuning = {
  vadThreshold: 0.35,
  vadMinSpeechDuration: 100,
  vadMinSilenceDuration: 100,
  vadMaxSpeechDuration: 0,
};
const VAD_STANDARD: VadTuning = {
  vadThreshold: 0.5,
  vadMinSpeechDuration: 250,
  vadMinSilenceDuration: 100,
  vadMaxSpeechDuration: 0,
};
const VAD_NOISY: VadTuning = {
  vadThreshold: 0.65,
  vadMinSpeechDuration: 400,
  vadMinSilenceDuration: 150,
  vadMaxSpeechDuration: 0,
};

/** sherpa-onnx family engines: VAD is structurally always on with no context/anti-repetition concept; presets only map VAD sensitivity. */
const SHERPA_ENGINES = new Set(['funasr', 'qwen', 'fireRedAsr', 'parakeet']);

export function isSherpaEngineId(engine?: string): boolean {
  return !!engine && SHERPA_ENGINES.has(engine);
}

export function isBuiltinEngineId(engine?: string): boolean {
  return (engine ?? 'builtin') === 'builtin';
}

/** Whether maxContext / reduceRepetition apply to this engine (not applicable to sherpa family; UI hides them accordingly). */
export function outcomeSupportsContextKnobs(engine?: string): boolean {
  return !isSherpaEngineId(engine);
}

function readOutcome(value: unknown): SubtitleOutcome | undefined {
  return value === 'accurate' ||
    value === 'balanced' ||
    value === 'clean' ||
    value === 'custom'
    ? value
    : undefined;
}

/**
 * Infer preset from existing low-level settings (**only for UI display default**, design D7):
 * Only maps cross-engine-consistent `balanced` / `clean` to built-in presets; all others map to `custom`.
 * `accurate` is not auto-inferred because its `useVAD` is `false` only for `builtin` (and `true` for
 * `faster-whisper`), which is inconsistent across engines and would mislead the display.
 *
 * Note: `maxContext` is historically **task-level** (`formData`), so UI callers should overlay
 * task-level `maxContext` on top of global settings before passing in (see `inferDisplayOutcome`),
 * otherwise task-customized context settings would be missed.
 */
export function inferSubtitleOutcome(
  settings: Record<string, unknown> | undefined,
): SubtitleOutcome {
  const useVAD = settings?.useVAD !== false;
  const maxContext = getNumericSetting(settings?.maxContext, -1);
  const reduceRepetition = settings?.reduceRepetition === true;
  if (useVAD && maxContext === -1 && !reduceRepetition) return 'balanced';
  if (useVAD && maxContext === 0 && reduceRepetition) return 'clean';
  return 'custom';
}

/**
 * Get the **runtime-effective** preset (for engine resolvers): recognizes explicit selection only.
 * The preset is a **task-level** setting (`formData.subtitleOutcome`, saved in `userConfig`, remembered
 * as "last used"); there is no longer a global default UI (design D12), and `settings.subtitleOutcome`
 * serves only as a legacy/defensive fallback (usually empty).
 *
 * Key migration guarantee (design D7): when no preset is explicitly selected, always fall back to
 * `custom`--i.e., "apply existing low-level knobs without applying any preset." This ensures existing
 * users (whether using `builtin`'s task-level `maxContext` or `sherpa`'s custom global VAD fine-tuning)
 * see **exact same** behavior after upgrading; fresh installs also behave equivalently since default
 * knobs equal `balanced`. No reverse inference is done here to avoid misclassifying global whisper
 * knobs and overriding task-level or engine-specific parameters.
 */
export function getSubtitleOutcome(
  formData: Record<string, unknown> | undefined,
  settings: Record<string, unknown> | undefined,
): SubtitleOutcome {
  return (
    readOutcome(formData?.subtitleOutcome) ??
    readOutcome(settings?.subtitleOutcome) ??
    'custom'
  );
}

/**
 * **Display default** for the UI selector: explicit choice takes precedence; otherwise infer a friendly
 * initial preset by overlaying "task-level `maxContext` on top of global settings" (fresh install -> `balanced`;
 * existing user customization -> matching preset or `custom`). For display only, not persisted; the backend
 * still uses `getSubtitleOutcome`'s "explicit or else `custom`", which behaves identically for fresh and
 * exact-match users.
 */
export function inferDisplayOutcome(
  formData: Record<string, unknown> | undefined,
  settings: Record<string, unknown> | undefined,
): SubtitleOutcome {
  const explicit =
    readOutcome(formData?.subtitleOutcome) ??
    readOutcome(settings?.subtitleOutcome);
  if (explicit) return explicit;
  const effective: Record<string, unknown> = { ...(settings ?? {}) };
  if (formData?.maxContext !== undefined) {
    effective.maxContext = formData.maxContext;
  }
  for (const key of ['useVAD', 'reduceRepetition']) {
    if (typeof formData?.[key] === 'boolean') effective[key] = formData[key];
  }
  return inferSubtitleOutcome(effective);
}

/**
 * Translate the preset into low-level parameters per engine, overlay onto `settings`, and return a **new object**
 * (without writing back to global settings). Each engine adapter wraps `settings` with this function after
 * reading it, before passing it to existing consumers such as `getVadSettings` / `isReduceRepetitionEnabled` /
 * `buildXxxParams`.
 */
export function resolveEffectiveSettings(
  formData: Record<string, unknown> | undefined,
  settings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(settings ?? {}) };
  const engine = (formData?.transcriptionEngine as string) || 'builtin';
  const outcome = getSubtitleOutcome(formData, settings);
  const withTaskVad = (resolved: Record<string, unknown>) => {
    for (const spec of TASK_VAD_SPECS) {
      const value = formData?.[spec.key];
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= spec.min &&
        value <= spec.max
      ) {
        resolved[spec.key] = value;
      }
    }
    return resolved;
  };

  // Custom tier: underlying values remain independent as-is. maxContext / useVAD / reduceRepetition
  // all prioritize task-level (formData) and fall back to global (preserving behavior for legacy tasks
  // without task-level fields); merged into settings so engines read uniformly from settings.
  // Modifying VAD/anti-repetition in one task will not pollute other tasks or global settings.
  if (outcome === 'custom') {
    const resolved: Record<string, unknown> = {
      ...base,
      maxContext: getNumericSetting(
        formData?.maxContext,
        getNumericSetting(base.maxContext, -1),
      ),
    };
    if (typeof formData?.useVAD === 'boolean') {
      resolved.useVAD = formData.useVAD;
    }
    if (typeof formData?.reduceRepetition === 'boolean') {
      resolved.reduceRepetition = formData.reduceRepetition;
    }
    return withTaskVad(resolved);
  }

  // sherpa family: only maps VAD sensitivity; leaves context/anti-repetition untouched (not applicable).
  if (isSherpaEngineId(engine)) {
    const tuning =
      outcome === 'accurate'
        ? VAD_QUIET
        : outcome === 'clean'
          ? VAD_NOISY
          : VAD_STANDARD;
    return withTaskVad({ ...base, ...tuning });
  }

  // whisper family (builtin / fasterWhisper / localCli): maps useVAD / maxContext / reduceRepetition.
  // useVAD: disables VAD for builtin's "Most Accurate Text" (finer segmentation, more accurate text); enables VAD for all other engines.
  const builtin = isBuiltinEngineId(engine);
  if (outcome === 'accurate') {
    return withTaskVad({
      ...base,
      // Retain brief/quiet speech in faster-whisper's first pass. Only change
      // detection sensitivity; keep the existing segmentation and padding.
      ...(engine === 'fasterWhisper'
        ? { vadThreshold: 0.35, vadMinSpeechDuration: 100 }
        : {}),
      useVAD: builtin ? false : true,
      maxContext: -1,
      reduceRepetition: false,
    });
  }
  if (outcome === 'clean') {
    return withTaskVad({
      ...base,
      useVAD: true,
      maxContext: 0,
      reduceRepetition: true,
    });
  }
  // balanced (default)
  return withTaskVad({
    ...base,
    useVAD: true,
    maxContext: -1,
    reduceRepetition: false,
  });
}
