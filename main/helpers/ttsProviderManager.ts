import {
  TTS_EDGE,
  buildTtsInstanceFromPreset,
  getTtsProviderType,
  type TtsProvider,
} from '../../types/ttsProvider';
import { store } from './store';
import { assertProviderList } from '../../types/providerPersistence';

/**
 * Read/write management for cloud dubbing (TTS) provider instances (patterned after asrProviderManager).
 * A fresh install starts with the free Edge TTS instance; an explicitly empty list remains empty.
 */
export function getTtsProviders(): TtsProvider[] {
  const stored = store.get('ttsProviders');
  if (stored === undefined) {
    const edge = getTtsProviderType(TTS_EDGE);
    const providers = edge
      ? [
          buildTtsInstanceFromPreset(
            edge,
            undefined,
            () => 'tts_edge_default',
          ),
        ]
      : [];
    store.set('ttsProviders', providers);
    assertProviderList(providers);
    return providers;
  }
  assertProviderList(stored);
  return stored;
}

export function setTtsProviders(providers: TtsProvider[]): void {
  assertProviderList(providers);
  store.set('ttsProviders', providers);
}

export function getTtsProviderById(
  id: string | undefined,
): TtsProvider | undefined {
  if (!id) return undefined;
  return getTtsProviders().find((p) => p.id === id);
}
