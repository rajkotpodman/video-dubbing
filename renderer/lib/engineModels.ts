import type { EngineStatus, TranscriptionEngine } from '../../types/engine';
import type { AsrProvider } from '../../types/asrProvider';
import {
  getAsrProviderType,
  isAsrProviderConfigured,
  parseAsrModels,
} from '../../types/asrProvider';
import { models } from './utils';
import { resolveParakeetSelection } from '../../types/parakeet';

/**
 * Engine-aware model readiness check.
 *
 * Background: `systemInfo.modelsInstalled` is a legacy field from the single-engine whisper.cpp (ggml) era
 * and only represents ggml models. After adding the faster-whisper engine, its models live in
 * `fasterWhisperModelsInstalled` (a separate namespace). The two fields have different semantics and must coexist,
 * so "is the current engine ready / which models are installed" must be determined based on the current engine
 * and converged here to avoid misjudgment from checking `modelsInstalled` alone (e.g. prompting "no models" after downloading faster-whisper models).
 */
export interface EngineModelInfo {
  transcriptionEngine?: TranscriptionEngine;
  modelsInstalled?: string[];
  fasterWhisperModelsInstalled?: string[];
  funasrVadInstalled?: boolean;
  funasrAsrModelsInstalled?: string[];
  /** faster-whisper runtime status (state === 'ready' means the engine package is installed and runnable) */
  pythonEngineStatus?: EngineStatus;
  /** Whether the funasr runtime library (sherpa-onnx) is installed */
  funasrEngineInstalled?: boolean;
  /** Whether silero VAD for qwen is ready */
  qwenVadInstalled?: boolean;
  /** List of installed qwen model IDs */
  qwenModelsInstalled?: string[];
  /** Whether the qwen runtime library (sherpa-onnx, shared with funasr) is installed */
  qwenEngineInstalled?: boolean;
  /** Whether silero VAD for fireRed is ready */
  fireRedVadInstalled?: boolean;
  /** List of installed fireRed model IDs */
  fireRedModelsInstalled?: string[];
  /** Whether the fireRed runtime library (sherpa-onnx, shared with funasr) is installed */
  fireRedEngineInstalled?: boolean;
  /** Whether silero VAD for Parakeet is ready */
  parakeetVadInstalled?: boolean;
  /** List of installed Parakeet model IDs */
  parakeetModelsInstalled?: string[];
  /** Whether the Parakeet runtime library (sherpa-onnx, shared with other local sherpa ASR engines) is installed */
  parakeetEngineInstalled?: boolean;
  speakerDiarizationModelInstalled?: boolean;
  speakerDiarizationRuntimeInstalled?: boolean;
}

/** Resolve the current transcription engine, compatible with the legacy useLocalWhisper toggle */
export function resolveEngine(
  info: EngineModelInfo | undefined,
  useLocalWhisper = false,
): TranscriptionEngine {
  return (
    info?.transcriptionEngine ?? (useLocalWhisper ? 'localCli' : 'builtin')
  );
}

/**
 * List of models installed for the current engine.
 * localCli uses user-provided models/commands and is not enumerated here, returning an empty array (readiness is determined by hasModelsForEngine).
 */
export function getInstalledModelsForEngine(
  info: EngineModelInfo | undefined,
  useLocalWhisper = false,
): string[] {
  const engine = resolveEngine(info, useLocalWhisper);
  if (engine === 'fasterWhisper') {
    return info?.fasterWhisperModelsInstalled ?? [];
  }
  if (engine === 'localCli') {
    return [];
  }
  if (engine === 'funasr') {
    return info?.funasrAsrModelsInstalled ?? [];
  }
  if (engine === 'qwen') {
    return info?.qwenModelsInstalled ?? [];
  }
  if (engine === 'fireRedAsr') {
    return info?.fireRedModelsInstalled ?? [];
  }
  if (engine === 'parakeet') {
    return info?.parakeetModelsInstalled ?? [];
  }
  return info?.modelsInstalled ?? [];
}

/**
 * Selectable model list for the current engine's "Speech Model" dropdown (matching the dropdown source in Models.tsx).
 * Difference from getInstalledModelsForEngine: localCli returns the built-in models list (user-provided model/command,
 * still selectable in the dropdown), whereas getInstalledModelsForEngine returns [] for localCli for "readiness check".
 * Used for automatic default model selection, ensuring the selected value is always a valid dropdown option.
 */
export function getSelectableModelsForEngine(
  info: EngineModelInfo | undefined,
  useLocalWhisper = false,
): string[] {
  const engine = resolveEngine(info, useLocalWhisper);
  if (engine === 'fasterWhisper') {
    return info?.fasterWhisperModelsInstalled ?? [];
  }
  if (engine === 'localCli') {
    return models.map((m) => m.name);
  }
  if (engine === 'funasr') {
    return info?.funasrAsrModelsInstalled ?? [];
  }
  if (engine === 'qwen') {
    return info?.qwenModelsInstalled ?? [];
  }
  if (engine === 'fireRedAsr') {
    return info?.fireRedModelsInstalled ?? [];
  }
  if (engine === 'parakeet') {
    return info?.parakeetModelsInstalled ?? [];
  }
  return info?.modelsInstalled ?? [];
}

/** Whether the current engine is ready to start transcoding */
export function hasModelsForEngine(
  info: EngineModelInfo | undefined,
  useLocalWhisper = false,
): boolean {
  const engine = resolveEngine(info, useLocalWhisper);
  if (engine === 'localCli') return true;
  if (engine === 'funasr') {
    return (
      !!info?.funasrVadInstalled &&
      (info?.funasrAsrModelsInstalled?.length ?? 0) > 0
    );
  }
  if (engine === 'qwen') {
    return (
      !!info?.qwenVadInstalled && (info?.qwenModelsInstalled?.length ?? 0) > 0
    );
  }
  if (engine === 'fireRedAsr') {
    return (
      !!info?.fireRedVadInstalled &&
      (info?.fireRedModelsInstalled?.length ?? 0) > 0
    );
  }
  if (engine === 'parakeet') {
    return (
      !!info?.parakeetVadInstalled &&
      (info?.parakeetModelsInstalled?.length ?? 0) > 0
    );
  }
  return getInstalledModelsForEngine(info, useLocalWhisper).length > 0;
}

// ── Cross-engine (per-task selection) helpers ─────────────────────────────────────────────
// Background: Under per-task engine selection, the task page no longer "filters models by global engine",
// but instead aggregates installed models from each engine into "engine ▸ model" groups for selection.
// The following helpers unify aggregation and readiness criteria to avoid mismatches across call sites.

/**
 * "engine ▸ model" group: each group = one engine + list of selectable model names for that engine.
 * For cloud engines (engine === 'cloud'), each "provider instance" forms its own group: `asrProviderId` identifies the instance,
 * and `label` overrides the group display name with the instance name (instead of the engine name) to distinguish multiple instances.
 */
export interface EngineModelGroup {
  engine: TranscriptionEngine;
  models: string[];
  /** Cloud instance grouping: corresponding ASR provider instance id (present when engine === 'cloud'). */
  asrProviderId?: string;
  /** Group display name override (instance name for cloud instances). */
  label?: string;
  /** Prompts the model selector to indicate a coarse-grained timeline when the provider lacks native timestamps. */
  coarseTimeline?: boolean;
}

/** Per-task (engine, model[, cloud instance]) selection. */
export interface EngineModelSelection {
  engine?: TranscriptionEngine;
  model?: string;
  asrProviderId?: string;
}

export function hasUnavailableParakeetModel(
  info: EngineModelInfo | undefined,
  selection: { transcriptionEngine?: string; model?: string },
): boolean {
  if (selection.transcriptionEngine !== 'parakeet') return false;
  return (
    !info?.parakeetVadInstalled ||
    !resolveParakeetSelection(
      selection.model,
      info.parakeetModelsInstalled ?? [],
    )
  );
}

/** Separator for (engine, model) option values; engine IDs and model names do not contain "::", so encoding/decoding is safe. */
const ENGINE_MODEL_SEP = '::';

/**
 * Encode (engine, model) into a grouped dropdown option value.
 * Cloud engines carry an extra instance id (`cloud::<asrProviderId>::<model>`) to disambiguate multiple instances.
 */
export function encodeEngineModel(
  engine: TranscriptionEngine,
  model: string,
  asrProviderId?: string,
): string {
  if (engine === 'cloud' && asrProviderId) {
    return `cloud${ENGINE_MODEL_SEP}${asrProviderId}${ENGINE_MODEL_SEP}${model}`;
  }
  return `${engine}${ENGINE_MODEL_SEP}${model}`;
}

/** Parse a grouped dropdown option value into (engine, model[, cloud instance]); returns null if invalid. */
export function decodeEngineModel(value: string | undefined): {
  engine: TranscriptionEngine;
  model: string;
  asrProviderId?: string;
} | null {
  if (!value) return null;
  const parts = value.split(ENGINE_MODEL_SEP);
  const engine = parts[0] as TranscriptionEngine;
  if (!engine) return null;
  if (engine === 'cloud' && parts.length >= 3) {
    const asrProviderId = parts[1];
    const model = parts.slice(2).join(ENGINE_MODEL_SEP);
    if (!asrProviderId || !model) return null;
    return { engine, model, asrProviderId };
  }
  const idx = value.indexOf(ENGINE_MODEL_SEP);
  if (idx <= 0) return null;
  const model = value.slice(idx + ENGINE_MODEL_SEP.length);
  if (!model) return null;
  return { engine, model };
}

/**
 * Whether a group matches the current selection: engine must match, cloud engine must also match instance id,
 * and model must be in the group (case-insensitive).
 * Provides unified validation for dropdown selection state and "whether current selection is still valid" on the task page, avoiding criteria drift.
 */
export function isEngineModelSelected(
  group: EngineModelGroup,
  sel: EngineModelSelection,
): boolean {
  if (!sel.engine || group.engine !== sel.engine) return false;
  if (group.engine === 'cloud' && group.asrProviderId !== sel.asrProviderId) {
    return false;
  }
  const model = (sel.model || '').toLowerCase();
  return !!model && group.models.some((m) => m.toLowerCase() === model);
}

/** Whether faster-whisper is installed and runnable at runtime (engine package ready). */
function isFasterWhisperRunnable(info: EngineModelInfo | undefined): boolean {
  return info?.pythonEngineStatus?.state === 'ready';
}

/**
 * Aggregate "runnable selectable models" across engines into a grouped structure (data source for task page "engine ▸ model" grouped dropdown).
 * Only includes engines whose "engine runtime is installed" -- having only downloaded models without the corresponding engine cannot transcribe, so they are filtered out from task selection.
 * - builtin: installed ggml models (built-in runtime, always runnable)
 * - fasterWhisper: installed ct2 models, and engine package is installed (`pythonEngineStatus.state === 'ready'`)
 * - funasr / qwen / fireRedAsr / parakeet: requires VAD ready + at least one model.
 *   The shared sherpa-onnx runtime library is now bundled with the installer (see sherpaLibPaths / fetch-sherpa-native)
 *   and no longer requires separate installation, so the criteria match the engine page (`is*Ready()` = built-in VAD + model)
 *   without checking `*EngineInstalled` -- otherwise an inconsistency arises where "the engine page shows ready, but the task page dropdown omits it".
 * - localCli: user-provided model/command, no concept of "installed models"; only when `includeLocalCli` is true
 *   does the built-in canonical model name list appear (preserving `${whisperModel}` placeholder substitution, D9).
 * Empty groups are omitted; localCli is excluded by default (decided by caller based on whether localCli is enabled).
 */
export function getEngineModelGroups(
  info: EngineModelInfo | undefined,
  opts?: { includeLocalCli?: boolean; asrProviders?: AsrProvider[] },
): EngineModelGroup[] {
  const groups: EngineModelGroup[] = [];

  const ggml = info?.modelsInstalled ?? [];
  if (ggml.length) groups.push({ engine: 'builtin', models: ggml });

  const ct2 = info?.fasterWhisperModelsInstalled ?? [];
  if (ct2.length && isFasterWhisperRunnable(info)) {
    groups.push({ engine: 'fasterWhisper', models: ct2 });
  }

  const funasrAsr = info?.funasrAsrModelsInstalled ?? [];
  if (info?.funasrVadInstalled && funasrAsr.length) {
    groups.push({ engine: 'funasr', models: funasrAsr });
  }

  const qwenModels = info?.qwenModelsInstalled ?? [];
  if (info?.qwenVadInstalled && qwenModels.length) {
    groups.push({ engine: 'qwen', models: qwenModels });
  }

  const fireRedModels = info?.fireRedModelsInstalled ?? [];
  if (info?.fireRedVadInstalled && fireRedModels.length) {
    groups.push({ engine: 'fireRedAsr', models: fireRedModels });
  }

  const parakeetModels = info?.parakeetModelsInstalled ?? [];
  if (info?.parakeetVadInstalled && parakeetModels.length) {
    groups.push({ engine: 'parakeet', models: parakeetModels });
  }

  if (opts?.includeLocalCli) {
    groups.push({ engine: 'localCli', models: models.map((m) => m.name) });
  }

  // Cloud transcription: each "configured" instance forms its own group (named after the instance, with its selectable models).
  // Unconfigured instances (missing credentials/model) are omitted to prevent runtime errors after selection.
  for (const provider of opts?.asrProviders ?? []) {
    if (!isAsrProviderConfigured(provider)) continue;
    const cloudModels = parseAsrModels(provider);
    if (!cloudModels.length) continue;
    groups.push({
      engine: 'cloud',
      models: cloudModels,
      asrProviderId: provider.id,
      label: provider.name,
      coarseTimeline:
        getAsrProviderType(provider.type)?.timestampMode === 'none',
    });
  }

  return groups;
}

/**
 * Cross-engine readiness check: "whether any engine has any runnable model ready".
 * Used for onboarding / overview / task page "Go download models" guidance.
 * Uses the same criteria as getEngineModelGroups: fw also requires its engine package to be installed;
 * local sherpa ASR's sherpa-onnx runtime library is bundled with the app (see getEngineModelGroups comment), so only built-in VAD + model are checked;
 * localCli is not counted (user-provided model, no downloadable models; its availability depends on command configuration and is handled separately).
 */
export function hasAnyModelAnyEngine(
  info: EngineModelInfo | undefined,
  asrProviders?: AsrProvider[],
): boolean {
  if ((info?.modelsInstalled?.length ?? 0) > 0) return true;
  // Any configured cloud instance counts as "ready to transcribe" (cloud engines do not require downloading models).
  if ((asrProviders ?? []).some((p) => isAsrProviderConfigured(p))) return true;
  if (
    (info?.fasterWhisperModelsInstalled?.length ?? 0) > 0 &&
    isFasterWhisperRunnable(info)
  ) {
    return true;
  }
  if (
    info?.funasrVadInstalled &&
    (info?.funasrAsrModelsInstalled?.length ?? 0) > 0
  ) {
    return true;
  }
  if (info?.qwenVadInstalled && (info?.qwenModelsInstalled?.length ?? 0) > 0) {
    return true;
  }
  if (
    info?.fireRedVadInstalled &&
    (info?.fireRedModelsInstalled?.length ?? 0) > 0
  ) {
    return true;
  }
  if (
    info?.parakeetVadInstalled &&
    (info?.parakeetModelsInstalled?.length ?? 0) > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Pick default (engine, model) from grouped options:
 * 1) If "last used" hits (engine still has a group and model is still available), keep using it; if the model doesn't match, fall back to the first model of that engine;
 * 2) Otherwise prefer the builtin group (first-time default), or fall back to the first available group;
 * 3) If there are no groups, return null (caller displays "Go download models" accordingly).
 */
export function pickDefaultEngineModel(
  groups: EngineModelGroup[],
  last?: EngineModelSelection,
): {
  engine: TranscriptionEngine;
  model: string;
  asrProviderId?: string;
} | null {
  if (!groups.length) return null;

  if (last?.engine === 'parakeet') {
    const installed = groups.find((g) => g.engine === 'parakeet')?.models ?? [];
    return {
      engine: 'parakeet',
      model:
        last.model?.trim() ||
        resolveParakeetSelection(undefined, installed)?.id ||
        '',
    };
  }

  if (last?.engine) {
    // Cloud engine falls back strictly by instance id; other engines by engine id.
    const g =
      last.engine === 'cloud'
        ? groups.find(
            (x) =>
              x.engine === 'cloud' && x.asrProviderId === last.asrProviderId,
          )
        : groups.find((x) => x.engine === last.engine);
    if (g && g.models.length) {
      const matched =
        (last.model &&
          g.models.find(
            (m) => m.toLowerCase() === last.model!.toLowerCase(),
          )) ||
        g.models[0];
      return {
        engine: g.engine,
        model: matched,
        asrProviderId: g.asrProviderId,
      };
    }
  }

  const preferred = groups.find((x) => x.engine === 'builtin') ?? groups[0];
  if (preferred?.models.length) {
    return {
      engine: preferred.engine,
      model:
        preferred.engine === 'parakeet'
          ? resolveParakeetSelection(undefined, preferred.models)?.id || ''
          : preferred.models[0],
      asrProviderId: preferred.asrProviderId,
    };
  }
  return null;
}
