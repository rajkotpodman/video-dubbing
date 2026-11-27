import { useCallback } from 'react';
import useProviderPersistence from './useProviderPersistence';
import {
  buildTtsInstanceFromPreset,
  getTtsProviderType,
  getTtsPresetsForType,
  nextTtsInstanceName,
  type TtsProvider,
} from '../../types/ttsProvider';

export interface TtsProvidersApi {
  persistence: ReturnType<typeof useProviderPersistence<TtsProvider>>;
  providers: TtsProvider[];
  loaded: boolean;
  updateInstanceField: (
    id: string,
    key: string,
    value: string | number | boolean,
  ) => void;
  /** Create a new instance of a given type (optionally pre-filled from a preset), persist immediately, and return the new instance id. */
  addInstance: (typeId: string, presetId?: string) => string | null;
  /** Create a new custom instance (name + optional Base URL), persist immediately, and return the new instance id. */
  addCustomInstance: (
    typeId: string,
    name: string,
    apiUrl?: string,
  ) => string | null;
  removeInstance: (id: string) => void;
}

/**
 * Single holder for the cloud dubbing (TTS) provider instance array (mirrors useAsrProviders):
 * load / field updates (500ms debounced full write-back) / add & remove (immediate queued write-back) / leave guard.
 */
export default function useTtsProviders(): TtsProvidersApi {
  const persistence = useProviderPersistence<TtsProvider>('Tts');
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
    (instance: TtsProvider) => {
      return change((prev) => {
        instance.name = nextTtsInstanceName(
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
      const type = getTtsProviderType(typeId);
      if (!type) return null;
      const preset = presetId
        ? getTtsPresetsForType(typeId).find((p) => p.id === presetId)
        : undefined;
      const instance = buildTtsInstanceFromPreset(type, preset);
      return insertInstance(instance) ? instance.id : null;
    },
    [insertInstance],
  );

  const addCustomInstance = useCallback(
    (typeId: string, name: string, apiUrl?: string): string | null => {
      const type = getTtsProviderType(typeId);
      if (!type) return null;
      const instance = buildTtsInstanceFromPreset(type);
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
