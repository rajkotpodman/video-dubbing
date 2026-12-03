import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'next-i18next';
import {
  Eraser,
  Eye,
  EyeOff,
  FlaskConical,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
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
import { toast } from 'sonner';
import { cn } from 'lib/utils';
import type { ProviderTextDrafts } from '../../../../hooks/useProviderPersistence';
import {
  buildInstanceFromPreset,
  buildCloudViews,
  parseAsrModels,
  type AsrProvider,
  type AsrProviderField,
  type CloudEngineView,
} from '../../../../../types/asrProvider';

interface CloudProviderPanelProps {
  /** The selected cloud item in the left column (Brand singleton / Default slot / Custom instance / Orphan type). */
  view: CloudEngineView;
  /** Update instance fields (debounce persistence, see useAsrProviders). */
  onUpdateField: (
    id: string,
    key: string,
    value: string | number | boolean,
  ) => void;
  /** Lazy materialization example (Default slot zone presetId mark), Return new instance id. */
  onMaterialize: (typeId: string, presetId?: string) => string | null;
  /** Delete instance (Selected view converged by parent after custom entry is deleted). */
  onRemove: (id: string) => void;
  drafts?: ProviderTextDrafts<AsrProvider>;
}

/**
 * Right column configuration panel for a single cloud entry (redesign-engine-panel-layout, Plan Y):
 * one item = a form, Zero instance management concept.
 * - Brand singleton / Default slot: Direct form display, Editing a lazy materialized unique instance for the first time (Default slot
 *   presetId mark); "clear configuration" (With confirmation) Erase credentials and return to unconfigured, Entries reserved.
 * - Custom instance: Direct form display + Can be renamed; "Delete" (With confirmation) Remove entire entry.
 * - Orphan type (Type is offline): List of instance names only + Delete.
 * Field rendering / Model entry / Test connections inherit existing logic.
 */
const CloudProviderPanel: React.FC<CloudProviderPanelProps> = ({
  view,
  onUpdateField,
  onMaterialize,
  onRemove,
  drafts,
}) => {
  const { t } = useTranslation('resources');
  const { t: commonT } = useTranslation('common');

  const { type, kind, preset, instance } = view;

  // Free model label entry "Entering" draft (Enter/delimiter submitted as label, Avoid hand spelling of commas).
  const [localModelDraft, setLocalModelDraft] = useState('');
  const draftKey = `${view.viewId}:models`;
  const modelDraft = drafts ? drafts.getDraft(draftKey) : localModelDraft;
  const [showPassword, setShowPassword] = useState<Record<string, boolean>>({});
  const [removeTarget, setRemoveTarget] = useState<AsrProvider | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    details?: string;
  } | null>(null);
  const operationEpoch = useRef(0);
  const operationIdentity = JSON.stringify([view.viewId, instance]);
  const identityRef = useRef(operationIdentity);
  identityRef.current = operationIdentity;
  useEffect(() => {
    operationEpoch.current++;
    setTesting(false);
    setTestResult(null);
    return () => {
      operationEpoch.current++;
    };
  }, [operationIdentity]);

  // Reset local interaction state when switching items.
  useEffect(() => {
    setLocalModelDraft('');
    setTestResult(null);
    setClearConfirmOpen(false);
  }, [view.viewId]);

  /** The default value displayed when the form is not materialized (typedefault + Default pre-filled). */
  const defaults = useMemo(
    () => buildInstanceFromPreset(type, preset),
    [type, preset],
  );

  /**
   * Field writing unified entrance: Lazy materialization first if there is no instance (Default slot zone presetId) Apply again this time
   * Edit——"Open the panel without leaving the library, It’s only when you start writing that you drop it into the library".
   */
  const handleField = (key: string, value: string | number | boolean) => {
    if (instance) {
      onUpdateField(instance.id, key, value);
      return;
    }
    const id = onMaterialize(type.id, preset?.id);
    if (id) onUpdateField(id, key, value);
  };

  const handleTest = async () => {
    if (testing) return;
    const token = ++operationEpoch.current;
    const identity = identityRef.current;
    const current = () =>
      token === operationEpoch.current && identity === identityRef.current;
    // Unmaterialized items are self-tested using temporary instances with default values. (Credentials are empty → Return needsConfig Tips).
    const target = instance ?? defaults;
    setTesting(true);
    setTestResult(null);
    try {
      // Connectivity self-test runs in the main process (Avoid rendering process CORS), Select authentication endpoint according to service provider type.
      const res = (await window?.ipc?.invoke('testAsrProvider', target)) as {
        ok?: boolean;
        status?: number;
        needsConfig?: boolean;
        detail?: string;
      };
      if (!current()) return;
      if (res?.needsConfig) {
        setTestResult({ ok: false, message: t('cloudAsr.testNeedsConfig') });
      } else if (res?.ok) {
        setTestResult({ ok: true, message: t('cloudAsr.testSuccess') });
        toast.success(t('cloudAsr.testSuccess'));
      } else {
        // Show the server first detail (Such as "missing speech_to_text Permissions"), Otherwise, fallback status code/Universal copywriting.
        const base = res?.status
          ? t('cloudAsr.testFailedStatus', { status: res.status })
          : t('cloudAsr.testFailed');
        setTestResult({
          ok: false,
          message: res?.detail ? `${base} ${res.detail}` : base,
        });
      }
    } catch (cause) {
      if (current())
        setTestResult({
          ok: false,
          message: t('cloudAsr.testFailed'),
          details: cause instanceof Error ? cause.message : String(cause),
        });
    } finally {
      if (current()) setTesting(false);
    }
  };

  /** Current model list: Default value when not materialized (Contains preset pre-filled) show. */
  const currentModels = (): string[] => parseAsrModels(instance ?? defaults);

  const writeModels = (models: string[]) => {
    handleField('models', models.join(', '));
  };

  const setModelDraft = (raw: string) => {
    if (!drafts) return setLocalModelDraft(raw);
    drafts.stageDraft(draftKey, raw, (providers) => {
      const target = buildCloudViews(providers).find(
        (item) => item.viewId === view.viewId,
      );
      if (!target) throw new Error('PROVIDER_DRAFT_TARGET_MISSING');
      const provider = target.instance ?? defaults;
      const models = Array.from(
        new Set([
          ...parseAsrModels(provider),
          ...raw.split(/[,;\\s]+/).filter(Boolean),
        ]),
      );
      const updated = {
        ...provider,
        ...(target.preset ? { presetId: target.preset.id } : {}),
        models: models.join(', '),
      };
      return target.instance
        ? providers.map((entry) => (entry.id === provider.id ? updated : entry))
        : [updated, ...providers];
    });
  };

  /** Split the draft into tags according to delimiters and merge them into the list (Remove the empty and heavy), for carriage return/delimiter/out of focus submission. */
  const commitModelDraft = (raw: string) => {
    if (drafts) {
      setModelDraft(raw);
      drafts.commitDraft(draftKey);
      return;
    }
    const current = currentModels();
    const pieces = raw
      .split(/[,,,;;\s]+/)
      .map((m) => m.trim())
      .filter(Boolean)
      .filter((m) => !current.includes(m));
    if (pieces.length) writeModels([...current, ...pieces]);
    setModelDraft('');
  };

  /**
   * Model list entry (The data still contains standard comma strings, Only enter interactive structures):
   * - single option: fixed model, Read-only display cannot be changed (like a volcano bigmodel);
   * - Much options: checkbox label (Such as Deepgram nova-2/nova-3), no free text;
   * - None options (OpenAI Compatible): Tag entry, Enter/delimiter into label——Put an end to half/Full-width comma spelled by hand.
   */
  const renderModelsField = (field: AsrProviderField) => {
    const models = currentModels();
    const options = field.options ?? [];

    if (options.length === 1) {
      return (
        <Badge variant="secondary" className="font-mono">
          {options[0]}
        </Badge>
      );
    }

    if (options.length > 1) {
      // Not in the historical stock options of id Still showing (Can uncheck cleanup).
      const extras = models.filter((m) => !options.includes(m));
      const all = [...options, ...extras];
      return (
        <div className="flex flex-wrap gap-1.5">
          {all.map((m) => {
            const active = models.includes(m);
            return (
              <button
                type="button"
                key={m}
                aria-pressed={active}
                onClick={() =>
                  writeModels(
                    active
                      ? models.filter((x) => x !== m)
                      : all.filter((x) => x === m || models.includes(x)),
                  )
                }
                className={cn(
                  'rounded-md border px-2 py-1 font-mono text-xs transition-colors',
                  active
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-input text-muted-foreground hover:bg-muted',
                )}
              >
                {m}
              </button>
            );
          })}
        </div>
      );
    }

    return (
      <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-input px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
        {models.map((m) => (
          <Badge key={m} variant="secondary" className="gap-1 font-mono">
            {m}
            <button
              type="button"
              aria-label={commonT('delete')}
              onClick={() => writeModels(models.filter((x) => x !== m))}
            >
              <X size={12} />
            </button>
          </Badge>
        ))}
        <input
          value={modelDraft}
          onChange={(e) => {
            const v = e.target.value;
            // Enter any delimiter (Including full width) Instant label, Put an end to commas.
            if (/[,,,;;]/.test(v)) commitModelDraft(v);
            else setModelDraft(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitModelDraft(modelDraft);
            } else if (
              e.key === 'Backspace' &&
              !modelDraft &&
              models.length > 0
            ) {
              writeModels(models.slice(0, -1));
            }
          }}
          onBlur={() => commitModelDraft(modelDraft)}
          placeholder={t('cloudAsr.modelsAddHint')}
          className="min-w-28 flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
    );
  };

  /**
   * Field description copy: Protocol type default slot (OpenAI / Groq / silicon based flow) Take priority
   * `<tipsKey>_<presetId>` platform-specific copywriting (Bring everyone to register/Console link), Missing fallback generic copy.
   */
  const resolveTips = (field: AsrProviderField): string | undefined => {
    if (!field.tips) return undefined;
    if (preset) {
      const presetTips = t(`${field.tips}_${preset.id}`, { defaultValue: '' });
      if (presetTips) return presetTips;
    }
    return t(field.tips, { defaultValue: field.tips });
  };

  const renderField = (field: AsrProviderField) => {
    const value = instance?.[field.key] ?? defaults[field.key] ?? '';
    const label = t(field.label, { defaultValue: field.label });
    const placeholder = field.placeholder
      ? t(field.placeholder, { defaultValue: field.placeholder })
      : undefined;
    const tips = resolveTips(field);

    return (
      <div key={field.key} className="space-y-1.5">
        <label className="text-sm font-medium">
          {label}
          {field.required && <span className="text-destructive"> *</span>}
        </label>
        {field.key === 'models' ? (
          renderModelsField(field)
        ) : field.type === 'password' ? (
          <div className="flex items-center gap-1.5">
            <Input
              type={showPassword[field.key] ? 'text' : 'password'}
              aria-label={label}
              value={value}
              onChange={(e) => handleField(field.key, e.target.value)}
              placeholder={placeholder}
              className="font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() =>
                setShowPassword((prev) => ({
                  ...prev,
                  [field.key]: !prev[field.key],
                }))
              }
            >
              {showPassword[field.key] ? (
                <EyeOff size={16} />
              ) : (
                <Eye size={16} />
              )}
            </Button>
          </div>
        ) : field.type === 'number' ? (
          <Input
            type="number"
            aria-label={label}
            step={field.step}
            value={value}
            onChange={(e) => handleField(field.key, e.target.value)}
            placeholder={placeholder}
          />
        ) : (
          <Input
            type={field.type === 'url' ? 'url' : 'text'}
            aria-label={label}
            value={value}
            onChange={(e) => handleField(field.key, e.target.value)}
            placeholder={placeholder}
            className={/url|key/i.test(field.key) ? 'font-mono' : undefined}
          />
        )}
        {tips && (
          // Consistent with the translation service provider form: Description supports embedded <a> link, Click to open with the system browser through the main process
          <p
            className="text-xs text-muted-foreground"
            dangerouslySetInnerHTML={{ __html: tips }}
            onClick={(e) => {
              const target = e.target as HTMLElement;
              if (target.tagName === 'A') {
                e.preventDefault();
                const url = target.getAttribute('href');
                if (url) window?.ipc?.send('openUrl', url);
              }
            }}
          />
        )}
      </div>
    );
  };

  const testResultBox = testResult && (
    <div
      role={testResult.ok ? 'status' : 'alert'}
      className={cn(
        'rounded-md border px-3 py-2 text-sm',
        testResult.ok
          ? 'border-success/30 bg-success/5 text-success'
          : 'border-destructive/30 bg-destructive/5 text-destructive',
      )}
    >
      {testResult.message}
      {!testResult.ok && (
        <>
          <details>
            <summary>{commonT('saveState.details')}</summary>
            <p className="break-all">
              {testResult.details || testResult.message}
            </p>
          </details>
          <Button
            size="sm"
            variant="outline"
            disabled={testing}
            onClick={handleTest}
          >
            <FlaskConical className="mr-2 h-4 w-4" />
            {t('cloudAsr.testConnection')}
          </Button>
        </>
      )}
    </div>
  );

  const testButton = (
    <Button
      variant="outline"
      size="sm"
      className="gap-1.5 shrink-0"
      onClick={handleTest}
      disabled={testing}
    >
      {testing ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <FlaskConical className="h-4 w-4" />
      )}
      {t('cloudAsr.testConnection')}
    </Button>
  );

  const removeDialog = (
    <AlertDialog
      open={removeTarget !== null}
      onOpenChange={(open) => {
        if (!open) setRemoveTarget(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('cloudAsr.removeTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('cloudAsr.removeDesc', { name: removeTarget?.name ?? '' })}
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
              drafts?.stageDraft(draftKey, '', (providers) => providers);
              if (removeTarget) onRemove(removeTarget.id);
              setRemoveTarget(null);
            }}
          >
            <Trash2 className="h-4 w-4" />
            {commonT('delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  // Orphan type: Type definition is offline, Only the data is visible and can be deleted.
  if (kind === 'orphan') {
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          {t('cloudAsr.orphanHint')}
        </p>
        {(view.orphanInstances ?? []).map((p) => (
          <div
            key={p.id}
            className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
          >
            <span className="min-w-0 flex-1 truncate" title={p.name}>
              {p.name}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0 text-muted-foreground hover:text-destructive"
              aria-label={commonT('delete')}
              onClick={() => setRemoveTarget(p)}
            >
              <Trash2 size={15} />
            </Button>
          </div>
        ))}
        {removeDialog}
      </div>
    );
  }

  // Brand singleton / Default slot / Custom instance: unify "One entry, one form" direct display.
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-dashed border-primary/40 bg-primary/5 p-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('cloudAsr.intro')}
        </p>
      </div>

      <div className="flex items-center justify-end gap-1.5">
        {kind === 'custom' && instance && (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground hover:text-destructive"
            onClick={() => setRemoveTarget(instance)}
          >
            <Trash2 className="h-4 w-4" />
            {commonT('delete')}
          </Button>
        )}
        {kind !== 'custom' && instance && (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground hover:text-destructive"
            onClick={() => setClearConfirmOpen(true)}
          >
            <Eraser className="h-4 w-4" />
            {t('cloudAsr.clearConfig')}
          </Button>
        )}
        {testButton}
      </div>
      {testResultBox}

      <div className="grid gap-4">
        {/* Custom entries can be renamed (The name is the display name of the sidebar entry and task page drop-down) */}
        {kind === 'custom' && instance && (
          <div className="space-y-1.5">
            <label className="text-sm font-medium">
              {t('cloudAsr.instanceName')}
            </label>
            <Input
              value={instance.name}
              onChange={(e) => handleField('name', e.target.value)}
              className="max-w-xs"
            />
          </div>
        )}
        {type.fields.map(renderField)}
      </div>

      {removeDialog}

      {/* "clear configuration" Confirm: Delete the instance behind an entry, Form falls back to default value, Entries reserved */}
      <AlertDialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('cloudAsr.clearConfigTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('cloudAsr.clearConfigDesc', { name: view.label })}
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
                drafts?.stageDraft(draftKey, '', (providers) => providers);
                if (instance) onRemove(instance.id);
                setClearConfirmOpen(false);
              }}
            >
              <Eraser className="h-4 w-4" />
              {t('cloudAsr.clearConfig')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default CloudProviderPanel;
