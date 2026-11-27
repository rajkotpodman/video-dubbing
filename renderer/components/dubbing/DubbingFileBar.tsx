/**
 * Workbench file bar: subtitle (required) + video (optional) + import from recent tasks + cue count,
 * with the main action cluster on the right (start/resume/export + progress, see DubbingActionBar).
 * File drag-and-drop is handled page-wide by DubbingPanel.
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FileText, Film, X, Loader2, History, ChevronDown } from 'lucide-react';
import type { UseDubbingReturn } from '../../hooks/useDubbing';
import type { WorkItem } from '../../../types/workItem';
import DubbingActionBar from './DubbingActionBar';

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

/** Candidates that can be imported from recent tasks: output subtitles (preferring translated) + optional source video. */
interface RecentImportCandidate {
  key: string;
  label: string;
  subtitlePath: string;
  videoPath?: string;
}

function collectRecentCandidates(items: WorkItem[]): RecentImportCandidate[] {
  const out: RecentImportCandidate[] = [];
  for (const item of items) {
    for (const f of item.pipelineFiles ?? []) {
      const subtitle = f.translatedSrtFile || f.srtFile;
      if (!subtitle) continue;
      out.push({
        key: `${item.id}:${f.uuid}`,
        label: `${f.fileName ?? baseName(f.filePath)} · ${baseName(subtitle)}`,
        subtitlePath: subtitle,
        videoPath: f.filePath,
      });
      if (out.length >= 20) return out;
    }
  }
  return out;
}

export default function DubbingFileBar({
  dub,
  hideExport = false,
  onReviewTiming,
}: {
  dub: UseDubbingReturn;
  hideExport?: boolean;
  onReviewTiming?: () => void;
}) {
  const { t } = useTranslation('dubbing');
  const {
    subtitlePath,
    videoPath,
    pickSubtitle,
    pickVideo,
    setSubtitlePath,
    setVideoPath,
    clearVideo,
    clearSubtitle,
    running,
    summary,
    loading,
  } = dub;
  const disabled =
    running ||
    dub.exporting ||
    dub.speakerUpdating ||
    loading ||
    dub.configBlocked;

  const [recent, setRecent] = useState<RecentImportCandidate[]>([]);
  useEffect(() => {
    window.ipc
      .invoke('getWorkItems')
      .then((items: WorkItem[]) =>
        setRecent(collectRecentCandidates(items ?? [])),
      )
      .catch(() => setRecent([]));
  }, []);

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2">
      {/* subtitle file */}
      <div className="flex items-center gap-1.5">
        <FileText className="h-4 w-4 text-muted-foreground" />
        {subtitlePath ? (
          <Badge
            variant="secondary"
            className="max-w-[260px] gap-1 font-normal"
          >
            <span className="truncate" title={subtitlePath}>
              {baseName(subtitlePath)}
            </span>
            <button
              onClick={clearSubtitle}
              disabled={disabled}
              aria-label={t('clearSubtitle')}
              className="ml-0.5 rounded hover:bg-muted"
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={pickSubtitle}
          >
            {t('selectSubtitle')}
          </Button>
        )}
      </div>

      {/* Video (optional) */}
      <div className="flex items-center gap-1.5">
        <Film className="h-4 w-4 text-muted-foreground" />
        {videoPath ? (
          <Badge
            variant="secondary"
            className="max-w-[260px] gap-1 font-normal"
          >
            <span className="truncate" title={videoPath}>
              {baseName(videoPath)}
            </span>
            <button
              onClick={clearVideo}
              disabled={disabled}
              aria-label={t('clearVideo')}
              className="ml-0.5 rounded hover:bg-muted"
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={pickVideo}
          >
            {t('selectVideoOptional')}
          </Button>
        )}
      </div>

      {/* Import from recent tasks */}
      {recent.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" disabled={disabled}>
              <History className="mr-1 h-3.5 w-3.5" />
              {t('importFromRecent')}
              <ChevronDown className="ml-0.5 h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-md">
            {recent.map((c) => (
              <DropdownMenuItem
                key={c.key}
                onClick={() => {
                  setSubtitlePath(c.subtitlePath);
                  if (c.videoPath) setVideoPath(c.videoPath);
                }}
              >
                <span className="truncate">{c.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {loading && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('loadingSubtitle')}
        </span>
      )}

      {summary.total > 0 && (
        <span className="text-xs text-muted-foreground">
          {t('cueSummary', {
            total: summary.total,
            generated: summary.generated,
            ready: summary.done,
          })}
          {summary.overlong > 0 && (
            <span className="ml-1 text-warning">
              {t('overlongCount', { count: summary.overlong })}
            </span>
          )}
          {summary.failed > 0 && (
            <span className="ml-1 text-destructive">
              {t('failedCount', { count: summary.failed })}
            </span>
          )}
        </span>
      )}

      {/* Top-right main action cluster: start/resume/rerun + export + progress */}
      {subtitlePath && (
        <div className="ml-auto">
          <DubbingActionBar
            dub={dub}
            hideExport={hideExport}
            onReviewTiming={onReviewTiming}
          />
        </div>
      )}
    </div>
  );
}
