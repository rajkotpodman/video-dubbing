/// <reference path="./test-globals.d.ts" />
/**
 * Pure-logic unit tests for AI subtitle refinement pre-validation (no Electron / no network).
 *
 * Covers renderer/lib/subtitleRefineValidation.ts:
 *  - Scenario 1: AI refinement disabled (both aiSegmentation and aiCorrection off)
 *  - Scenario 2: Follow translation - translation is disabled (translateOn = false)
 *  - Scenario 3: Follow translation - translation provider does not exist
 *  - Scenario 4: Follow translation - translation provider is not an AI type (e.g., Google Translate)
 *  - Scenario 5: Follow translation - translation provider is AI type but has no key configured
 *  - Scenario 6: Follow translation - translation provider is AI type and fully configured
 *  - Scenario 7: Explicitly specified - provider does not exist (deleted)
 *  - Scenario 8: Explicitly specified - provider exists but is not AI type
 *  - Scenario 9: Explicitly specified - provider is AI type but has no key configured
 *  - Scenario 10: Explicitly specified - provider is AI type and fully configured
 *  - Scenario 11: Error message interpolation test (names both feature and provider)
 *
 * Run: tsc scripts/test-refine-validation.ts ... && node ...
 */
import {
  validateRefineProviderConfig,
  getRefineValidationErrorMessage,
} from '../renderer/lib/subtitleRefineValidation';
import type { Provider } from '../types/provider';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function ok(cond: boolean, name: string): void {
  eq(!!cond, true, name);
}

// Simulation test service provider pool
const mockGoogle: Provider = {
  id: 'google',
  name: 'Google Translate',
  type: 'google',
  isAi: false,
};

const mockUnconfiguredDeepseek: Provider = {
  id: 'deepseek-empty',
  name: 'DeepSeek',
  type: 'deepseek',
  isAi: true,
  apiKey: '', // Not configured
};

const mockConfiguredDeepseek: Provider = {
  id: 'deepseek-ready',
  name: 'DeepSeek',
  type: 'deepseek',
  isAi: true,
  apiUrl: 'https://api.deepseek.com/v1',
  apiKey: 'sk-test123456',
  modelName: 'deepseek-chat',
};

const mockConfiguredQwen: Provider = {
  id: 'qwen-ready',
  name: 'Qwen',
  type: 'qwen',
  isAi: true,
  apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKey: 'sk-qwen123456',
  modelName: 'qwen-turbo',
};

const testProviders = [
  mockGoogle,
  mockUnconfiguredDeepseek,
  mockConfiguredDeepseek,
  mockConfiguredQwen,
];

// ── Scenario 1: Refinement disabled ──────────────────────────────────────────
{
  const res = validateRefineProviderConfig({
    formData: { aiSegmentation: false, aiCorrection: false },
    providers: testProviders,
    translateOn: false,
  });
  ok(res.valid, 'scenario 1: valid when refine is off');
  eq(res.isRefineActive, false, 'scenario 1: isRefineActive is false');
  eq(res.feature, null, 'scenario 1: feature is null');
}

// ── Scenario 2: Follow translation - translation disabled ────────────────────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'follow-translation',
      translateProvider: 'deepseek-ready',
    },
    providers: testProviders,
    translateOn: false,
  });
  ok(!res.valid, 'scenario 2: invalid when translation is off');
  eq(res.reason, 'translation-off', 'scenario 2: reason is translation-off');
  eq(res.feature, 'correction', 'scenario 2: feature is correction');
}

// ── Scenario 3: Follow translation - translation provider missing ──────────────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiSegmentation: true,
      refineProvider: 'follow-translation',
      translateProvider: 'non-existent-provider',
    },
    providers: testProviders,
    translateOn: true,
  });
  ok(!res.valid, 'scenario 3: invalid when translate provider missing');
  eq(res.reason, 'translation-off', 'scenario 3: reason is translation-off');
  eq(res.feature, 'segmentation', 'scenario 3: feature is segmentation');
}

// ── Scenario 4: Follow translation - translation provider is not AI (e.g., Google) ─────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiSegmentation: true,
      aiCorrection: true,
      refineProvider: 'follow-translation',
      translateProvider: 'google',
    },
    providers: testProviders,
    translateOn: true,
  });
  ok(!res.valid, 'scenario 4: invalid when translate provider is non-AI');
  eq(
    res.reason,
    'translation-needs-ai',
    'scenario 4: reason is translation-needs-ai',
  );
  eq(res.feature, 'both', 'scenario 4: feature is both');
  eq(res.provider?.id, 'google', 'scenario 4: provider is google');
}

// ── Scenario 5: Follow translation - translation provider is AI but unconfigured ─────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'follow-translation',
      translateProvider: 'deepseek-empty',
    },
    providers: testProviders,
    translateOn: true,
  });
  ok(!res.valid, 'scenario 5: invalid when translate provider unconfigured');
  eq(
    res.reason,
    'translation-unconfigured',
    'scenario 5: reason is translation-unconfigured',
  );
}

// ── Scenario 6: Follow translation - translation provider is AI and configured ─────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'follow-translation',
      translateProvider: 'deepseek-ready',
    },
    providers: testProviders,
    translateOn: true,
  });
  ok(res.valid, 'scenario 6: valid when translate provider is configured AI');
  eq(res.provider?.id, 'deepseek-ready', 'scenario 6: resolved provider id');
  eq(res.isFollow, true, 'scenario 6: isFollow is true');
}

// ── Scenario 7: Explicitly specified - provider missing (deleted) ─────────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'deleted-provider-id',
    },
    providers: testProviders,
    translateOn: false,
  });
  ok(!res.valid, 'scenario 7: invalid when explicit provider missing');
  eq(res.reason, 'provider-invalid', 'scenario 7: reason is provider-invalid');
  eq(res.isFollow, false, 'scenario 7: isFollow is false');
}

// ── Scenario 8: Explicitly specified - provider exists but is not AI ─────────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'google',
    },
    providers: testProviders,
    translateOn: false,
  });
  ok(!res.valid, 'scenario 8: invalid when explicit provider is non-AI');
  eq(
    res.reason,
    'provider-needs-ai',
    'scenario 8: reason is provider-needs-ai',
  );
}

// ── Scenario 9: Explicitly specified - provider is AI but unconfigured ─────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiSegmentation: true,
      refineProvider: 'deepseek-empty',
    },
    providers: testProviders,
    translateOn: false,
  });
  ok(!res.valid, 'scenario 9: invalid when explicit provider unconfigured');
  eq(
    res.reason,
    'provider-unconfigured',
    'scenario 9: reason is provider-unconfigured',
  );
}

// ── Scenario 10: Explicitly specified - provider is AI and configured ────────────────
{
  const res = validateRefineProviderConfig({
    formData: {
      aiSegmentation: true,
      refineProvider: 'qwen-ready',
    },
    providers: testProviders,
    translateOn: false,
  });
  ok(res.valid, 'scenario 10: valid when explicit provider configured AI');
  eq(res.provider?.id, 'qwen-ready', 'scenario 10: resolved provider id');
  eq(res.isFollow, false, 'scenario 10: isFollow is false');
}

// ── Scenario 11: Error message rendering and interpolation ──────────────────────────────────
{
  const mockT = (key: string, opts?: any) => {
    if (key === 'wizard.refineFeatureCorrection') return 'AI text correction';
    if (key === 'wizard.refineFeatureBoth') return 'AI Semantic segmentation and text correction';
    if (key === 'wizard.blockRefineFollowNeedsAi') {
      return `"${opts.feature}" is enabled, which requires large language model (LLM) support, and the currently selected "${opts.provider}" is a legacy interface that cannot perform this feature`;
    }
    if (key === 'wizard.blockRefineFollowTranslationOff') {
      return `"${opts.feature}" is enabled, but the translation service is not enabled (cannot follow); please enable translation or explicitly specify a refinement provider`;
    }
    return key;
  };
  const mockCommonT = (_key: string, opts?: any) =>
    opts?.defaultValue || opts?.name || '';

  const resNeedsAi = validateRefineProviderConfig({
    formData: {
      aiCorrection: true,
      refineProvider: 'follow-translation',
      translateProvider: 'google',
    },
    providers: testProviders,
    translateOn: true,
  });
  const msgNeedsAi = getRefineValidationErrorMessage(
    resNeedsAi,
    mockT,
    mockCommonT,
  );
  ok(
    msgNeedsAi.includes('AI text correction') &&
      msgNeedsAi.includes('Google Translate'),
    'scenario 11: message names feature and provider',
  );

  const resOff = validateRefineProviderConfig({
    formData: {
      aiSegmentation: true,
      aiCorrection: true,
      refineProvider: 'follow-translation',
    },
    providers: testProviders,
    translateOn: false,
  });
  const msgOff = getRefineValidationErrorMessage(resOff, mockT, mockCommonT);
  ok(
    msgOff.includes('AI Semantic segmentation and text correction') &&
      msgOff.includes('translation service is not enabled'),
    'scenario 11: message names both features and translation off',
  );
}

console.log(`\nrefine validation units: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
