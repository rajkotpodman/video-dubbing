import type { TtsProvider } from '../../types/ttsProvider';
import { store } from './store';
import { assertProviderList } from '../../types/providerPersistence';

/**
 * Read/write management for cloud dubbing (TTS) provider instances (patterned after asrProviderManager).
 * Built-in instances are not auto-initialized (even zero-credential types like Edge are added explicitly by the user); defaults to an empty list.
 */
export function getTtsProviders(): TtsProvider[] {
  const stored = store.get('ttsProviders');
  const providers = stored === undefined ? [] : stored;
  assertProviderList(providers);
  return providers;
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
