import { isProviderConfigured } from '../../types/provider';
import type { Provider } from '../../types/provider';

export type RefineValidationErrorReason =
  | 'translation-off'
  | 'translation-needs-ai'
  | 'translation-unconfigured'
  | 'provider-invalid'
  | 'provider-needs-ai'
  | 'provider-unconfigured';

export type RefineActiveFeature = 'both' | 'segmentation' | 'correction' | null;

export type RefineProviderLike = {
  id: string;
  name: string;
  type?: string;
  isAi?: boolean;
  [key: string]: any;
};

export interface RefineValidationResult {
  valid: boolean;
  isRefineActive: boolean;
  feature: RefineActiveFeature;
  setting: string;
  isFollow: boolean;
  provider: RefineProviderLike | null;
  reason?: RefineValidationErrorReason;
}

/**
 * Validate the AI subtitle refinement (AI semantic segmentation and AI text correction) provider configuration for a task.
 *
 * Rules:
 * 1. If neither AI refinement feature is enabled (both aiSegmentation and aiCorrection are off), refinement is not needed and valid: true is returned directly.
 * 2. When the refinement provider is set to "Follow translation service" (follow-translation):
 *    - Translation must be enabled (translateOn = true) with a translation provider selected;
 *    - The translation provider must be an AI / LLM provider (isAi = true);
 *    - The translation provider must have completed required configuration (passes isProviderConfigured check).
 * 3. When the refinement provider is explicitly specified (a specific provider id):
 *    - The provider must exist in the providers list;
 *    - The provider must be an AI / LLM provider (isAi = true);
 *    - The provider must have completed required configuration (passes isProviderConfigured check).
 */
export function validateRefineProviderConfig({
  formData,
  providers,
  translateOn,
}: {
  formData?: Record<string, any>;
  providers: RefineProviderLike[];
  translateOn: boolean;
}): RefineValidationResult {
  const isSegOn = formData?.aiSegmentation === true;
  const isCorrOn = formData?.aiCorrection === true;
  const isRefineActive = isSegOn || isCorrOn;

  if (!isRefineActive) {
    return {
      valid: true,
      isRefineActive: false,
      feature: null,
      setting: 'follow-translation',
      isFollow: true,
      provider: null,
    };
  }

  const feature: RefineActiveFeature =
    isSegOn && isCorrOn ? 'both' : isCorrOn ? 'correction' : 'segmentation';

  const setting = String(formData?.refineProvider || 'follow-translation');
  const isFollow = setting === 'follow-translation';

  if (isFollow) {
    if (!translateOn) {
      return {
        valid: false,
        isRefineActive: true,
        feature,
        setting,
        isFollow: true,
        provider: null,
        reason: 'translation-off',
      };
    }

    const translateId = String(formData?.translateProvider ?? '-1');
    const tp = providers.find((p) => p.id === translateId);
    if (!tp) {
      return {
        valid: false,
        isRefineActive: true,
        feature,
        setting,
        isFollow: true,
        provider: null,
        reason: 'translation-off',
      };
    }

    if (!tp.isAi) {
      return {
        valid: false,
        isRefineActive: true,
        feature,
        setting,
        isFollow: true,
        provider: tp,
        reason: 'translation-needs-ai',
      };
    }

    if (!isProviderConfigured(tp as any)) {
      return {
        valid: false,
        isRefineActive: true,
        feature,
        setting,
        isFollow: true,
        provider: tp,
        reason: 'translation-unconfigured',
      };
    }

    return {
      valid: true,
      isRefineActive: true,
      feature,
      setting,
      isFollow: true,
      provider: tp,
    };
  }

  // Explicitly specify the service provider
  const rp = providers.find((p) => p.id === setting);
  if (!rp) {
    return {
      valid: false,
      isRefineActive: true,
      feature,
      setting,
      isFollow: false,
      provider: null,
      reason: 'provider-invalid',
    };
  }

  if (!rp.isAi) {
    return {
      valid: false,
      isRefineActive: true,
      feature,
      setting,
      isFollow: false,
      provider: rp,
      reason: 'provider-needs-ai',
    };
  }

  if (!isProviderConfigured(rp as any)) {
    return {
      valid: false,
      isRefineActive: true,
      feature,
      setting,
      isFollow: false,
      provider: rp,
      reason: 'provider-unconfigured',
    };
  }

  return {
    valid: true,
    isRefineActive: true,
    feature,
    setting,
    isFollow: false,
    provider: rp,
  };
}

/**
 * Convert validation failure reasons into user-friendly localized text.
 */
export function getRefineValidationErrorMessage(
  result: RefineValidationResult,
  t: (key: string, options?: any) => any,
  commonT: (key: string, options?: any) => any,
): string {
  if (result.valid) return '';

  const featureName = String(
    result.feature === 'both'
      ? t('wizard.refineFeatureBoth')
      : result.feature === 'correction'
        ? t('wizard.refineFeatureCorrection')
        : t('wizard.refineFeatureSegmentation'),
  );

  if (result.reason === 'translation-off') {
    return String(
      t('wizard.blockRefineFollowTranslationOff', {
        feature: featureName,
      }),
    );
  }

  if (result.reason === 'translation-needs-ai') {
    const providerDisplayName = result.provider
      ? String(
          commonT(`provider.${result.provider.name}`, {
            defaultValue: result.provider.name,
          }),
        )
      : '';
    return String(
      t('wizard.blockRefineFollowNeedsAi', {
        feature: featureName,
        provider: providerDisplayName,
      }),
    );
  }

  return String(t('wizard.blockRefineProviderInvalid'));
}
