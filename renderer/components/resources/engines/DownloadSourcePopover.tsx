import React, { createContext, useContext, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Copy, Download } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from '@/components/ui/popover';
import DownloadSourceSelector, {
  DownloadSourceOption,
} from '@/components/resources/engines/DownloadSourceSelector';

/** Download source configuration: in "Click to download" Select within the bubble, No permanent placeholder. */
export interface DownloadSourceConfig {
  value: string;
  options: DownloadSourceOption[];
  onChange: (value: string) => void;
  /** selector title, Such as "Download source". */
  label: string;
  /** Confirm button copy, Such as "Start downloading". */
  confirmLabel: string;
  hint?: string;
  /**
   * Optional: press "Currently selected source" Return copyable download link.
   * When provided, the bubble will be in "Start downloading" Show copy button on left, The copied content automatically switches when the source is selected..
   * Return null/undefined Indicates that the source has no copy link (Give a failure message when the copy button is pressed).
   */
  getCopyUrl?: (
    source: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
}

/**
 * Download source at "When clicking download" Only choose: Context carries source configuration, The leaf component downloaded by the real
 * (DownModel / FunasrModelSection) Consume and pop in place Popover. Provider outside
 * (settings page / Boot page, etc.) get null, Behavior remains the same (Direct download).
 */
const DownloadSourceContext = createContext<DownloadSourceConfig | null>(null);

export const DownloadSourceProvider = DownloadSourceContext.Provider;

export function useDownloadSource(): DownloadSourceConfig | null {
  return useContext(DownloadSourceContext);
}

interface DownloadSourcePopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: DownloadSourceConfig;
  onConfirm: () => void;
  /** Trigger element as anchor (download button), Need to be forwarded ref. */
  children: React.ReactNode;
  align?: 'start' | 'center' | 'end';
  /**
   * Optional: press "Currently selected source" Return copyable link. Priority higher than config.getCopyUrl,
   * supply "share config Corresponds to multiple models" scene (ModelLibrarySection / Funasr All walks of life)
   * Provided locally by Ye Ye according to our own model.
   */
  getCopyUrl?: DownloadSourceConfig['getCopyUrl'];
}

/**
 * "Download source" Bubbles: Use the incoming trigger element as the anchor, Contains segmented source selections + Copy link + "Start downloading".
 * Click Confirm to close and initiate the download; Copy the current selected source parsing link and write it into the clipboard (Don't close the bubble).
 * Zero resident footprint, conform to "Click download and select".
 */
const DownloadSourcePopover: React.FC<DownloadSourcePopoverProps> = ({
  open,
  onOpenChange,
  config,
  onConfirm,
  children,
  align = 'end',
  getCopyUrl: getCopyUrlProp,
}) => {
  const { t } = useTranslation('modelsControl');
  const [copying, setCopying] = useState(false);
  const getCopyUrl = getCopyUrlProp ?? config.getCopyUrl;

  const handleCopy = async () => {
    if (!getCopyUrl || copying) return;
    setCopying(true);
    try {
      const url = await Promise.resolve(getCopyUrl(config.value));
      if (!url) {
        toast.error(t('copyError'), { duration: 2000 });
        return;
      }
      await navigator.clipboard.writeText(url);
      toast.success(t('copySuccess'), { duration: 2000 });
    } catch {
      toast.error(t('copyError'), { duration: 2000 });
    } finally {
      setCopying(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent align={align} className="w-80 space-y-3">
        <DownloadSourceSelector
          label={config.label}
          value={config.value}
          options={config.options}
          onChange={config.onChange}
          hint={config.hint}
        />
        <div className="flex items-center gap-2">
          {getCopyUrl && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-8 shrink-0 p-0"
              onClick={handleCopy}
              disabled={copying}
              aria-label={t('copyLink')}
              title={t('copyLink')}
            >
              <Copy className="h-4 w-4" />
            </Button>
          )}
          <Button
            size="sm"
            className="flex-1 gap-1.5"
            onClick={() => {
              onOpenChange(false);
              onConfirm();
            }}
          >
            <Download className="h-4 w-4" />
            {config.confirmLabel}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default DownloadSourcePopover;
