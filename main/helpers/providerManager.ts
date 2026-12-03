import { Provider, PROVIDER_TYPES } from '../../types/provider';
import { store } from './store';
import { logMessage } from './logger';
import { assertProviderList } from '../../types/providerPersistence';
import {
  migrateProviders,
  normalizeFallbackProviderIds,
} from './providerMigration';

// v21: Default prompt upgraded to src/tr echo protocol + echoAnchoring enabled by default (openspec: ai-translation-alignment)
// v22: Thinking mode toggle enableThinking disabled by default (= actively disable thinking, openspec: ai-thinking-mode-control)
// v23: Added standalone Qwen-MT machine translation provider
// v24: Same-type service instances and per-task fallback chains
// v25: AI translation default batch size and concurrency tuning; AI segmentation reuses provider concurrency config
// v26: Added free Youdao translation youdaoFree; uncustomized legacy autoFree default fallback chain updated to put Youdao first
// v27: Retired unsupported China-specific free translation sources and normalize legacy fallback chains
// v28: Removed China-specific AI translation providers (Deepseek, DeerAPI)
const CURRENT_PROVIDER_VERSION = 28;

export async function getAndInitializeProviders(): Promise<Provider[]> {
  try {
    const stored = store.get('translationProviders');
    const savedProviders = stored === undefined ? [] : stored;
    assertProviderList(savedProviders);
    const savedVersion = store.get('providerVersion');
    // Initialize directly if this is a fresh install or already on the latest version
    if (savedProviders.length === 0) {
      logMessage('Initializing default providers', 'info');
      return initializeDefaultProviders();
    }

    if (savedVersion === CURRENT_PROVIDER_VERSION) {
      const normalizedProviders = normalizeFallbackProviderIds(savedProviders);
      if (normalizedProviders !== savedProviders) {
        store.set('translationProviders', normalizedProviders);
      }
      return normalizedProviders;
    }

    // Migration required
    logMessage('Migrating providers', 'info');
    const migratedProviders = migrateProviders(savedProviders);
    store.set('translationProviders', migratedProviders);
    store.set('providerVersion', CURRENT_PROVIDER_VERSION);

    return migratedProviders;
  } catch (error) {
    logMessage(`Error initializing providers: ${error.message}`, 'error');
    throw error;
  }
}

function initializeDefaultProviders(): Provider[] {
  const providers = PROVIDER_TYPES.filter((type) => type.isBuiltin).map(
    (type) => ({
      id: type.id,
      name: type.name,
      type: type.id,
      isAi: type.isAi || false,
      ...Object.fromEntries(
        type.fields
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [field.key, field.defaultValue]),
      ),
    }),
  );

  store.set('translationProviders', providers);
  store.set('providerVersion', CURRENT_PROVIDER_VERSION);
  return providers;
}
