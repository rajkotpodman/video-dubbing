/**
 * Task config bar: full-text summary entry point.
 *
 * Follows the same pattern as Scenario, Segmentation & Refinement, and Subtitle Format:
 * only an h-8 status button sits in the config bar, while the toggle, summary provider,
 * and prompt editor entry are tucked into the popover so the bar size never shifts with toggle state.
 * The state is displayed directly on the button (Off / Provider Name / Needs Setup):
 * generateSummary and summaryProvider are remembered as defaults for the next task,
 * so a toggle that incurs an extra AI call should never be hidden.
 *
 * At the field level the follow-translation sentinel is allowed; the dropdown only lists configured AI providers without a "Follow" item.
 * Availability checks go through validateSummaryProvider uniformly, sharing the exact same function used to block task start.
 */
import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import {
  ChevronDown,
  ChevronRight,
  Languages,
  ScrollText,
  TriangleAlert,
} from 'lucide-react';
import { cn } from 'lib/utils';
import { useTranslation } from 'next-i18next';
import type { UseFormReturn } from 'react-hook-form';
import SummaryPromptDialog from '@/components/resources/SummaryPromptDialog';
import { useSummaryPromptCustomized } from 'hooks/useSummaryPromptCustomized';
import { FOLLOW_TRANSLATION_PROVIDER } from '../../../types/summaryPrompt';
import type { Provider } from '../../../types/provider';
import {
  isUsableSummaryProvider,
  validateSummaryProvider,
  type SummaryControlProvider,
} from '../../../types/summaryProvider';
import type { IFormData } from '../../../types/types';

interface SummaryGenerateControlProps {
  form: Pick<UseFormReturn<IFormData>, 'setValue'>;
  formData: IFormData | undefined;
  providers: SummaryControlProvider[];
  /** Controlled open state: when blocked by summary configuration, "Adjust summary" relies on it to open the popover. If omitted, state is managed internally. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

const SummaryGenerateControl: React.FC<SummaryGenerateControlProps> = ({
  form,
  formData,
  providers,
  open: controlledOpen,
  onOpenChange: onControlledOpenChange,
  className,
}) => {
  const { t } = useTranslation('tasks');
  const { t: tCommon } = useTranslation('common');
  const router = useRouter();
  const { locale } = router.query;

  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof controlledOpen === 'boolean';
  const open = isControlled ? controlledOpen : internalOpen;
  const setOpen = (nextOpen: boolean) => {
    if (!isControlled) {
      setInternalOpen(nextOpen);
    }
    onControlledOpenChange?.(nextOpen);
  };

  // Render the prompt editor dialog as a sibling of the popover: close the popover before opening the dialog instead of nesting Dialog inside Popover.
  const [promptOpen, setPromptOpen] = useState(false);
  const openingPromptRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { customized, refresh: refreshCustomized } =
    useSummaryPromptCustomized();

  useEffect(() => {
    if (open) void refreshCustomized();
  }, [open, refreshCustomized]);

  const openPromptEditor = () => {
    openingPromptRef.current = true;
    setOpen(false);
    setPromptOpen(true);
  };

  const handlePromptOpenChange = (nextOpen: boolean) => {
    setPromptOpen(nextOpen);
    // Flush and refresh the "Customized" badge when the dialog closes.
    if (!nextOpen) void refreshCustomized();
  };

  const enabled = formData?.generateSummary === true;
  const aiProviders = providers.filter((provider) =>
    isUsableSummaryProvider(provider),
  );
  const translateProvider = providers.find(
    (provider) => provider.id === formData?.translateProvider,
  );
  const translateIsAi = isUsableSummaryProvider(translateProvider);
  const setting = formData?.summaryProvider || FOLLOW_TRANSLATION_PROVIDER;
  const following = setting === FOLLOW_TRANSLATION_PROVIDER;
  const selectValue = following
    ? translateIsAi
      ? translateProvider?.id || ''
      : ''
    : setting;
  const injectsIntoTranslate = Boolean(translateProvider?.isAi);

  // Use the same decision logic as task start blocking so UI hints and blocking never diverge.
  const blockReason = enabled
    ? validateSummaryProvider(formData, providers as Provider[])
    : null;
  const hasError = blockReason !== null;

  const providerName = (provider?: SummaryControlProvider) =>
    provider
      ? tCommon(`provider.${provider.name}`, { defaultValue: provider.name })
      : '';
  const effectiveProvider = following
    ? translateProvider
    : providers.find((provider) => provider.id === setting);

  // Trigger button state label: Off / Needs Setup / active provider name
  const stateLabel = !enabled
    ? t('configBar.summaryStateOff')
    : hasError
      ? t('configBar.summaryStateWarning')
      : providerName(effectiveProvider);
  const fullLabel = `${t('configBar.generateSummary')}: ${stateLabel}`;

  return (
    <div
      id="summary-control-container"
      className={cn('w-full min-w-0 scroll-mt-20', className)}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="outline"
            size="sm"
            data-testid="summary-control-trigger"
            aria-label={fullLabel}
            title={fullLabel}
            className={cn(
              'h-8 w-full min-w-0 text-xs gap-1 px-2.5 font-normal justify-between',
              hasError
                ? 'border-warning/60 bg-warning/10 text-warning hover:bg-warning/20 hover:text-warning'
                : enabled
                  ? 'border-primary/50 bg-primary/[0.06] text-primary hover:text-primary'
                  : 'border-dashed text-muted-foreground hover:text-foreground',
            )}
          >
            <div className="flex items-center gap-1.5 min-w-0 truncate">
              {hasError ? (
                <TriangleAlert className="h-3.5 w-3.5 flex-none text-warning" />
              ) : (
                <ScrollText className="h-3.5 w-3.5 flex-none" />
              )}
              <span className="truncate">{stateLabel}</span>
            </div>
            <ChevronDown className="h-3 w-3 shrink-0 opacity-50 ml-1" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={12}
          // Constrain height to the available viewport space calculated by Radix: scroll internally when content is too tall
          // so flipping upward does not overflow past the top of the viewport.
          className="w-[340px] max-h-[min(520px,calc(var(--radix-popover-content-available-height)-8px))] overflow-y-auto space-y-3"
          onCloseAutoFocus={(event) => {
            // Switching to the prompt editor dialog: do not return focus to the trigger button.
            if (openingPromptRef.current) {
              event.preventDefault();
              openingPromptRef.current = false;
            }
          }}
        >
          <div>
            <p className="text-sm font-medium">
              {t('configBar.generateSummary')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('configBar.summaryIntro')}
            </p>
          </div>

          {/* Toggle: cannot enable when no AI provider is available, but already-enabled state can still be turned off */}
          <div className="flex items-start justify-between gap-3 rounded-lg border p-2.5">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">
                {t('configBar.summaryEnableLabel')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('configBar.summaryEnableHint')}
              </p>
            </div>
            <Switch
              checked={enabled}
              disabled={!enabled && aiProviders.length === 0}
              aria-label={t('configBar.summaryEnableLabel')}
              onCheckedChange={(checked) =>
                form.setValue('generateSummary', checked, {
                  shouldDirty: true,
                })
              }
            />
          </div>

          {aiProviders.length === 0 && (
            <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/[0.06] p-2.5">
              <p className="text-xs text-warning">
                {t('configBar.summaryProviderMissing')}
              </p>
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 text-xs"
              >
                <Link href={`/${locale}/translation`}>
                  <Languages className="h-3.5 w-3.5" />
                  {t('configBar.summaryGoConfigure')}
                </Link>
              </Button>
            </div>
          )}

          {/* Summary provider: shown only when enabled and AI providers are available */}
          {enabled && aiProviders.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {t('configBar.summaryProvider')}
              </p>
              <Select
                value={selectValue || undefined}
                onValueChange={(value) =>
                  form.setValue('summaryProvider', value, {
                    shouldDirty: true,
                  })
                }
              >
                <SelectTrigger
                  className="h-8 text-xs"
                  aria-label={t('configBar.summaryProvider')}
                >
                  <SelectValue
                    placeholder={t('configBar.summaryProviderPlaceholder')}
                  />
                </SelectTrigger>
                <SelectContent>
                  {aiProviders.map((provider) => (
                    <SelectItem key={provider.id} value={provider.id}>
                      {providerName(provider)}
                      {following &&
                        translateIsAi &&
                        provider.id === translateProvider?.id &&
                        t('configBar.summaryFollowHint')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {blockReason === 'follow' && (
                <p className="text-xs text-destructive">
                  {t('wizard.blockSummaryFollow')}
                </p>
              )}
              {blockReason === 'invalid' && (
                <p className="text-xs text-destructive">
                  {t('wizard.blockSummaryProviderInvalid')}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {t('configBar.summarySkipHint')}
              </p>
              {/* When blocked, the error text above already explains that the translation provider is not AI, so skip the extra hint;
                  once a summary provider is selected, explain that the summary is for reference only. */}
              {!injectsIntoTranslate && blockReason === null && (
                <p className="text-xs text-warning">
                  {t('configBar.summaryNotInjectedHint')}
                </p>
              )}
            </div>
          )}

          {/* Global prompt: low-frequency setting, exposed in the popover and edited in a modal dialog */}
          <div className="border-t pt-2">
            <button
              type="button"
              onClick={openPromptEditor}
              className="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  {t('configBar.summaryEditPrompt')}
                  {customized && (
                    <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
                      {t('configBar.summaryPromptCustomized')}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  {t('configBar.summaryEditPromptHint')}
                </span>
              </span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            </button>
          </div>
        </PopoverContent>
      </Popover>
      <SummaryPromptDialog
        open={promptOpen}
        onOpenChange={handlePromptOpenChange}
        returnFocusRef={triggerRef}
      />
    </div>
  );
};

export default SummaryGenerateControl;
