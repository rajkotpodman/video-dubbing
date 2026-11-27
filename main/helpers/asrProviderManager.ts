import type { AsrProvider } from '../../types/asrProvider';
import { store } from './store';
import { assertProviderList } from '../../types/providerPersistence';

/**
 * Read/write management for cloud dictation (online ASR) provider instances.
 *
 * Unlike the translation `providerManager`, ASR instances must carry user credentials, so **no**
 * built-in instances are auto-initialized (avoiding polluting dropdowns/readiness checks with
 * empty-credential instances persisted by electron-store). Defaults to an empty list.
 */
export function getAsrProviders(): AsrProvider[] {
  const stored = store.get('asrProviders');
  const providers = stored === undefined ? [] : stored;
  assertProviderList(providers);
  return providers;
}

export function setAsrProviders(providers: AsrProvider[]): void {
  assertProviderList(providers);
  store.set('asrProviders', providers);
}

export function getAsrProviderById(
  id: string | undefined,
): AsrProvider | undefined {
  if (!id) return undefined;
  return getAsrProviders().find((p) => p.id === id);
}
