/**
 * Multi-select glossary control in the task config bar. When untouched, formData.glossaryIds stays undefined
 * (falls back to all enabled glossaries); once checked, writes an explicit id array, and unchecking the last item yields [].
 *
 * Renders only the control itself (label is provided by InlineConfigBar's ConfigItem), with trigger width
 * matching its container, consistent with Scenario / Segmentation & Refine / Output Format: does not expand
 * based on content, so state changes never squeeze the config bar.
 */
import React, { useId, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { BookOpenText, ChevronDown } from 'lucide-react';
import { cn } from 'lib/utils';
import { useTranslation } from 'next-i18next';
import type { UseFormReturn } from 'react-hook-form';
import { useGlossaries } from 'hooks/useGlossaries';
import type { IFormData } from '../../../types/types';

interface GlossarySelectControlProps {
  form: Pick<UseFormReturn<IFormData>, 'setValue'>;
  formData: IFormData | undefined;
}

const GlossarySelectControl: React.FC<GlossarySelectControlProps> = ({
  form,
  formData,
}) => {
  const { t } = useTranslation('tasks');
  const router = useRouter();
  const { locale } = router.query;
  const [open, setOpen] = useState(false);
  const idBase = useId();
  const { glossaries, loading } = useGlossaries();

  const rawIds = formData?.glossaryIds;
  const isExplicit = Array.isArray(rawIds);
  const selectedIds: string[] = isExplicit ? rawIds : [];

  const enabledIds = glossaries
    .filter((glossary) => glossary.enabled)
    .map((glossary) => glossary.id);

  const isChecked = (id: string) =>
    isExplicit ? selectedIds.includes(id) : enabledIds.includes(id);

  const toggle = (id: string, checked: boolean) => {
    const current = isExplicit ? selectedIds : enabledIds;
    const next = checked
      ? current.includes(id)
        ? current
        : [...current, id]
      : current.filter((item) => item !== id);
    form.setValue('glossaryIds', next, { shouldDirty: true });
  };

  const restoreDefault = () => {
    form.setValue('glossaryIds', undefined, { shouldDirty: true });
  };

  const selectedGlossaries = isExplicit
    ? glossaries.filter((glossary) => selectedIds.includes(glossary.id))
    : [];

  const stateLabel = !isExplicit
    ? t('configBar.glossaryAllEnabled')
    : selectedGlossaries.length === 0
      ? t('configBar.glossaryNone')
      : selectedGlossaries.length === 1
        ? selectedGlossaries[0].name
        : t('configBar.glossaryCount', { count: selectedGlossaries.length });

  // No glossaries yet: show only a link to create one; put the "no glossaries yet" message in title to save horizontal space
  if (!loading && glossaries.length === 0) {
    return (
      <Button
        asChild
        variant="outline"
        size="sm"
        className="h-8 w-full min-w-0 justify-between gap-1 px-2.5 text-xs font-normal"
      >
        <Link
          href={`/${locale}/glossary`}
          title={t('configBar.glossaryEmpty')}
          aria-label={`${t('configBar.glossary')}: ${t('configBar.glossaryEmpty')}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <BookOpenText className="h-3.5 w-3.5 flex-none" />
            <span className="truncate">{t('configBar.glossaryGoManage')}</span>
          </span>
        </Link>
      </Button>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          title={stateLabel}
          aria-label={`${t('configBar.glossary')}: ${stateLabel}`}
          className={cn(
            'h-8 w-full min-w-0 justify-between gap-1 px-2.5 text-xs font-normal',
            isExplicit &&
              'border-primary/50 bg-primary/[0.06] text-primary hover:text-primary',
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <BookOpenText className="h-3.5 w-3.5 flex-none" />
            <span className="truncate">{stateLabel}</span>
          </span>
          <ChevronDown className="ml-1 h-3 w-3 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        className="w-[280px] max-h-[min(420px,calc(var(--radix-popover-content-available-height)-8px))] overflow-y-auto space-y-2"
      >
        <div>
          <p className="text-sm font-medium">{t('configBar.glossary')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('configBar.glossaryIntro')}
          </p>
        </div>

        {isExplicit && (
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={restoreDefault}
          >
            {t('configBar.glossaryRestoreDefault')}
          </button>
        )}

        <div className="space-y-0.5">
          {glossaries.map((glossary) => {
            const inputId = `${idBase}-${glossary.id}`;
            // Checkbox renders its own <label> (wrapping a hidden input), so don't wrap the whole row
            // in a <label> to avoid nested labels. Use htmlFor to associate the name with the same input:
            // clicking the name toggles it while giving the checkbox an accessible name.
            return (
              <div
                key={glossary.id}
                className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/60"
              >
                <Checkbox
                  id={inputId}
                  checked={isChecked(glossary.id)}
                  onCheckedChange={(checked) =>
                    toggle(glossary.id, checked === true)
                  }
                />
                <label
                  htmlFor={inputId}
                  title={glossary.name}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2"
                >
                  <span className="truncate text-sm">{glossary.name}</span>
                  {glossary.enabled === false && (
                    <span className="whitespace-nowrap text-xs text-muted-foreground">
                      {t('configBar.glossaryDisabled')}
                    </span>
                  )}
                </label>
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default GlossarySelectControl;
