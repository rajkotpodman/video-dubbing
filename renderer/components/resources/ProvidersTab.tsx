import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigationGuard } from '../../context/NavigationGuardContext';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Panel, PanelHeader } from '@/components/ui/panel';
import TranslationOverviewPanel from '@/components/resources/TranslationOverviewPanel';
import {
  Plus,
  Trash2,
  Plug,
  Search,
  FlaskConical,
  X,
  LayoutGrid,
  Loader2,
  ChevronDown,
  ChevronLeft,
  Pencil,
  Check,
} from 'lucide-react';
import { ProviderForm } from '@/components/ProviderForm';
import ProviderFallbackEditor from '@/components/ProviderFallbackEditor';
import {
  Provider,
  PROVIDER_TYPES,
  CONFIG_TEMPLATES,
  defaultUserPrompt,
  defaultSystemPrompt,
  DEFAULT_AI_BATCH_SIZE,
  DEFAULT_AI_BATCH_CONCURRENCY,
  STRUCTURED_OUTPUT_MODES,
  StructuredOutputMode,
  cloneProviderForFallback,
  isProviderCredentialField,
  nextProviderInstanceName,
} from '../../../types';
import { cn } from 'lib/utils';
import {
  isProviderConfigured,
  isFallbackProviderInstance,
} from 'lib/providerUtils';
import {
  formatProviderError,
  LAST_PROVIDER_STORAGE_KEY,
  resolveSelectedProviderId,
  sortProvidersCustomFirst,
  syncTranslateProviderToUserConfig,
} from 'lib/providerPanelUtils';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { toast } from 'sonner';
import { useConfirmOrUndo } from 'hooks/useConfirmOrUndo';
import useProviderPersistence from '../../hooks/useProviderPersistence';
import ProviderPersistenceStatus from './ProviderPersistenceStatus';
import useLocalStorageState from 'hooks/useLocalStorageState';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';

/** Brand logo uniformly placed on a white rounded bottom, Ensure that it is clearly visible in both dark mode and selected state */
function ProviderIcon({
  iconImg,
  icon,
  size = 'sm',
}: {
  iconImg?: string;
  icon?: string;
  size?: 'sm' | 'lg';
}) {
  const isCustom = !iconImg && icon === '🔌';
  return (
    <span
      className={cn(
        'flex flex-shrink-0 items-center justify-center bg-white ring-1 ring-black/[0.08] dark:ring-white/20',
        size === 'sm' ? 'h-6 w-6 rounded-md' : 'h-9 w-9 rounded-lg',
      )}
    >
      {iconImg ? (
        <img
          src={iconImg}
          alt=""
          className={cn(
            'object-contain',
            size === 'sm' ? 'h-4 w-4' : 'h-6 w-6',
          )}
        />
      ) : isCustom ? (
        <Plug
          className={cn(
            'text-zinc-500',
            size === 'sm' ? 'h-3.5 w-3.5' : 'h-5 w-5',
          )}
        />
      ) : (
        <span
          className={cn('leading-none', size === 'sm' ? 'text-sm' : 'text-xl')}
        >
          {icon}
        </span>
      )}
    </span>
  );
}

const TEST_LANGS = { source: 'en', target: 'zh' } as const;

type TestResult = {
  providerId: string;
  status: 'success' | 'error';
  translation?: string;
  error?: string;
  elapsedMs?: number;
  model?: string;
  source: string;
  target: string;
  /** switches to a structured output mode after successful automatic detection */
  autoSwitchedMode?: StructuredOutputMode;
  /** the system automatically detects all structured output modes, but still fails */
  triedAllModes?: boolean;
  /**
   * Thinking status logo (openspec: ai-thinking-mode-control D7):
   * The value will be non-zero only when the switch is off and the main process returned a conclusion.——
   * 'disabled' = Thoughts are closed; 'active' = Can't turn off thinking (Model limitations)
   */
  thinkingStatus?: 'disabled' | 'active';
};

/** Display name for structured output schema (with structuredOutputTips Consistent wording) */
const STRUCTURED_OUTPUT_LABELS: Record<StructuredOutputMode, string> = {
  disabled: 'Disabled',
  json_object: 'JSON Object',
  json_schema: 'JSON Schema',
};

/**
 * Authentication/network error: Changing structured output parameters is meaningless, Skip automatic detection to avoid wasted calls.
 */
function isDetectSkippableError(error: unknown): boolean {
  const raw = (
    error instanceof Error ? error.message : String(error ?? '')
  ).toLowerCase();
  return [
    '401',
    '403',
    'unauthorized',
    'forbidden',
    'api key',
    'apikey',
    'invalid credentials',
    'missingkeyorsecret',
    'quota',
    'insufficient',
    'enotfound',
    'econnrefused',
    'econnreset',
    'eai_again',
    'etimedout',
    'timeout',
    'timed out',
    'connection error',
    'network error',
    'socket hang up',
    'fetch failed',
    'Incomplete configuration',
  ].some((keyword) => raw.includes(keyword));
}

/** "Overview" Sentinel value: lastSelectedId Landing overview view when memorizing it (with engine/The dubbing service page has consistent dynamic lines) */
const OVERVIEW_ID = '__overview__';

const ProvidersTab: React.FC = () => {
  const { t } = useTranslation('translateControl');
  const { t: commonT } = useTranslation('common');
  const confirmOrUndo = useConfirmOrUndo();
  const [removeTarget, setRemoveTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const persistence = useProviderPersistence<Provider>('Translation');
  const providers = sortProvidersCustomFirst(persistence.providers);
  const [showPassword, setShowPassword] = useState<Record<string, boolean>>({});
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState('');
  const [selectionDirty, setSelectionDirty] = useState(false);
  const [defaultProviderId, setDefaultProviderId] = useState<string | null>(
    null,
  );
  useEffect(() => {
    let disposed = false;
    const loadDefault = () => {
      if (!window?.ipc?.invoke) return;
      window.ipc
        .invoke('getUserConfig')
        .then((config) => {
          if (!disposed)
            setDefaultProviderId(config?.translateProvider || null);
        })
        .catch(() => {});
    };
    void loadDefault();
    window.addEventListener('focus', loadDefault);
    return () => {
      disposed = true;
      window.removeEventListener('focus', loadDefault);
    };
  }, []);
  const pendingSelection = useRef<string | null>(null);
  const selectionEpoch = useRef(0);
  useEffect(
    () => () => {
      selectionEpoch.current++;
      pendingSelection.current = null;
    },
    [],
  );
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [newProviderName, setNewProviderName] = useState('');
  const [newProviderApiUrl, setNewProviderApiUrl] = useState('');
  useNavigationGuard('translation-provider-create', {
    isDirty: Boolean(newProviderName || newProviderApiUrl),
    onDiscard: () => {
      setNewProviderName('');
      setNewProviderApiUrl('');
    },
  });
  const [providerQuery, setProviderQuery] = useState('');
  const [showConfiguredOnly, setShowConfiguredOnly] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useLocalStorageState<
    Record<string, boolean>
  >('providersGroupCollapsed', {}, (v) => v !== null && typeof v === 'object');
  const [autoFocusField, setAutoFocusField] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [mobileShowPanel, setMobileShowPanel] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const panelScrollRef = useRef<HTMLDivElement>(null);
  const [lastSelectedId, setLastSelectedId] = useLocalStorageState<string>(
    LAST_PROVIDER_STORAGE_KEY,
    '',
    (v) => typeof v === 'string',
  );

  const resolveSelectedProvider = useCallback(
    (list: Provider[], preferredId?: string | null) =>
      resolveSelectedProviderId(
        list,
        preferredId ?? (lastSelectedId || undefined),
      ),
    [lastSelectedId],
  );

  useEffect(() => {
    if (
      persistence.loaded &&
      lastSelectedId &&
      lastSelectedId !== OVERVIEW_ID &&
      !providers.some((provider) => provider.id === lastSelectedId)
    ) {
      setSelectedProvider(null);
      setLastSelectedId(OVERVIEW_ID);
      return;
    }
    if (
      !lastSelectedId ||
      lastSelectedId === OVERVIEW_ID ||
      providers.length === 0
    ) {
      return;
    }
    if (
      providers.some((p) => p.id === lastSelectedId) &&
      selectedProvider !== lastSelectedId
    ) {
      setSelectedProvider(lastSelectedId);
    }
  }, [
    lastSelectedId,
    providers,
    selectedProvider,
    persistence.loaded,
    setLastSelectedId,
  ]);

  /** Return to overview view (First item in left column) */
  const goOverview = () => {
    setSelectedProvider(null);
    setLastSelectedId(OVERVIEW_ID);
    setTestResult(null);
    setIsRenaming(false);
    setMobileShowPanel(true);
  };

  const persistNow = (next: Provider[]) => persistence.change(next, 0);

  const saveSelection = async () => {
    const providerId = pendingSelection.current;
    if (!providerId) return true;
    const token = selectionEpoch.current;
    try {
      if (!(await persistence.save()))
        throw new Error('PROVIDER_LIST_NOT_SAVED');
      if (token !== selectionEpoch.current) return false;
      await syncTranslateProviderToUserConfig(providerId);
      if (token !== selectionEpoch.current) return false;
      setDefaultProviderId(providerId);
      pendingSelection.current = null;
      setSelectionDirty(false);
      setSelectionError('');
      return true;
    } catch (cause) {
      if (token === selectionEpoch.current)
        setSelectionError(
          cause instanceof Error ? cause.message : String(cause),
        );
      return false;
    }
  };
  useNavigationGuard('provider-default-selection', {
    isDirty: selectionDirty,
    getIsDirty: () => pendingSelection.current !== null,
    onSave: saveSelection,
    onDiscard: () => {
      selectionEpoch.current++;
      pendingSelection.current = null;
      setSelectionDirty(false);
      setSelectionError('');
    },
  });

  const selectProvider = (providerId: string) => {
    setSelectedProvider(providerId);
    setLastSelectedId(providerId);
    setTestResult(null);
    setIsRenaming(false);
    setMobileShowPanel(true);
  };

  const makeDefault = (providerId: string) => {
    if (!isFallbackProviderInstance(providers, providerId)) {
      selectionEpoch.current++;
      pendingSelection.current = providerId;
      setSelectionDirty(true);
      setSelectionError('');
      void saveSelection();
    }
  };

  const handleInputChange = (
    key: string,
    value: string | boolean | number | string[],
  ) => {
    persistence.change((current) =>
      current.map((provider) =>
        provider.id === selectedProvider
          ? { ...provider, [key]: value }
          : provider,
      ),
    );
  };

  const handleRenameSave = () => {
    const name = renameDraft.trim();
    if (!name || !selectedProvider) return;
    persistence.commitDraft(`${selectedProvider}:name`);
    setIsRenaming(false);
  };

  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [key]: !prev?.[key],
    }));
  };

  const togglePasswordVisibility = (key: string) => {
    setShowPassword((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const getCurrentProvider = () => {
    return providers.find((p) => p.id === selectedProvider);
  };

  const isConfiguredById = (providerId: string) =>
    isProviderConfigured(providers.find((p) => p.id === providerId));

  const getCurrentProviderType = () => {
    const provider = providers.find((p) => p.id === selectedProvider);
    const providerType = PROVIDER_TYPES.find(
      (t) => t.id === (provider?.type || selectedProvider),
    );

    // If it is a custom service provider, Use configuration templates
    if (provider?.type === 'openai') {
      return {
        ...CONFIG_TEMPLATES.openai,
        name: provider.name,
        icon: '🔌',
      };
    }

    return providerType;
  };

  const handleAddFallbackProvider = () => {
    const current = getCurrentProvider();
    const type = getCurrentProviderType();
    if (!current || !type) return;

    const sameTypeProviders = providers.filter(
      (provider) => provider.type === current.type,
    );
    const clone = cloneProviderForFallback(current, type);
    const baseName =
      current.type === 'openai' ? current.name : typeDisplayName(type);
    clone.name = nextProviderInstanceName(
      sameTypeProviders.map((provider) => ({
        name:
          provider.type !== 'openai' && provider.id === provider.type
            ? typeDisplayName(type)
            : provider.name,
      })),
      baseName,
      t('fallbackProviderNameSuffix'),
    );

    const currentFallbackIds = Array.isArray(current.fallbackProviderIds)
      ? current.fallbackProviderIds
      : [];
    const updatedProviders = sortProvidersCustomFirst([
      clone,
      ...providers.map((provider) =>
        provider.id === current.id
          ? {
              ...provider,
              fallbackProviderIds: [...currentFallbackIds, clone.id],
            }
          : provider,
      ),
    ]);
    persistNow(updatedProviders);
    selectProvider(clone.id);
    setAutoFocusField(
      type.fields.find((field) => isProviderCredentialField(field.key))?.key ??
        null,
    );
  };

  const handleAddProvider = () => {
    if (!newProviderName.trim()) return;

    const newProviderData: Provider = {
      id: `openai_${Date.now()}`,
      name: newProviderName.trim(),
      type: 'openai',
      apiUrl: newProviderApiUrl.trim(),
      apiKey: '',
      modelName: '',
      isAi: true,
      prompt: defaultUserPrompt,
      useBatchTranslation: false,
      batchSize: DEFAULT_AI_BATCH_SIZE,
      batchConcurrency: DEFAULT_AI_BATCH_CONCURRENCY,
      systemPrompt: defaultSystemPrompt,
      structuredOutput: 'json_object',
    };

    const updatedProviders = sortProvidersCustomFirst([
      newProviderData,
      ...providers,
    ]);
    if (!persistNow(updatedProviders)) return;
    setIsAddDialogOpen(false);
    setNewProviderName('');
    setNewProviderApiUrl('');
    selectProvider(newProviderData.id);
    setAutoFocusField(newProviderApiUrl.trim() ? 'apiKey' : 'apiUrl');
  };

  const handleRemoveProvider = async (providerId: string) => {
    persistence.stageDraft(`${providerId}:name`, '', (current) => current);
    const prevProviders = providers;
    const prevSelected = selectedProvider;
    const removed = providers.find((p) => p.id === providerId);
    const updatedProviders = providers
      .filter((p) => p.id !== providerId)
      .map((provider) => {
        if (!Array.isArray(provider.fallbackProviderIds)) return provider;
        const fallbackProviderIds = provider.fallbackProviderIds.filter(
          (id) => id !== providerId,
        );
        return fallbackProviderIds.length ===
          provider.fallbackProviderIds.length
          ? provider
          : { ...provider, fallbackProviderIds };
      });
    persistNow(updatedProviders);
    // Delete the currently selected item: Fall back to the first still existing provider
    if (pendingSelection.current === providerId) {
      selectionEpoch.current++;
      pendingSelection.current = null;
      setSelectionDirty(false);
      setSelectionError('');
    }
    if (selectedProvider === providerId) {
      const next = resolveSelectedProvider(updatedProviders);
      setSelectedProvider(next);
      if (next) setLastSelectedId(next);
    }
    const version = selectionEpoch.current;
    if (!(await persistence.save()) || version !== selectionEpoch.current)
      return;
    confirmOrUndo(
      t('providerRemoved', { name: removed?.name ?? providerId }) ||
        `Service provider deleted "${removed?.name ?? providerId}"`,
      () => {
        if (version !== selectionEpoch.current || !removed) return;
        persistence.change((current) => {
          if (current.some((provider) => provider.id === providerId))
            return current;
          return [
            ...current.map((provider) => {
              const previous = prevProviders.find(
                (entry) => entry.id === provider.id,
              );
              if (!previous?.fallbackProviderIds?.includes(providerId))
                return provider;
              return {
                ...provider,
                fallbackProviderIds: Array.from(
                  new Set([
                    ...(provider.fallbackProviderIds || []),
                    providerId,
                  ]),
                ),
              };
            }),
            removed,
          ];
        }, 0);
        setSelectedProvider(prevSelected);
        if (prevSelected) setLastSelectedId(prevSelected);
      },
    );
  };

  const [isTestLoading, setIsTestLoading] = useState(false);
  const testEpoch = useRef(0);
  const testedProvider = providers.find(
    (provider) => provider.id === selectedProvider,
  );
  const testIdentity = JSON.stringify(testedProvider);
  const currentTestIdentity = useRef(testIdentity);
  currentTestIdentity.current = testIdentity;
  useEffect(() => {
    testEpoch.current++;
    setIsTestLoading(false);
    setDetectingMode(null);
    setTestResult(null);
    return () => {
      testEpoch.current++;
    };
  }, [testIdentity]);
  // Automatic detection in progress: Structured output patterns currently being attempted
  const [detectingMode, setDetectingMode] =
    useState<StructuredOutputMode | null>(null);

  const handleTestTranslation = async () => {
    if (isTestLoading) return;
    const currentProvider = getCurrentProvider();
    if (!currentProvider) return;
    const token = ++testEpoch.current;
    const identity = currentTestIdentity.current;
    const current = () =>
      token === testEpoch.current && identity === currentTestIdentity.current;

    const { source, target } = TEST_LANGS;
    if (!isProviderConfigured(currentProvider)) {
      setTestResult({
        providerId: currentProvider.id,
        status: 'error',
        error: t('testNeedsConfig'),
        source,
        target,
      });
      return;
    }

    // Structured output field definition (only AI The service provider has): Automatic detection is enabled only if
    const structuredOutputField = getCurrentProviderType()?.fields?.find(
      (f) => f.key === 'structuredOutput',
    );

    const invokeTest = (provider: Provider) => {
      if (!window?.ipc?.invoke) {
        return Promise.reject(new Error('IPC is not available in browser mode'));
      }
      return window.ipc.invoke('testTranslation', {
        provider,
        sourceLanguage: source,
        targetLanguage: target,
      });
    };

    const buildSuccessResult = (
      result: any,
      startedAt: number,
      autoSwitchedMode?: StructuredOutputMode,
    ): TestResult => {
      const translation =
        typeof result === 'string' ? result : result.translation;
      const analysis = typeof result === 'object' ? result.analysis : null;
      // think logo only on "switch is off + The main process gives a decision" time display (design D7);
      // When the switch is on, it means that the user actively lets go and thinks., No feedback required
      const thinkingDisabledByUser = currentProvider.enableThinking !== true;
      const thinkingStatus =
        thinkingDisabledByUser &&
        typeof analysis?.thinking_enabled === 'boolean'
          ? analysis.thinking_enabled
            ? ('active' as const)
            : ('disabled' as const)
          : undefined;
      return {
        providerId: currentProvider.id,
        status: 'success',
        translation,
        elapsedMs: analysis?.response_time_ms ?? Date.now() - startedAt,
        model: analysis?.model_name || currentProvider.modelName,
        source,
        target,
        autoSwitchedMode,
        thinkingStatus,
      };
    };

    setIsTestLoading(true);
    setDetectingMode(null);
    panelScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    const startedAt = Date.now();
    try {
      // Test in strict mode when there are structured output fields (Disable silent downgrade of main process),
      // This can detect the real available patterns and write them back to the configuration.
      const result = await invokeTest(
        structuredOutputField
          ? { ...currentProvider, strictStructuredOutput: true }
          : currentProvider,
      );
      if (!current()) return;
      setTestResult(buildSuccessResult(result, startedAt));
      toast.success(t('testSuccess'));
    } catch (error) {
      if (!current()) return;
      // automatic detection: Try the remaining structured output modes in sequence, Find available items and save them
      if (structuredOutputField && !isDetectSkippableError(error)) {
        const currentMode: StructuredOutputMode =
          currentProvider.structuredOutput &&
          (STRUCTURED_OUTPUT_MODES as string[]).includes(
            currentProvider.structuredOutput,
          )
            ? currentProvider.structuredOutput
            : currentProvider.useJsonMode === false
              ? 'disabled'
              : (structuredOutputField.defaultValue as StructuredOutputMode) ||
                'json_object';
        const candidates = STRUCTURED_OUTPUT_MODES.filter(
          (mode) => mode !== currentMode,
        );

        for (const mode of candidates) {
          setDetectingMode(mode);
          const retryStartedAt = Date.now();
          try {
            const result = await invokeTest({
              ...currentProvider,
              structuredOutput: mode,
              strictStructuredOutput: true,
            });
            if (!current()) return;
            // Detection successful: Automatically write back configuration (Follow the existing edit save link)
            handleInputChange('structuredOutput', mode);
            setTestResult(buildSuccessResult(result, retryStartedAt, mode));
            toast.success(
              t('autoDetectSwitched', {
                mode: STRUCTURED_OUTPUT_LABELS[mode],
              }),
            );
            return;
          } catch (retryError) {
            if (!current()) return;
            if (isDetectSkippableError(retryError)) {
              error = retryError;
              break;
            }
            // This mode doesn’t work either, Continue to the next one
          }
        }
      }

      setTestResult({
        providerId: currentProvider.id,
        status: 'error',
        error: formatProviderError(error, t),
        source,
        target,
        triedAllModes:
          !!structuredOutputField && !isDetectSkippableError(error),
      });
    } finally {
      if (current()) {
        setIsTestLoading(false);
        setDetectingMode(null);
      }
    }
  };

  const currentProviderConfigured = selectedProvider
    ? isConfiguredById(selectedProvider)
    : false;

  const langName = (code: string) =>
    commonT(`language.${code}`, { defaultValue: code });

  const typeDisplayName = (type: { name: string }) =>
    commonT(`provider.${type.name}`, { defaultValue: type.name });

  const trimmedQuery = providerQuery.trim().toLowerCase();
  const matchesQuery = (displayName: string, rawName?: string) =>
    !trimmedQuery ||
    displayName.toLowerCase().includes(trimmedQuery) ||
    (rawName ?? '').toLowerCase().includes(trimmedQuery);

  const currentProvider = getCurrentProvider();
  const isCustomSelected = currentProvider?.type === 'openai';
  const isAdditionalInstance = Boolean(
    currentProvider && currentProvider.id !== currentProvider.type,
  );
  const canRenameSelected = isCustomSelected || isAdditionalInstance;
  const supportsFallback = Boolean(
    currentProvider &&
      getCurrentProviderType()?.fields?.some((field) =>
        isProviderCredentialField(field.key),
      ),
  );

  const additionalBuiltinProviders = providers.filter((provider) => {
    if (provider.type === 'openai' || provider.id === provider.type)
      return false;
    return PROVIDER_TYPES.some(
      (type) => type.isBuiltin && type.id === provider.type,
    );
  });

  const visibleAdditionalBuiltinProviders = additionalBuiltinProviders.filter(
    (provider) =>
      matchesQuery(provider.name, provider.type) &&
      (!showConfiguredOnly || isConfiguredById(provider.id)),
  );

  const groupSections = (
    [
      { key: 'free', titleKey: 'groupFree' },
      { key: 'ai', titleKey: 'groupAi' },
      { key: 'mt', titleKey: 'groupMt' },
    ] as const
  ).map((section) => ({
    ...section,
    items: PROVIDER_TYPES.filter(
      (pt) =>
        pt.isBuiltin &&
        (pt.group ?? 'mt') === section.key &&
        matchesQuery(typeDisplayName(pt), pt.name) &&
        (!showConfiguredOnly || isConfiguredById(pt.id)),
    ),
  }));

  const customProviders = providers.filter((p) => p.type === 'openai');

  const visibleCustomProviders = customProviders.filter(
    (p) =>
      matchesQuery(p.name) && (!showConfiguredOnly || isConfiguredById(p.id)),
  );

  // Overview of three sets of statistics: free/ai/mt Configured count and first entry for each group (supply "View" Jump)
  const overviewGroups = (['free', 'ai', 'mt'] as const).map((key) => {
    const items = PROVIDER_TYPES.filter(
      (pt) => pt.isBuiltin && (pt.group ?? 'mt') === key,
    );
    return {
      key,
      configured: items.filter((pt) => isConfiguredById(pt.id)).length,
      total: items.length,
      firstId:
        items.find((pt) => isConfiguredById(pt.id))?.id ?? items[0]?.id ?? null,
    };
  });

  const nothingMatched =
    trimmedQuery &&
    groupSections.every((s) => s.items.length === 0) &&
    visibleCustomProviders.length === 0 &&
    visibleAdditionalBuiltinProviders.length === 0;

  const panelTitle = () => {
    const provider = getCurrentProvider();
    const type = getCurrentProviderType();
    if (canRenameSelected && provider) return provider.name;
    if (!type) return '';
    return commonT(`provider.${type.name}`, { defaultValue: type.name });
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <ProviderPersistenceStatus state={persistence} />
      {selectionError && (
        <div
          role="alert"
          className="shrink-0 bg-destructive/10 p-3 text-sm space-y-2"
        >
          <p>{commonT('providerPersistence.saveFailed')}</p>
          <details>
            <summary>{commonT('saveState.details')}</summary>
            <p className="break-all">{selectionError}</p>
          </details>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void saveSelection()}
          >
            {commonT('saveState.retry')}
          </Button>
        </div>
      )}
      {persistence.loaded && (
        <div className="grid flex-1 min-h-0 grid-cols-1 gap-2.5 overflow-hidden lg:grid-cols-[248px_minmax(0,1fr)]">
          {/* Service provider list on the left */}
          <Panel
            className={cn(
              'min-h-0 overflow-hidden',
              mobileShowPanel && 'hidden lg:flex',
            )}
          >
            <PanelHeader
              title={t('providerListTitle')}
              actions={
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  aria-label={t('addCustomProvider')}
                  title={t('addCustomProviderHint')}
                  onClick={() => setIsAddDialogOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              }
            />

            {/* Search + Filtering configured */}
            <div className="flex flex-none flex-col gap-1.5 border-b border-border p-2">
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <Input
                  value={providerQuery}
                  onChange={(e) => setProviderQuery(e.target.value)}
                  placeholder={t('providerSearchPlaceholder')}
                  className="h-7 pl-8 text-xs"
                />
              </div>
              <div className="flex items-center justify-between gap-2 px-0.5">
                <label
                  htmlFor="show-configured-only"
                  className="cursor-pointer select-none text-xs text-muted-foreground"
                >
                  {t('showConfiguredOnly')}
                </label>
                <Switch
                  id="show-configured-only"
                  checked={showConfiguredOnly}
                  onCheckedChange={setShowConfiguredOnly}
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-1.5">
              {/* Overview first item: Unified floor-to-ceiling view of three configuration pages */}
              <button
                type="button"
                aria-current={!selectedProvider ? 'true' : undefined}
                onClick={goOverview}
                className={cn(
                  'relative flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[13px] transition-colors',
                  !selectedProvider
                    ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-2 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                    : 'text-foreground hover:bg-accent',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-6 flex-none items-center justify-center rounded-md',
                    !selectedProvider
                      ? 'bg-primary/15 text-primary'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{t('overview.name')}</span>
                  <span className="truncate text-[11px] font-normal text-muted-foreground">
                    {t('overview.subtitle')}
                  </span>
                </span>
              </button>
              {/* Custom service provider (pin to top: User-added ones are generally commonly used) */}
              {visibleCustomProviders.length > 0 && (
                <>
                  <div className="label-caps px-2 pb-1 pt-2.5">
                    {t('customProviders')}
                  </div>
                  {visibleCustomProviders.map((provider) => (
                    <div
                      key={provider.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => selectProvider(provider.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectProvider(provider.id);
                        }
                      }}
                      className={cn(
                        'group relative flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        selectedProvider === provider.id
                          ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-1.5 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                          : 'hover:bg-accent',
                      )}
                    >
                      <div className="flex items-center space-x-2 min-w-0 flex-1">
                        <ProviderIcon icon="🔌" />
                        <span className="truncate" title={provider.name}>
                          {provider.name}
                        </span>
                      </div>
                      {isConfiguredById(provider.id) && (
                        <Badge
                          variant="outline"
                          className="mr-1 flex-shrink-0 border-success/40 px-1.5 py-0 text-[10px] text-success"
                        >
                          {t('configured')}
                        </Badge>
                      )}
                      <button
                        type="button"
                        aria-label={t('removeProviderAria', {
                          name: provider.name,
                        })}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded flex-shrink-0 ml-2 cursor-pointer"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRemoveTarget({
                            id: provider.id,
                            name: provider.name,
                          });
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </>
              )}

              {visibleAdditionalBuiltinProviders.length > 0 && (
                <>
                  <div className="label-caps px-2 pb-1 pt-2.5">
                    {t('fallbackInstances')}
                  </div>
                  {visibleAdditionalBuiltinProviders.map((provider) => {
                    const type = PROVIDER_TYPES.find(
                      (candidate) => candidate.id === provider.type,
                    );
                    return (
                      <div
                        key={provider.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => selectProvider(provider.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            selectProvider(provider.id);
                          }
                        }}
                        className={cn(
                          'group relative flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                          selectedProvider === provider.id
                            ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-1.5 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                            : 'hover:bg-accent',
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-center space-x-2">
                          <ProviderIcon
                            iconImg={type?.iconImg}
                            icon={type?.icon}
                          />
                          <span className="truncate" title={provider.name}>
                            {provider.name}
                          </span>
                        </div>
                        {isConfiguredById(provider.id) && (
                          <Badge
                            variant="outline"
                            className="mr-1 flex-shrink-0 border-success/40 px-1.5 py-0 text-[10px] text-success"
                          >
                            {t('configured')}
                          </Badge>
                        )}
                        <button
                          type="button"
                          aria-label={t('removeProviderAria', {
                            name: provider.name,
                          })}
                          className="ml-2 flex-shrink-0 cursor-pointer rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRemoveTarget({
                              id: provider.id,
                              name: provider.name,
                            });
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  })}
                </>
              )}

              {/* three grouping segments (Foldable) */}
              {groupSections.map(
                (section) =>
                  section.items.length > 0 && (
                    <Collapsible
                      key={section.key}
                      open={!collapsedGroups[section.key]}
                      onOpenChange={() => toggleGroupCollapsed(section.key)}
                    >
                      <CollapsibleTrigger className="flex w-full items-center justify-between px-2 pb-1 pt-2.5 text-muted-foreground hover:text-foreground">
                        <span className="label-caps">
                          {t(section.titleKey)}
                        </span>
                        <ChevronDown
                          className={cn(
                            'h-3.5 w-3.5 transition-transform',
                            collapsedGroups[section.key] && '-rotate-90',
                          )}
                        />
                      </CollapsibleTrigger>
                      <CollapsibleContent className="space-y-0.5">
                        {section.items.map((type) => (
                          <button
                            key={type.id}
                            onClick={() => selectProvider(type.id)}
                            className={cn(
                              'relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                              selectedProvider === type.id
                                ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-1.5 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                                : 'hover:bg-accent',
                            )}
                          >
                            <ProviderIcon
                              iconImg={type.iconImg}
                              icon={type.icon}
                            />
                            <span
                              className="min-w-0 flex-1 truncate"
                              title={typeDisplayName(type)}
                            >
                              {typeDisplayName(type)}
                            </span>
                            {isConfiguredById(type.id) && (
                              <Badge
                                variant="outline"
                                className="ml-auto flex-shrink-0 border-success/40 px-1.5 py-0 text-[10px] text-success"
                              >
                                {t('configured')}
                              </Badge>
                            )}
                          </button>
                        ))}
                      </CollapsibleContent>
                    </Collapsible>
                  ),
              )}

              {/* No match */}
              {nothingMatched && (
                <p className="px-1 py-2 text-xs text-muted-foreground">
                  {t('noProviderMatch')}
                </p>
              )}
            </div>
          </Panel>

          {/* right side: Overview / Service provider configuration panel */}
          <Panel
            className={cn(
              'min-h-0 overflow-hidden',
              !mobileShowPanel && 'hidden lg:flex',
            )}
          >
            {!selectedProvider && (
              <>
                <div className="flex flex-none items-center gap-2 border-b border-border px-3 py-2.5">
                  <div className="min-w-0">
                    <h2 className="text-[15px] font-semibold leading-tight">
                      {t('overview.name')}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      {t('overview.subtitle')}
                    </p>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-3">
                  <TranslationOverviewPanel
                    groups={overviewGroups}
                    freeReady={isConfiguredById('autoFree')}
                    aiReady={
                      isConfiguredById('Gemini') ||
                      isConfiguredById('groq') ||
                      isConfiguredById('openrouter') ||
                      isConfiguredById('githubModels') ||
                      isConfiguredById('cerebras') ||
                      isConfiguredById('mistral') ||
                      isConfiguredById('azureopenai')
                    }
                    customCount={customProviders.length}
                    onSelectProvider={selectProvider}
                    onAddCustom={() => setIsAddDialogOpen(true)}
                  />
                </div>
              </>
            )}
            {selectedProvider && getCurrentProviderType() && (
              <div
                ref={panelScrollRef}
                className="min-h-0 flex-1 overflow-y-auto"
              >
                <div className="sticky top-0 z-10 border-b bg-card px-3 py-2.5 shadow-sm space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="lg:hidden shrink-0"
                        onClick={() => setMobileShowPanel(false)}
                        aria-label={t('backToList')}
                      >
                        <ChevronLeft className="h-5 w-5" />
                      </Button>
                      <h1 className="flex min-w-0 items-center space-x-2 text-[15px] font-semibold">
                        <ProviderIcon
                          iconImg={getCurrentProviderType()?.iconImg}
                          icon={getCurrentProviderType()?.icon}
                          size="lg"
                        />
                        {isRenaming && canRenameSelected ? (
                          <Input
                            value={renameDraft}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setRenameDraft(raw);
                              const providerId = selectedProvider;
                              persistence.stageDraft(
                                `${providerId}:name`,
                                raw,
                                (current) => {
                                  if (!raw.trim())
                                    throw new Error('INVALID_PROVIDER_NAME');
                                  if (
                                    !current.some(
                                      (provider) => provider.id === providerId,
                                    )
                                  )
                                    throw new Error(
                                      'PROVIDER_DRAFT_TARGET_MISSING',
                                    );
                                  return current.map((provider) =>
                                    provider.id === providerId
                                      ? { ...provider, name: raw.trim() }
                                      : provider,
                                  );
                                },
                                true,
                              );
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleRenameSave();
                              if (e.key === 'Escape') {
                                persistence.stageDraft(
                                  `${selectedProvider}:name`,
                                  '',
                                  (current) => current,
                                );
                                setIsRenaming(false);
                              }
                            }}
                            className="h-9 max-w-[200px]"
                            autoFocus
                          />
                        ) : (
                          <span className="truncate">{panelTitle()}</span>
                        )}
                        {canRenameSelected && !isRenaming && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0"
                            onClick={() => {
                              setRenameDraft(
                                persistence.getDraft(
                                  `${selectedProvider}:name`,
                                ) ||
                                  getCurrentProvider()?.name ||
                                  '',
                              );
                              setIsRenaming(true);
                            }}
                            aria-label={t('renameProvider')}
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>
                        )}
                        {isRenaming && canRenameSelected && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0"
                            onClick={handleRenameSave}
                            aria-label={t('saveRename')}
                          >
                            <Check className="h-4 w-4" />
                          </Button>
                        )}
                      </h1>
                    </div>
                    {!isFallbackProviderInstance(
                      providers,
                      selectedProvider,
                    ) && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={
                          selectionDirty ||
                          !currentProviderConfigured ||
                          defaultProviderId === selectedProvider
                        }
                        onClick={() => makeDefault(selectedProvider)}
                      >
                        {defaultProviderId === selectedProvider
                          ? t('currentDefault')
                          : t('setAsDefault')}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      className="gap-1.5 shrink-0"
                      onClick={handleTestTranslation}
                      disabled={isTestLoading || !currentProviderConfigured}
                    >
                      <FlaskConical className="h-4 w-4" />
                      {isTestLoading ? t('testing') : t('testTranslation')}
                    </Button>
                  </div>

                  {!currentProviderConfigured && (
                    <p className="text-xs text-muted-foreground">
                      {t('testNeedsConfig')}
                    </p>
                  )}

                  {isTestLoading && (
                    <div className="flex items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                      {detectingMode
                        ? t('autoDetectTrying', {
                            mode: STRUCTURED_OUTPUT_LABELS[detectingMode],
                          })
                        : t('testing')}
                    </div>
                  )}

                  {!isTestLoading &&
                    testResult &&
                    testResult.providerId === selectedProvider && (
                      <div
                        className={cn(
                          'rounded-md border px-3 py-2.5 space-y-1.5 text-sm',
                          testResult.status === 'success'
                            ? 'border-success/30 bg-success/5'
                            : 'border-destructive/30 bg-destructive/5',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={cn(
                              'font-medium',
                              testResult.status === 'success'
                                ? 'text-success'
                                : 'text-destructive',
                            )}
                          >
                            {testResult.status === 'success'
                              ? t('testSuccess')
                              : t('testFailed')}
                          </span>
                          <span className="text-xs text-muted-foreground whitespace-nowrap">
                            {langName(testResult.source)} →{' '}
                            {langName(testResult.target)}
                            {testResult.elapsedMs != null &&
                              ` · ${(testResult.elapsedMs / 1000).toFixed(2)}s`}
                          </span>
                        </div>
                        {testResult.status === 'success' ? (
                          <>
                            <p className="break-all">
                              {t('translationResult')}: "
                              {testResult.translation}"
                            </p>
                            {testResult.thinkingStatus && (
                              <p
                                className={cn(
                                  'text-xs',
                                  testResult.thinkingStatus === 'disabled'
                                    ? 'text-muted-foreground'
                                    : 'text-amber-600 dark:text-amber-500',
                                )}
                              >
                                {testResult.thinkingStatus === 'disabled'
                                  ? t('testThinkingDisabled')
                                  : t('testThinkingCannotDisable')}
                              </p>
                            )}
                            {testResult.autoSwitchedMode && (
                              <p className="text-xs text-muted-foreground">
                                {t('autoDetectSwitched', {
                                  mode: STRUCTURED_OUTPUT_LABELS[
                                    testResult.autoSwitchedMode
                                  ],
                                })}
                              </p>
                            )}
                            {testResult.model && (
                              <p className="text-xs text-muted-foreground">
                                {t('model')}: {testResult.model}
                              </p>
                            )}
                          </>
                        ) : (
                          <>
                            <p className="break-all text-destructive">
                              {testResult.error}
                            </p>
                            {testResult.triedAllModes && (
                              <p className="text-xs text-muted-foreground">
                                {t('autoDetectAllFailed')}
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    )}
                </div>

                <div className="p-3">
                  <div className="rounded-lg bg-card p-3.5">
                    <ProviderForm
                      fields={getCurrentProviderType()?.fields || []}
                      values={getCurrentProvider() || {}}
                      onChange={handleInputChange}
                      showPassword={showPassword}
                      onTogglePassword={togglePasswordVisibility}
                      providerId={selectedProvider || ''}
                      autoFocusField={autoFocusField}
                    />
                    {supportsFallback && currentProvider && (
                      <ProviderFallbackEditor
                        provider={currentProvider}
                        providers={providers}
                        onChange={(ids) =>
                          handleInputChange('fallbackProviderIds', ids)
                        }
                        onSelectProvider={(id) => selectProvider(id)}
                        onAddFallback={handleAddFallbackProvider}
                      />
                    )}
                  </div>
                </div>
              </div>
            )}
          </Panel>

          {/* Add service provider dialog box */}
          <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
            <DialogContent className="sm:max-w-[400px]">
              <DialogHeader>
                <DialogTitle>{t('addCustomProvider')}</DialogTitle>
                <DialogDescription>
                  {t('addCustomProviderDesc')}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4 py-4">
                <div className="space-y-2">
                  <label
                    htmlFor="new-provider-name"
                    className="text-sm font-medium"
                  >
                    {t('providerName')}
                    <span className="text-destructive">*</span>
                  </label>
                  <Input
                    id="new-provider-name"
                    value={newProviderName}
                    onChange={(e) => setNewProviderName(e.target.value)}
                    placeholder={t('enterProviderName')}
                  />
                </div>
                <div className="space-y-2">
                  <label
                    htmlFor="new-provider-api-url"
                    className="text-sm font-medium"
                  >
                    {t('ApiUrl')}
                  </label>
                  <Input
                    id="new-provider-api-url"
                    value={newProviderApiUrl}
                    onChange={(e) => setNewProviderApiUrl(e.target.value)}
                    placeholder={t('phOpenaiApiUrl')}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  className="gap-1.5"
                  onClick={() => {
                    setIsAddDialogOpen(false);
                    setNewProviderName('');
                    setNewProviderApiUrl('');
                  }}
                >
                  <X className="h-4 w-4" />
                  {t('cancel')}
                </Button>
                <Button
                  onClick={handleAddProvider}
                  disabled={!newProviderName.trim()}
                  className="gap-1.5"
                >
                  <Plus className="h-4 w-4" />
                  {t('add')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <AlertDialog
            open={removeTarget !== null}
            onOpenChange={(open) => {
              if (!open) setRemoveTarget(null);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('confirmRemoveProvider')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('removeProviderConfirmDesc', {
                    name: removeTarget?.name ?? '',
                  })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className="gap-1.5">
                  <X className="h-4 w-4" />
                  {commonT('cancel')}
                </AlertDialogCancel>
                <AlertDialogAction
                  className="gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  onClick={() => {
                    if (removeTarget) handleRemoveProvider(removeTarget.id);
                    setRemoveTarget(null);
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  {commonT('delete')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
    </div>
  );
};

export default ProvidersTab;
