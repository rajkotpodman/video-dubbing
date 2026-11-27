/**
 * Right-end action cluster of the file bar (top-right of content area): character estimate + phased buttons (Start/Resume/Redub + Export)
 * + synthesis progress. Export is always rightmost (final step); synthesis buttons sit to its left, switching primary/secondary roles by phase.
 * Export success uses a global toast notification; the result banner is rendered below the file bar by DubbingPanel.
 */
import React from 'react';
import { useTranslation } from 'next-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Play, Square, RotateCcw, Loader2, Download, Info } from 'lucide-react';
import type { UseDubbingReturn } from '../../hooks/useDubbing';
import {
  TTS_AZURE_SPEECH,
  TTS_ELEVENLABS,
  TTS_VOLCENGINE,
} from '../../../types/ttsProvider';

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

export default function DubbingActionBar({
  dub,
  hideExport = false,
  onReviewTiming,
}: {
  dub: UseDubbingReturn;
  /** Inspector mode: output is handled by the task's synthesis stage, so hide export entry */
  hideExport?: boolean;
  onReviewTiming?: () => void;
}) {
  const { t } = useTranslation('dubbing');
  const {
    running,
    exporting,
    percent,
    cancel,
    isCancelling,
    start,
    canStart,
    canExport,
    exportDubbing,
    openOutputFolder,
    summary,
    charEstimate,
    activeEngine,
  } = dub;

  const allDone =
    summary.total > 0 &&
    summary.done === summary.total &&
    summary.needsUpdate === 0;
  // Only show the export button when there are exportable results (including overlong lines, same criteria as canExport).
  const hasResults = summary.generated > 0;
  // When all done, redubbing estimates the full set; otherwise estimate remaining pending rows.
  const estRows = allDone ? charEstimate.totalRows : charEstimate.pendingRows;
  const estChars = allDone
    ? charEstimate.totalChars
    : charEstimate.pendingChars;
  // Cloud engines: append billing basis hints (Azure includes SSML overhead / ElevenLabs byte inflation / Volcengine character edition).
  const billingHint =
    activeEngine?.kind === 'cloud'
      ? [
          t('charBillingCloud'),
          activeEngine.providerType === TTS_AZURE_SPEECH
            ? t('charBillingAzure')
            : null,
          activeEngine.providerType === TTS_ELEVENLABS
            ? t('charBillingEleven')
            : null,
          activeEngine.providerType === TTS_VOLCENGINE
            ? t('charBillingVolc')
            : null,
        ]
          .filter(Boolean)
          .join('\n')
      : undefined;

  const handleExport = async () => {
    const result = await exportDubbing();
    if (result) {
      toast.success(t('exportDone'), {
        description: baseName(result.outputPath),
        action: {
          label: t('openFolder'),
          onClick: () => {
            openOutputFolder();
          },
        },
      });
    }
  };

  if (running) {
    return (
      <div className="flex items-center gap-2">
        <div className="flex w-40 items-center gap-2">
          <Progress value={percent} className="h-2" />
          <span className="text-xs tabular-nums text-muted-foreground">
            {percent}%
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={cancel}
          disabled={isCancelling}
        >
          {isCancelling ? (
            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
          ) : (
            <Square className="mr-1 h-3.5 w-3.5" />
          )}
          {t('cancel')}
        </Button>
      </div>
    );
  }

  const exportButton = (variant: 'default' | 'outline') =>
    hideExport ? null : (
      <Button
        variant={variant}
        size="sm"
        onClick={handleExport}
        disabled={!canExport}
      >
        {exporting ? (
          <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
        ) : (
          <Download className="mr-1 h-3.5 w-3.5" />
        )}
        {t('export')}
      </Button>
    );

  return (
    <div className="flex items-center gap-2">
      {/* Character estimate for synthesis (cloud engines include billing basis hint) */}
      {estRows > 0 && (
        <span
          className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground"
          title={billingHint}
        >
          {t('charEstimate', {
            rows: estRows,
            chars: estChars.toLocaleString(),
          })}
          {billingHint && <Info className="h-3 w-3" />}
        </span>
      )}
      {!hasResults ? (
        // Not synthesized yet: only "Start Dubbing"
        <Button size="sm" onClick={() => start()} disabled={!canStart}>
          <Play className="mr-1 h-3.5 w-3.5" />
          {t('startDubbing')}
        </Button>
      ) : summary.generated === summary.total &&
        summary.overlong > 0 &&
        summary.needsUpdate === 0 &&
        summary.failed === 0 ? (
        <>
          <Button size="sm" onClick={onReviewTiming} disabled={exporting}>
            {t('reviewTiming')}
          </Button>
          {exportButton('outline')}
        </>
      ) : allDone ? (
        // All done: Redub All (secondary) + Export (primary)
        <>
          <Button
            variant="outline"
            size="sm"
            onClick={() => start({ force: true })}
            disabled={!canStart}
          >
            <RotateCcw className="mr-1 h-3.5 w-3.5" />
            {t('redubAll')}
          </Button>
          {exportButton('default')}
        </>
      ) : (
        // Partially done: Resume Dubbing (primary) + Export (secondary)
        <>
          <Button size="sm" onClick={() => start()} disabled={!canStart}>
            <Play className="mr-1 h-3.5 w-3.5" />
            {t('resumeDubbing')}
          </Button>
          {exportButton('outline')}
        </>
      )}
    </div>
  );
}
