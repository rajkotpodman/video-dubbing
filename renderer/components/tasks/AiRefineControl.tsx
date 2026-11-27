/**
 * "Segmentation & Refine" control in the task toolbar (openspec: add-ai-subtitle-refine).
 *
 * The **sole** configuration entry for segmentation and refinement (segmentation mode is no longer
 * in "More Settings", avoiding duplicate mental overhead):
 *  - Four-way segmentation mode: Smart (maxSubtitleChars=0) / Unlimited (-1) / Custom limit (positive) /
 *    AI semantic segmentation (aiSegmentation=true, max length inherits maxSubtitleChars, empty = smart default);
 *  - Independent AI text correction toggle (aiCorrection);
 *  - Shows a provider row when any AI capability is enabled: defaults to following the translation
 *    provider, with an inline red error hint if unresolvable (wizard blockers still prevent starting).
 *
 * The toolbar button directly reflects the current state (e.g. "AI Seg · Refine", "≤ 40 chars"),
 * and opens a plain-language popover.
 * "Recognition Strategy" presets (anti-hallucination/VAD trade-offs in the transcription engine) live
 * under "More Settings › Expert" — that controls "how accurately it recognizes", whereas this controls
 * "how cleanly it segments", physically separated to reduce conceptual confusion.
 */
import React, { useEffect, useState } from 'react';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { ChevronDown, Sparkles, TriangleAlert } from 'lucide-react';
import { cn } from 'lib/utils';
import { validateRefineProviderConfig } from 'lib/subtitleRefineValidation';
import { isSherpaEngine } from 'lib/subtitleOutcome';
import type { TaskTypeDef } from 'lib/taskTypes';
import { useTranslation } from 'next-i18next';

interface Provider {
  id: string;
  name: string;
  type?: string;
  isAi?: boolean;
  [key: string]: any;
}

interface AiRefineControlProps {
  form: any;
  formData: any;
  providers: Provider[];
  typeDef: TaskTypeDef;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

type SegmentationMode = 'smart' | 'unlimited' | 'custom' | 'ai';

const AiRefineControl: React.FC<AiRefineControlProps> = ({
  form,
  formData,
  providers,
  typeDef,
  open: controlledOpen,
  onOpenChange: onControlledOpenChange,
  className,
}) => {
  const { t } = useTranslation('tasks');
  const { t: tHome } = useTranslation('home');
  const { t: tCommon } = useTranslation('common');
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof controlledOpen === 'boolean';
  const open = isControlled ? controlledOpen : internalOpen;
  const setOpen = (nextOpen: boolean) => {
    if (!isControlled) {
      setInternalOpen(nextOpen);
    }
    onControlledOpenChange?.(nextOpen);
  };

  const setValue = (name: string, value: unknown) =>
    form.setValue(name, value, { shouldDirty: true });

  // Segmentation mode: aiSegmentation boolean + tri-state maxSubtitleChars -> single 4-option dropdown
  const segAiOn = formData?.aiSegmentation === true;
  const corrOn = formData?.aiCorrection === true;
  const rawWidth = Number(formData?.maxSubtitleChars ?? 0);
  const mode: SegmentationMode = segAiOn
    ? 'ai'
    : rawWidth < 0
      ? 'unlimited'
      : rawWidth > 0
        ? 'custom'
        : 'smart';

  // Character count draft: custom mode does not write back invalid values; ai mode empty = smart default (0)
  const [widthDraft, setWidthDraft] = useState<string>(
    rawWidth > 0 ? String(rawWidth) : '',
  );
  useEffect(() => {
    setWidthDraft(rawWidth > 0 ? String(rawWidth) : '');
  }, [rawWidth]);

  const handleModeChange = (value: string) => {
    if (value === 'ai') {
      setValue('aiSegmentation', true);
      // Length limit inherits current maxSubtitleChars (including "unlimited" -1 -> disables length validation)
      return;
    }
    setValue('aiSegmentation', false);
    if (value === 'unlimited') {
      setValue('maxSubtitleChars', -1);
    } else if (value === 'custom') {
      const parsed = Number(widthDraft);
      setValue('maxSubtitleChars', parsed > 0 ? Math.round(parsed) : 40);
    } else {
      setValue('maxSubtitleChars', 0);
    }
  };

  // Provider resolution and validation (delegated to subtitleRefineValidation)
  const refineSetting = formData?.refineProvider || 'follow-translation';
  const aiProviders = providers.filter((p) => p?.isAi);
  const translateProviderObj = providers.find(
    (p) => p?.id === formData?.translateProvider,
  );
  const translateOn = Boolean(
    typeDef.hasTranslate && formData?.translateProvider !== '-1',
  );
  const validation = validateRefineProviderConfig({
    formData,
    providers,
    translateOn,
  });
  const followValidation = validateRefineProviderConfig({
    formData: { ...formData, refineProvider: 'follow-translation' },
    providers,
    translateOn,
  });
  const followResolvable = followValidation.valid;

  const providerName = (p?: Provider) =>
    p ? tCommon(`provider.${p.name}`, { defaultValue: p.name }) : '';

  const needsProvider = segAiOn || corrOn;
  const hasRefineError = needsProvider && !validation.valid;

  const sherpaApprox =
    isSherpaEngine(formData?.transcriptionEngine) ||
    formData?.transcriptionEngine === 'localCli';

  // Toolbar button status label: segmentation mode + optional "· Correction" suffix
  const modeLabel =
    mode === 'ai'
      ? t('refine.control.state.ai')
      : mode === 'unlimited'
        ? t('refine.control.state.unlimited')
        : mode === 'custom'
          ? t('refine.control.state.custom', { n: rawWidth })
          : t('refine.control.state.smart');
  const stateLabel = corrOn
    ? `${modeLabel}${t('refine.control.state.corrSuffix')}`
    : modeLabel;
  const displayLabel = hasRefineError
    ? `${stateLabel}${t('refine.control.state.warningSuffix')}`
    : stateLabel;

  return (
    <div
      id="ai-refine-control-container"
      className={cn('w-full min-w-0 scroll-mt-20', className)}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              'h-8 w-full min-w-0 text-xs gap-1 px-2.5 font-normal justify-between',
              hasRefineError
                ? 'border-warning/60 bg-warning/10 text-warning hover:bg-warning/20 hover:text-warning'
                : (segAiOn || corrOn) &&
                    'border-primary/50 bg-primary/[0.06] text-primary hover:text-primary',
            )}
          >
            <div className="flex items-center gap-1.5 min-w-0 truncate">
              {hasRefineError ? (
                <TriangleAlert className="h-3.5 w-3.5 flex-none text-warning" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 flex-none" />
              )}
              <span className="truncate">{displayLabel}</span>
            </div>
            <ChevronDown className="h-3 w-3 shrink-0 opacity-50 ml-1" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={12}
          // Constrain height to Radix's available viewport space: scroll internally when content is too tall,
          // preventing the top from overflowing and clipping out of the viewport when flipped upward
          className="w-[340px] max-h-[min(520px,calc(var(--radix-popover-content-available-height)-8px))] overflow-y-auto space-y-3"
        >
          <div>
            <p className="text-sm font-medium">{t('refine.control.title')}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('refine.control.intro')}
            </p>
          </div>

          {/* Segmentation mode (4 options, single entry point) */}
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t('subtitleLength.label')}
            </p>
            <Select value={mode} onValueChange={handleModeChange}>
              <SelectTrigger className="h-8 text-xs">
                <SelectValue placeholder={tHome('pleaseSelect')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="smart">
                  {t('subtitleLength.modeSmart')}
                </SelectItem>
                <SelectItem value="ai">{t('subtitleLength.modeAi')}</SelectItem>
                <SelectItem value="custom">
                  {t('subtitleLength.modeCustom')}
                </SelectItem>
                <SelectItem value="unlimited">
                  {t('subtitleLength.modeUnlimited')}
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {mode === 'smart' && t('subtitleLength.hintSmart')}
              {mode === 'unlimited' && t('subtitleLength.hintUnlimited')}
              {mode === 'custom' && t('subtitleLength.hintCustom')}
              {mode === 'ai' && t('subtitleLength.hintAi')}
            </p>

            {(mode === 'custom' || mode === 'ai') && (
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">
                  {t('refine.control.maxCharsLabel')}
                </p>
                <Input
                  type="number"
                  min={8}
                  max={120}
                  className="h-8 text-xs"
                  placeholder={
                    mode === 'ai'
                      ? t('refine.control.maxCharsPlaceholder')
                      : '40'
                  }
                  value={mode === 'ai' && rawWidth <= 0 ? '' : widthDraft}
                  onChange={(e) => {
                    const value = e.target.value;
                    setWidthDraft(value);
                    // ai mode empty = revert to smart default (0); custom mode keeps "do not write back invalid" draft semantics
                    if (mode === 'ai' && value.trim() === '') {
                      setValue('maxSubtitleChars', 0);
                      return;
                    }
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      setValue('maxSubtitleChars', Math.round(parsed));
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  {t('refine.control.maxCharsHint')}
                </p>
              </div>
            )}

            {mode === 'ai' && sherpaApprox && (
              <p className="text-xs text-muted-foreground">
                {t('refine.approxNote')}
              </p>
            )}
          </div>

          {/* AI text correction */}
          <div className="flex items-start justify-between gap-3 rounded-lg border p-2.5">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">
                {t('refine.control.corrLabel')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('refine.control.corrHint')}
              </p>
            </div>
            <Switch
              checked={corrOn}
              onCheckedChange={(v) => setValue('aiCorrection', v === true)}
            />
          </div>

          {/* Provider: shown when any AI feature is enabled; defaults to following translation service */}
          {needsProvider && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {t('refine.provider.label')}
              </p>
              <Select
                value={refineSetting}
                onValueChange={(v) => setValue('refineProvider', v)}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder={tHome('pleaseSelect')} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="follow-translation">
                    {followResolvable
                      ? t('refine.provider.follow', {
                          name: providerName(translateProviderObj),
                        })
                      : t('refine.provider.followUnavailable')}
                  </SelectItem>
                  {aiProviders.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {providerName(p)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {refineSetting === 'follow-translation' && !followResolvable && (
                <p className="text-xs text-destructive">
                  {t('refine.provider.followBlocked')}
                </p>
              )}
              {refineSetting !== 'follow-translation' && !validation.valid && (
                <p className="text-xs text-destructive">
                  {t('wizard.blockRefineProviderInvalid')}
                </p>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
};

export default AiRefineControl;
