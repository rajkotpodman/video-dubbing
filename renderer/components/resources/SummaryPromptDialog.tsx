/**
 * Read through the editing pop-up window for summary prompt words: Product level draft, Not affiliated with any service provider.
 * Null value falls back to factory draft, "Factory reset" Clear settings key.
 *
 * This is the low frequency setting, Not resident on any page. entrance: Task configuration bar "Generate summary" elastic layer,
 * "Translation services" overview "More settings". Edit auto-save, when closed flush last change.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Check, RotateCcw } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  createDebouncedPersist,
  type DebouncedPersist,
} from '@/lib/debouncedPersist';
import {
  defaultSummaryPrompt,
  resolveSummaryPrompt,
} from '../../../types/summaryPrompt';

const SAVE_DEBOUNCE_MS = 400;

/**
 * The editing body is placed in DialogContent within: Mount and read settings only after the pop-up window opens.,
 * close (Uninstall) time flush, Doesn't hang around in the background or lose last input.
 */
const SummaryPromptEditor: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const { t } = useTranslation('translateControl');
  const [draft, setDraft] = useState(defaultSummaryPrompt);
  const [loaded, setLoaded] = useState(false);

  const persist = useCallback(async (next: string) => {
    const trimmed = next.trim();
    await window?.ipc?.invoke('setSettings', {
      summaryPrompt: trimmed === defaultSummaryPrompt.trim() ? '' : next,
    });
  }, []);

  const writerRef = useRef<DebouncedPersist<string> | null>(null);
  if (!writerRef.current) {
    writerRef.current = createDebouncedPersist(persist, SAVE_DEBOUNCE_MS);
  }
  const writer = writerRef.current;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const settings = await window?.ipc?.invoke('getSettings');
      if (cancelled) return;
      setDraft(resolveSummaryPrompt(settings?.summaryPrompt));
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
      writer.flush();
    };
  }, [writer]);

  const handleChange = (value: string) => {
    setDraft(value);
    writer.schedule(value);
  };

  const handleRestore = async () => {
    writer.cancel();
    setDraft(defaultSummaryPrompt);
    await persist(defaultSummaryPrompt);
  };

  const isFactory = draft.trim() === defaultSummaryPrompt.trim();

  return (
    <>
      <DialogHeader className="pr-6">
        <DialogTitle>{t('summaryPrompt.title')}</DialogTitle>
        <DialogDescription>{t('summaryPrompt.meta')}</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-1.5">
        {/* readOnly rather than disabled: When the pop-up window opens Radix Let's put the focus here, disabled The frame can't catch it */}
        <Textarea
          value={draft}
          onChange={(event) => handleChange(event.target.value)}
          readOnly={!loaded}
          spellCheck={false}
          className="min-h-[280px] max-h-[50vh] resize-y font-mono text-[12px] leading-relaxed"
          aria-label={t('summaryPrompt.title')}
        />
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t('summaryPrompt.tips')}
        </p>
      </div>
      <DialogFooter className="items-center sm:justify-between sm:space-x-0">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 text-xs"
          onClick={handleRestore}
          disabled={!loaded || isFactory}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('summaryPrompt.restore')}
        </Button>
        <div className="flex items-center gap-3">
          <span className="text-[11px] text-muted-foreground">
            {t('summaryPrompt.autosave')}
          </span>
          <Button type="button" size="sm" className="gap-1.5" onClick={onDone}>
            <Check className="h-4 w-4" />
            {t('summaryPrompt.done')}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
};

export interface SummaryPromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Return focus to this element after closing. There are no controlled pop-ups DialogTrigger, Radix Will not automatically return focus,
   * focus will drop to body, Keyboard users lose their place; The pop-up layer where the entrance is located in the task configuration bar will be uninstalled before the pop-up window..
   */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

const SummaryPromptDialog: React.FC<SummaryPromptDialogProps> = ({
  open,
  onOpenChange,
  returnFocusRef,
}) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      className="max-w-2xl"
      onCloseAutoFocus={(event) => {
        if (!returnFocusRef) return;
        event.preventDefault();
        returnFocusRef.current?.focus();
      }}
    >
      <SummaryPromptEditor onDone={() => onOpenChange(false)} />
    </DialogContent>
  </Dialog>
);

export default SummaryPromptDialog;
