import { useCallback } from 'react';
import useProviderPersistence from './useProviderPersistence';
import {
  buildInstanceFromPreset,
  getAsrProviderType,
  getAsrPresetsForType,
  nextInstanceName,
  type AsrProvider,
} from '../../types/asrProvider';

export interface AsrProvidersApi {
  persistence: ReturnType<typeof useProviderPersistence<AsrProvider>>;
  /** Full instance list (single source of truth: shared between the left sidebar status dot and the right panel). */
  providers: AsrProvider[];
  /** Whether the initial getAsrProviders has returned (one-time logic such as legacy view migration triggers on this). */
  loaded: boolean;
  /** Update a field of an instance (debounced persistence). */
  updateInstanceField: (
    id: string,
    key: string,
    value: string | number | boolean,
  ) => void;
  /**
   * Create a new instance of a given type (optionally pre-filled from a preset), persist immediately, and return the new instance id;
   * returns null for unknown types. When presetId is provided, tags the instance with `presetId` (the sidebar default slot
   * claims it accordingly, so changing URL does not drift). Branded singleton "capped at 1" is enforced by the caller (panel form).
   */
  addInstance: (typeId: string, presetId?: string) => string | null;
  /**
   * Create a new custom instance (sidebar "Add custom" entry): custom name + optional Base URL override;
   * names are automatically deduplicated within the same type (OpenAI -> OpenAI 2...). Persists immediately and returns the new instance id.
   */
  addCustomInstance: (
    typeId: string,
    name: string,
    apiUrl?: string,
  ) => string | null;
  /** Delete instance (immediate persistence). */
  removeInstance: (id: string) => void;
}

/**
 * Single holder of the cloud ASR instances array: load / field update (500ms debounced full writeback) /
 * add and delete (queued immediate writeback) / navigation guard. Held by EngineModelTab and consumed by panel via props
 * (see redesign-engine-panel-layout).
 */
export default function useAsrProviders(): AsrProvidersApi {
  const persistence = useProviderPersistence<AsrProvider>('Asr');
  const { providers, loaded, change } = persistence;

  const updateInstanceField = useCallback(
    (id: string, key: string, value: string | number | boolean) => {
      change((prev) => {
        const next = prev.map((p) =>
          p.id === id ? { ...p, [key]: value } : p,
        );
        return next;
      });
    },
    [change],
  );

  /** Insert new instance: deduplicate name within the same type, prepend to top, and persist immediately. */
  const insertInstance = useCallback(
    (instance: AsrProvider) => {
      return change((prev) => {
        instance.name = nextInstanceName(
          prev.filter((p) => p.type === instance.type),
          instance.name,
        );
        const next = [instance, ...prev];
        return next;
      }, 0);
    },
    [change],
  );

  const addInstance = useCallback(
    (typeId: string, presetId?: string): string | null => {
      const type = getAsrProviderType(typeId);
      if (!type) return null;
      const preset = presetId
        ? getAsrPresetsForType(typeId).find((p) => p.id === presetId)
        : undefined;
      const instance = buildInstanceFromPreset(type, preset);
      // Instances materialized from default slots are marked with source tags so sidebar slots can claim them stably.
      if (preset) instance.presetId = preset.id;
      return insertInstance(instance) ? instance.id : null;
    },
    [insertInstance],
  );

  const addCustomInstance = useCallback(
    (typeId: string, name: string, apiUrl?: string): string | null => {
      const type = getAsrProviderType(typeId);
      if (!type) return null;
      const instance = buildInstanceFromPreset(type);
      instance.name = name.trim() || type.name;
      if (apiUrl?.trim()) instance.apiUrl = apiUrl.trim();
      return insertInstance(instance) ? instance.id : null;
    },
    [insertInstance],
  );

  const removeInstance = useCallback(
    (id: string) => {
      change((prev) => {
        const next = prev.filter((p) => p.id !== id);
        return next;
      }, 0);
    },
    [change],
  );

  return {
    persistence,
    providers,
    loaded,
    updateInstanceField,
    addInstance,
    addCustomInstance,
    removeInstance,
  };
}
