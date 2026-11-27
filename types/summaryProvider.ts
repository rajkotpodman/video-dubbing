/**
 * Pure determination for summary provider selection. Shared by renderer and main process; no node / electron dependencies.
 */
import type { Provider } from './provider';
import { isProviderConfigured } from './providerUtils';
import {
  FOLLOW_TRANSLATION_PROVIDER,
  type SummaryErrorCode,
} from './summaryPrompt';

export interface SummaryProviderResolution {
  provider: Provider | null;
  source: 'follow' | 'explicit';
  reason?: SummaryErrorCode;
}

type SummaryProviderForm =
  | {
      summaryProvider?: unknown;
      translateProvider?: unknown;
    }
  | null
  | undefined;

function summaryProviderSetting(
  formData: Record<string, unknown> | undefined,
): string {
  return String(formData?.summaryProvider || FOLLOW_TRANSLATION_PROVIDER);
}

function providerForSummarySource(
  source: 'follow' | 'explicit',
  formData: Record<string, unknown> | undefined,
  providers: Provider[],
): Provider | undefined {
  const id =
    source === 'follow'
      ? String(formData?.translateProvider ?? '-1')
      : summaryProviderSetting(formData);
  return providers.find((item) => item.id === id);
}

/** Fall back when not found, non-AI, or required fields are missing; fixed order, skipping config check for non-AI. */
function decideSummaryProvider(
  source: 'follow' | 'explicit',
  provider: Provider | undefined,
): SummaryProviderResolution {
  if (!provider) {
    return { provider: null, source, reason: 'provider-unresolved' };
  }
  if (!provider.isAi) {
    return { provider: null, source, reason: 'provider-not-ai' };
  }
  if (!isProviderConfigured(provider)) {
    return { provider: null, source, reason: 'provider-unconfigured' };
  }
  return { provider, source };
}

/** Pure determination. Follow the translation provider, or look up the explicit summary provider by id. */
export function pickSummaryProvider(
  formData: Record<string, unknown> | undefined,
  providers: Provider[],
): SummaryProviderResolution {
  const source =
    summaryProviderSetting(formData) === FOLLOW_TRANSLATION_PROVIDER
      ? 'follow'
      : 'explicit';
  return decideSummaryProvider(
    source,
    providerForSummarySource(source, formData, providers),
  );
}

function summaryFormRecord(
  formData: SummaryProviderForm,
): Record<string, unknown> | undefined {
  if (formData == null) return undefined;
  return {
    summaryProvider: formData.summaryProvider,
    translateProvider: formData.translateProvider,
  };
}

/**
 * Same determination as pickSummaryProvider.
 * Returns null if a usable provider is resolved; otherwise 'follow' when following, or 'invalid' when explicitly specified.
 */
export function validateSummaryProvider(
  formData: SummaryProviderForm,
  providers: Provider[],
): null | 'follow' | 'invalid' {
  const resolved = pickSummaryProvider(summaryFormRecord(formData), providers);
  if (resolved.provider) return null;
  return resolved.source === 'follow' ? 'follow' : 'invalid';
}

/**
 * The provider list type on the config bar is not guaranteed to include isAi.
 * Treated as non-AI by default, and filled in as a boolean before passing to isProviderConfigured.
 */
export type SummaryControlProvider = Omit<Provider, 'isAi'> & {
  isAi?: boolean;
};

/** Only configured AI providers can appear in the summary dropdown or serve as a follow target. */
export function isUsableSummaryProvider(
  provider: SummaryControlProvider | undefined,
): boolean {
  if (!provider?.isAi) return false;
  return isProviderConfigured({
    ...provider,
    id: provider.id,
    name: provider.name,
    type: provider.type,
    isAi: true,
  });
}
