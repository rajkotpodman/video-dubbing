import React, {
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
  useLayoutEffect,
  memo,
} from 'react';
import {
  measureElement,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual';
import { subtitleVirtualRange } from '../../lib/subtitleVirtualRange';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  ChevronUp,
  ChevronDown,
  AlertTriangle,
  Sparkles,
  Scissors,
  RotateCcw,
  Loader2,
  CheckCircle2,
  Combine,
  CircleStop,
  Trash2,
  X,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Subtitle } from '../../hooks/useSubtitles';
import { isMacPlatform } from '../../hooks/useHotkeys';
import { useTranslation } from 'next-i18next';
import TimeRangeEditor from './TimeRangeEditor';
import type { RetranslateControl } from '../../hooks/useRetranslateFailed';
import SpeakerCueControl from '../proofread/SpeakerCueControl';
import InlineAiReview from '../proofread/InlineAiReview';
import SubtitleHealth from '../proofread/SubtitleHealth';
import type { InlineAiControl } from '../../hooks/useInlineAi';
import {
  cueSnapshot,
  cueStructure,
  type InlineAiSuggestion,
} from '../../lib/inlineAi';
import type { SpeakerFilter } from '../proofread/SpeakerToolbar';
import {
  associateMissedSpeechWarnings,
  type MissedSpeechWarning,
} from '../../../types/missedSpeech';
import MissedSpeechControls, {
  missedSpeechDescription,
} from './MissedSpeechControls';
import {
  normalizeSpeakerIds,
  type SpeakerInfo,
} from '../../../types/proofreadData';

interface SubtitleListProps {
  /** Render the small review selection in its parent scroll area. */
  inline?: boolean;
  visibleIndices?: number[];
  failureFilter?: { enabled: boolean; onChange: (enabled: boolean) => void };
  hideDiagnostics?: boolean;
  sourceLanguage?: string;
  targetLanguage?: string;
  inlineAi?: InlineAiControl;
  mergedSubtitles: Subtitle[];
  missedSpeechWarnings?: MissedSpeechWarning[];
  onSeekMissedSpeech?: (startMs: number) => void;
  currentSubtitleIndex: number;
  shouldShowTranslation: boolean;
  handleSubtitleClick: (index: number) => void;
  handleSubtitleChange: (
    index: number,
    field: 'sourceContent' | 'targetContent',
    value: string,
  ) => void;
  onCommitRow?: () => void;
  isTranslationFailed: (subtitle: Subtitle) => boolean;
  getFailedTranslationIndices: () => number[];
  goToNextFailedTranslation: () => void;
  goToPreviousFailedTranslation: () => void;
  onCursorPositionChange?: (position: number) => void;
  onAiOptimizeClick?: (index: number) => void;
  onSplitClick?: (index: number) => void;
  onDeleteClick?: (index: number) => void;
  /** Inline time edit commit; returns error message (not applied) or null (applied) */
  onTimeChange?: (
    index: number,
    startSec: number,
    endSec: number,
  ) => string | null;
  /** Batch retranslation control for failed subtitles (retranslate button hidden if omitted) */
  retranslate?: RetranslateControl;
  /** Merge selected range [start, endExclusive); multi-select disabled if omitted */
  onMergeRange?: (start: number, endExclusive: number) => void;
  /** View preferences are uniformly controlled by parent (editor toolbar) */
  expandAll: boolean;
  fontScale: 's' | 'm' | 'l';
  speakers?: SpeakerInfo[];
  speakerFilter?: SpeakerFilter;
  onCueSpeakersChange?: (
    index: number,
    speakerIds: number[],
    primarySpeakerId?: number,
  ) => void;
  onCreateSpeaker?: (index: number) => number;
}

const emptySpeakers: SpeakerInfo[] = [];
const emptyWarnings: MissedSpeechWarning[] = [];

interface RowLabels {
  currentPlaying: string;
  translationFailedLabel: string;
  originalSubtitle: string;
  translatedSubtitle: string;
  translationFailedPlaceholder: string;
  aiOptimize: string;
  split: string;
  deleteRow: string;
  timeInvalidFormat: string;
  timeEditHint: string;
}

// Seconds -> compact time (m:ss or h:mm:ss), for compact rows
const compactTime = (seconds: number | undefined): string => {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0)
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
};

// Collapse multi-line text into single-line preview
const toPreview = (text: string | undefined): string =>
  (text || '').replace(/\s*\n\s*/g, ' ').trim();

interface SubtitleRowProps {
  sourceLanguage?: string;
  targetLanguage?: string;
  suggestion?: InlineAiSuggestion;
  suggestionStale: boolean;
  onAcceptAi: (index: number) => void;
  onDismissAi: (index: number) => void;
  onRetryAi: (index: number) => void;
  subtitle: Subtitle;
  index: number;
  isCurrent: boolean;
  isFailed: boolean;
  warningTitle?: string;
  isSelected: boolean;
  shouldShowTranslation: boolean;
  forceExpanded: boolean;
  fontScale: 's' | 'm' | 'l';
  showAiOptimize: boolean;
  showSplit: boolean;
  showDelete: boolean;
  labels: RowLabels;
  onRowClick: (index: number, shiftKey: boolean) => void;
  onFieldChange: (
    index: number,
    field: 'sourceContent' | 'targetContent',
    value: string,
  ) => void;
  onSelectionEvent: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  onSourceKeyDown: (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    index: number,
  ) => void;
  onTargetKeyDown: (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    index: number,
  ) => void;
  onAiOptimize: (index: number) => void;
  onSplit: (index: number) => void;
  onDelete: (index: number) => void;
  onTimeCommit: (
    index: number,
    startSec: number,
    endSec: number,
  ) => string | null;
  speakers: SpeakerInfo[];
  showSpeakerControl: boolean;
  onCueSpeakersChange?: (
    index: number,
    speakerIds: number[],
    primarySpeakerId?: number,
  ) => void;
  onCreateSpeaker?: (index: number) => number;
}

// Row component: compact single-line (default) / expanded edit (current row)
const SubtitleRow = memo(function SubtitleRow({
  sourceLanguage,
  targetLanguage,
  suggestion,
  suggestionStale,
  onAcceptAi,
  onDismissAi,
  onRetryAi,
  subtitle,
  index,
  isCurrent,
  isFailed,
  warningTitle,
  isSelected,
  shouldShowTranslation,
  forceExpanded,
  fontScale,
  showAiOptimize,
  showSplit,
  showDelete,
  labels,
  onRowClick,
  onFieldChange,
  onSelectionEvent,
  onSourceKeyDown,
  onTargetKeyDown,
  onAiOptimize,
  onSplit,
  onDelete,
  onTimeCommit,
  speakers,
  showSpeakerControl,
  onCueSpeakersChange,
  onCreateSpeaker,
}: SubtitleRowProps) {
  // Reduce visual noise on failed rows: red left border + warning icon instead of full red background
  const failedEdge = isFailed
    ? 'border-l-2 border-l-red-500'
    : warningTitle
      ? 'border-l-2 border-l-warning'
      : 'border-l-2 border-l-transparent';

  const warningIcon = warningTitle ? (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            aria-label={warningTitle}
            className="shrink-0 text-warning"
          >
            <AlertTriangle className="h-3 w-3" />
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-sm whitespace-pre-line">
          {warningTitle}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : null;

  const expanded = isCurrent || forceExpanded || !!suggestion;
  const bodyFont =
    fontScale === 's'
      ? 'text-[11px]'
      : fontScale === 'l'
        ? 'text-sm'
        : 'text-xs';

  if (!expanded) {
    const src = toPreview(subtitle.sourceContent);
    const tgt = shouldShowTranslation ? toPreview(subtitle.targetContent) : '';
    return (
      <div
        id={`subtitle-${index}`}
        className={`flex h-9 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs cursor-pointer transition-colors select-none ${
          isSelected ? 'bg-accent' : 'bg-card hover:bg-accent/50'
        } ${failedEdge}`}
        onClick={(e) => onRowClick(index, e.shiftKey)}
      >
        {isFailed && (
          <AlertTriangle className="h-3 w-3 flex-shrink-0 text-destructive" />
        )}
        {warningIcon}
        <span className="flex-shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
          #{subtitle.id} {compactTime(subtitle.startTimeInSeconds)}→
          {compactTime(subtitle.endTimeInSeconds)}
        </span>
        {showSpeakerControl && onCueSpeakersChange && onCreateSpeaker && (
          <SpeakerCueControl
            subtitle={subtitle}
            index={index}
            speakers={speakers}
            onChange={onCueSpeakersChange}
            onCreate={onCreateSpeaker}
          />
        )}
        <span
          className={`min-w-0 flex-1 truncate text-foreground/90 ${bodyFont}`}
        >
          {src}
          {tgt && <span className="text-muted-foreground"> / {tgt}</span>}
        </span>
        {isFailed && (
          <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-destructive" />
        )}
        <SubtitleHealth
          text={
            (shouldShowTranslation
              ? subtitle.targetContent
              : subtitle.sourceContent) || ''
          }
          start={subtitle.startTimeInSeconds}
          end={subtitle.endTimeInSeconds}
          language={shouldShowTranslation ? targetLanguage : sourceLanguage}
          compact
        />
      </div>
    );
  }

  return (
    <div
      id={`subtitle-${index}`}
      className={`rounded-md ${isCurrent ? 'bg-accent' : 'bg-card'} p-1.5 text-xs ${failedEdge}`}
      onClick={(e) => {
        // Expanded row: clicking anywhere in the row (including subtitle textareas) selects it and seeks the video.
        // Only buttons and time inputs handle their own clicks without seeking, to avoid interrupting those actions.
        const target = e.target as HTMLElement;
        if (target.closest('button, input')) return;
        // Also seek when clicking a textarea, without triggering row range selection, preserving native cursor/selection inside the textarea
        const inTextarea = !!target.closest('textarea');
        onRowClick(index, inTextarea ? false : e.shiftKey);
      }}
    >
      <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1">
          {isFailed && <AlertTriangle className="h-3 w-3 text-destructive" />}
          {warningIcon}
          <TimeRangeEditor
            rowId={subtitle.id}
            startEndTime={subtitle.startEndTime}
            onCommit={(startSec, endSec) =>
              onTimeCommit(index, startSec, endSec)
            }
            labels={{
              invalidFormat: labels.timeInvalidFormat,
              editHint: labels.timeEditHint,
            }}
            suffix={
              isCurrent
                ? `${labels.currentPlaying}${
                    isFailed ? ` ${labels.translationFailedLabel}` : ''
                  }`
                : ''
            }
          />
          {showSpeakerControl && onCueSpeakersChange && onCreateSpeaker && (
            <SpeakerCueControl
              subtitle={subtitle}
              index={index}
              speakers={speakers}
              onChange={onCueSpeakersChange}
              onCreate={onCreateSpeaker}
            />
          )}
        </div>
        <TooltipProvider delayDuration={200}>
          <div className="flex items-center gap-0.5">
            {showAiOptimize && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5"
                    aria-label={labels.aiOptimize}
                    onClick={(e) => {
                      e.stopPropagation();
                      onAiOptimize(index);
                    }}
                  >
                    <Sparkles className="h-3 w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{labels.aiOptimize}</TooltipContent>
              </Tooltip>
            )}
            {showSplit && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5"
                    aria-label={labels.split}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSplit(index);
                    }}
                  >
                    <Scissors className="h-3 w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{labels.split}</TooltipContent>
              </Tooltip>
            )}
            {showDelete && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5 hover:text-destructive"
                    aria-label={labels.deleteRow}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(index);
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{labels.deleteRow}</TooltipContent>
              </Tooltip>
            )}
          </div>
        </TooltipProvider>
      </div>

      <Textarea
        id={`subtitle-src-${index}`}
        data-subtitle-editor="source"
        aria-label={`${labels.originalSubtitle} ${index + 1}`}
        className={`mb-2 min-h-[24px] resize-none p-1 ${bodyFont}`}
        value={subtitle.sourceContent}
        onChange={(e) => onFieldChange(index, 'sourceContent', e.target.value)}
        onClick={onSelectionEvent}
        onKeyUp={onSelectionEvent}
        onKeyDown={(e) => onSourceKeyDown(e, index)}
        placeholder={labels.originalSubtitle}
      />

      {shouldShowTranslation && (
        <Textarea
          id={`subtitle-tgt-${index}`}
          data-subtitle-editor="target"
          aria-label={`${labels.translatedSubtitle} ${index + 1}`}
          className={`resize-none p-1 ${bodyFont} ${
            subtitle.targetContent ? 'min-h-[24px]' : 'min-h-[20px]'
          } ${
            isFailed ? 'border-destructive/40 focus:border-destructive' : ''
          }`}
          value={subtitle.targetContent || ''}
          onChange={(e) =>
            onFieldChange(index, 'targetContent', e.target.value)
          }
          onKeyDown={(e) => onTargetKeyDown(e, index)}
          placeholder={
            isFailed
              ? labels.translationFailedPlaceholder
              : labels.translatedSubtitle
          }
        />
      )}
      <div className="mt-1">
        <SubtitleHealth
          text={
            (shouldShowTranslation
              ? subtitle.targetContent
              : subtitle.sourceContent) || ''
          }
          start={subtitle.startTimeInSeconds}
          end={subtitle.endTimeInSeconds}
          language={shouldShowTranslation ? targetLanguage : sourceLanguage}
        />
      </div>
      {suggestion && (
        <InlineAiReview
          suggestion={suggestion}
          stale={suggestionStale}
          onAccept={() => onAcceptAi(index)}
          onDismiss={() => onDismissAi(index)}
          onRetry={() => onRetryAi(index)}
        />
      )}
    </div>
  );
});

const SubtitleList: React.FC<SubtitleListProps> = ({
  inline = false,
  sourceLanguage,
  targetLanguage,
  inlineAi,
  mergedSubtitles,
  missedSpeechWarnings = emptyWarnings,
  visibleIndices,
  failureFilter,
  hideDiagnostics = false,
  onSeekMissedSpeech,
  currentSubtitleIndex,
  shouldShowTranslation,
  handleSubtitleClick,
  handleSubtitleChange,
  onCommitRow,
  isTranslationFailed,
  getFailedTranslationIndices,
  goToNextFailedTranslation,
  goToPreviousFailedTranslation,
  onCursorPositionChange,
  onAiOptimizeClick,
  onSplitClick,
  onDeleteClick,
  onTimeChange,
  retranslate,
  onMergeRange,
  expandAll,
  fontScale,
  speakers = emptySpeakers,
  speakerFilter = 'all',
  onCueSpeakersChange,
  onCreateSpeaker,
}) => {
  const { t } = useTranslation('home');
  const hasSuggestions = !!inlineAi?.suggestions.size;
  const structure = useMemo(
    () => (hasSuggestions ? cueStructure(mergedSubtitles) : ''),
    [mergedSubtitles, hasSuggestions],
  );
  const aiRef = useRef(inlineAi);
  aiRef.current = inlineAi;
  const onAcceptAi = useCallback((index: number) => {
    aiRef.current?.accept(index);
  }, []);
  const onDismissAi = useCallback((index: number) => {
    aiRef.current?.dismiss(index);
  }, []);
  const onRetryAi = useCallback((index: number) => {
    void aiRef.current?.run(
      [index],
      aiRef.current.suggestions.get(index)?.intent,
      aiRef.current.suggestions.get(index)?.field,
    );
  }, []);
  const warnings = useMemo(
    () =>
      missedSpeechWarnings.length
        ? associateMissedSpeechWarnings(
            missedSpeechWarnings,
            mergedSubtitles.map((cue) => ({
              id: cue.id,
              startMs: (cue.startTimeInSeconds ?? 0) * 1000,
              endMs: (cue.endTimeInSeconds ?? 0) * 1000,
            })),
          )
        : [],
    [missedSpeechWarnings, mergedSubtitles],
  );
  const warningTitles = useMemo(() => {
    const result = new Map<string, string>();
    for (const warning of warnings) {
      const description = missedSpeechDescription(warning, t);
      for (const id of warning.cueIds)
        result.set(
          id,
          [result.get(id), description].filter(Boolean).join('\n'),
        );
    }
    return result;
  }, [warnings, t]);

  // Get the index of subtitles that failed to be translated
  const failedIndices = useMemo(
    () => getFailedTranslationIndices(),
    [getFailedTranslationIndices, mergedSubtitles],
  );
  const hasFailedTranslations = failedIndices.length > 0;

  // Failed-only filter: record baseline N0 when enabled, and show "Processed x/N0" as failed rows decrease
  const [localFailedOnly, setFailedOnly] = useState(false);
  const failedOnly = failureFilter?.enabled ?? localFailedOnly;
  const [failedBaseline, setFailedBaseline] = useState(0);

  const handleFailedOnlyChange = useCallback(
    (on: boolean) => {
      setFailedOnly(on);
      failureFilter?.onChange(on);
      setFailedBaseline(on ? failedIndices.length : 0);
    },
    [failedIndices.length, failureFilter],
  );

  const processedCount = Math.max(0, failedBaseline - failedIndices.length);

  // Pin the failing row being edited: after filling in the translation, the row stops being "failed",
  // but must stay in the filtered view until the user switches away, otherwise the input box unmounts on the first keystroke.
  const pinnedIndexRef = useRef(-1);
  const lastCurrentRef = useRef(-2);
  if (lastCurrentRef.current !== currentSubtitleIndex) {
    lastCurrentRef.current = currentSubtitleIndex;
    pinnedIndexRef.current =
      currentSubtitleIndex >= 0 && failedIndices.includes(currentSubtitleIndex)
        ? currentSubtitleIndex
        : -1;
  }

  const speakerFilteredIndices = useMemo(() => {
    if (speakerFilter === 'all') return null;
    return mergedSubtitles
      .map((subtitle, index) => {
        const ids = normalizeSpeakerIds(subtitle.speakerIds);
        if (speakerFilter === 'unassigned')
          return ids.length === 0 ? index : -1;
        if (speakerFilter === 'overlap') return ids.length > 1 ? index : -1;
        const speakerId = Number(speakerFilter.slice('speaker:'.length));
        return ids.includes(speakerId) ? index : -1;
      })
      .filter((index) => index >= 0);
  }, [mergedSubtitles, speakerFilter]);
  const speakerFilteredSet = useMemo(
    () => (speakerFilteredIndices ? new Set(speakerFilteredIndices) : null),
    [speakerFilteredIndices],
  );

  // Filter mapping: null = no filtering (virtual index equals real index)
  const pinned = pinnedIndexRef.current;
  const displayIndices = useMemo(() => {
    if (visibleIndices) return visibleIndices;
    if (!failedOnly) return speakerFilteredIndices;
    const failedDisplayIndices =
      pinned >= 0 && !failedIndices.includes(pinned)
        ? [...failedIndices, pinned].sort((a, b) => a - b)
        : failedIndices;
    return speakerFilteredSet
      ? failedDisplayIndices.filter((index) => speakerFilteredSet.has(index))
      : failedDisplayIndices;
  }, [
    visibleIndices,
    failedOnly,
    failedIndices,
    pinned,
    speakerFilteredIndices,
    speakerFilteredSet,
  ]);
  const displayCount = displayIndices
    ? displayIndices.length
    : mergedSubtitles.length;

  // scroll container reference
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // Skip automatic scrolling once when the user actively clicks a subtitle: the clicked subtitle is already in view,
  // Triggering automatic scrolling again will cause the list to jump.
  const skipNextAutoScrollRef = useRef(false);

  // Latest callback ref: row callbacks dispatch through this so row props stay stable and memo takes effect
  const latestRef = useRef({
    handleSubtitleClick,
    handleSubtitleChange,
    onCursorPositionChange,
    onAiOptimizeClick,
    onSplitClick,
    onDeleteClick,
    onTimeChange,
    currentSubtitleIndex,
    onCommitRow,
  });
  latestRef.current = {
    handleSubtitleClick,
    handleSubtitleChange,
    onCursorPositionChange,
    onAiOptimizeClick,
    onSplitClick,
    onDeleteClick,
    onTimeChange,
    currentSubtitleIndex,
    onCommitRow,
  };

  // A new key function invalidates TanStack's measurements for every cue.
  // Scrolling must only measure visible rows, including filtered views.
  const getItemKey = useCallback(
    (index: number) => (displayIndices ? displayIndices[index] : index),
    [displayIndices],
  );
  const suggestions = inlineAi?.suggestions;
  const rangeExtractor = useCallback(
    (range: Range) =>
      subtitleVirtualRange(range, (listIndex) => {
        const index = displayIndices ? displayIndices[listIndex] : listIndex;
        return (
          expandAll ||
          index === currentSubtitleIndex ||
          !!suggestions?.has(index)
        );
      }),
    [displayIndices, expandAll, currentSubtitleIndex, suggestions],
  );
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    enabled: !inline,
    directDomUpdates: true,
    count: displayCount,
    getScrollElement: () => scrollContainerRef.current,
    // Compact rows are 36px + 4px spacing, including speaker badges.
    // Exact estimates avoid recalculating the remaining 10000 rows as each
    // new compact row enters view; expanded rows are measured dynamically.
    estimateSize: () => 40,
    // New compact rows have a fixed height. Avoid a synchronous layout read
    // for each mount; expanded/editing/Diff rows still use ResizeObserver.
    measureElement: (element, entry, instance) =>
      element.dataset.compact === 'true'
        ? 40
        : measureElement(element, entry, instance),
    overscan: 10,
    rangeExtractor,
    // Use real index as key so filter toggles and measurement cache still match rows as failed rows decrease
    getItemKey,
  });
  const focusRequest = useRef<{ index: number; field: 'src' | 'tgt' } | null>(
    null,
  );
  const displayRef = useRef(displayIndices);
  displayRef.current = displayIndices;
  const countRef = useRef(mergedSubtitles.length);
  countRef.current = mergedSubtitles.length;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;
  useLayoutEffect(() => {
    const request = focusRequest.current;
    if (!request) return;
    if (request.index !== currentSubtitleIndex) {
      focusRequest.current = null;
      return;
    }
    const field = document.getElementById(
      `subtitle-${request.field}-${request.index}`,
    ) as HTMLTextAreaElement | null;
    if (field) {
      focusRequest.current = null;
      field.focus({ preventScroll: true });
      if (inline) field.scrollIntoView({ block: 'nearest' });
      field.select();
    }
  });

  // Reset offscreen estimates when the presentation changes, and restore the
  // mounted heights before paint. measureElement may skip reads while scrolling;
  // unchanged AI/editing rows will never trigger ResizeObserver to fill that gap.
  // Batch the reads before resizeItem writes positions to avoid layout thrashing.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (inline || !container) return;
    const sizes = Array.from(
      container.querySelectorAll<HTMLElement>('[data-index]'),
      (node) => ({
        index: Number(node.dataset.index),
        height: node.dataset.compact === 'true' ? 40 : node.offsetHeight,
      }),
    );
    virtualizer.measure();
    sizes.forEach(({ index, height }) => virtualizer.resizeItem(index, height));
  }, [expandAll, fontScale, virtualizer, inline]);

  // Multi-selection range (normalized [lo, hi], inclusive); anchor is the row of the last normal click
  const [selRange, setSelRange] = useState<[number, number] | null>(null);
  const selAnchorRef = useRef(-1);
  const selectionEnabled =
    !!onMergeRange && !failedOnly && speakerFilter === 'all';

  // Row click: normal click = select + expand + seek video (via existing sync) and clear selection;
  // Shift+Click = extend selection only (no expand, no seek); falls back to normal click in failed-only view
  const onRowClick = useCallback(
    (index: number, shiftKey: boolean) => {
      if (shiftKey && selectionEnabled) {
        const anchor =
          selAnchorRef.current >= 0
            ? selAnchorRef.current
            : latestRef.current.currentSubtitleIndex >= 0
              ? latestRef.current.currentSubtitleIndex
              : index;
        selAnchorRef.current = anchor;
        setSelRange([Math.min(anchor, index), Math.max(anchor, index)]);
        return;
      }
      selAnchorRef.current = index;
      setSelRange(null);
      if (index !== latestRef.current.currentSubtitleIndex) {
        skipNextAutoScrollRef.current = true;
      }
      latestRef.current.handleSubtitleClick(index);
    },
    [selectionEnabled],
  );

  // Esc clear selection
  useEffect(() => {
    if (!selRange) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelRange(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selRange]);

  // Clear selection when subtitle count changes (merge/split) since indices shift and invalidate the range
  const subtitleCount = mergedSubtitles.length;
  useEffect(() => {
    setSelRange(null);
    selAnchorRef.current = -1;
  }, [subtitleCount]);

  // Merge selection: backend expects half-open slice(start, endExclusive)
  const selCount = selRange ? selRange[1] - selRange[0] + 1 : 0;
  const handleMergeSelection = useCallback(() => {
    if (!selRange || selRange[1] <= selRange[0]) return;
    onMergeRange?.(selRange[0], selRange[1] + 1);
    selAnchorRef.current = -1;
    setSelRange(null);
  }, [selRange, onMergeRange]);

  const onFieldChange = useCallback(
    (
      index: number,
      field: 'sourceContent' | 'targetContent',
      value: string,
    ) => {
      latestRef.current.handleSubtitleChange(index, field, value);
    },
    [],
  );

  // Cursor position change (used by split feature)
  const onSelectionEvent = useCallback(
    (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const target = e.target as HTMLTextAreaElement;
      latestRef.current.onCursorPositionChange?.(target.selectionStart || 0);
    },
    [],
  );

  // Tab/Shift+Tab: switch focus between source and translation within the same row (prevent browser default tab order)
  const focusRowField = (index: number, field: 'src' | 'tgt') => {
    const el = document.getElementById(
      `subtitle-${field}-${index}`,
    ) as HTMLTextAreaElement | null;
    if (el) {
      el.focus();
      el.select?.();
    }
  };

  const advanceRow = useCallback(
    (
      e: React.KeyboardEvent<HTMLTextAreaElement>,
      index: number,
      field: 'src' | 'tgt',
    ) => {
      if (
        e.nativeEvent.isComposing ||
        e.repeat ||
        e.key !== 'Enter' ||
        e.altKey ||
        e.shiftKey ||
        (isMacPlatform() ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)
      )
        return false;
      e.preventDefault();
      latestRef.current.onCommitRow?.();
      const indices = displayRef.current;
      const position = indices ? indices.indexOf(index) : index;
      const next = indices ? indices[position + 1] : index + 1;
      if (position < 0 || next === undefined || next >= countRef.current)
        return true;
      focusRequest.current = { index: next, field };
      skipNextAutoScrollRef.current = false;
      virtualizerRef.current.scrollToIndex(position + 1, { align: 'auto' });
      latestRef.current.handleSubtitleClick(next);
      return true;
    },
    [],
  );

  const onSourceKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>, index: number) => {
      if (
        advanceRow(e, index, 'src') ||
        e.nativeEvent.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      )
        return;
      if (e.key === 'Tab' && !e.shiftKey && shouldShowTranslation) {
        e.preventDefault();
        focusRowField(index, 'tgt');
      }
    },
    [shouldShowTranslation, advanceRow],
  );

  const onTargetKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>, index: number) => {
      if (
        advanceRow(e, index, 'tgt') ||
        e.nativeEvent.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      )
        return;
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        focusRowField(index, 'src');
      }
    },
    [advanceRow],
  );

  const onAiOptimize = useCallback((index: number) => {
    latestRef.current.onAiOptimizeClick?.(index);
  }, []);

  const onSplit = useCallback((index: number) => {
    latestRef.current.onSplitClick?.(index);
  }, []);

  const onDelete = useCallback((index: number) => {
    latestRef.current.onDeleteClick?.(index);
  }, []);

  const onTimeCommit = useCallback(
    (index: number, startSec: number, endSec: number): string | null => {
      return latestRef.current.onTimeChange?.(index, startSec, endSec) ?? null;
    },
    [],
  );

  // Row labels (memoized to keep references stable)
  const labels = useMemo<RowLabels>(
    () => ({
      currentPlaying: t('currentPlaying'),
      translationFailedLabel: t('translationFailedLabel'),
      originalSubtitle: t('originalSubtitle'),
      translatedSubtitle: t('translatedSubtitle'),
      translationFailedPlaceholder: t('translationFailedPlaceholder'),
      aiOptimize: t('aiOptimize'),
      split: t('split'),
      deleteRow: t('delete'),
      timeInvalidFormat: t('timeEditInvalidFormat'),
      timeEditHint: t('timeEditHint'),
    }),
    [t],
  );

  // Auto-scroll to current subtitle (active during playback follow / failed translation jump / arrow navigation).
  // Subtitles actively clicked by the user do not scroll; wait one frame for expanded row measurement before positioning.
  // Filter mode maps real index to list position; skip scrolling if not in the list.
  useEffect(() => {
    if (inline) return;
    if (skipNextAutoScrollRef.current) {
      skipNextAutoScrollRef.current = false;
      return;
    }
    if (currentSubtitleIndex < 0) return;
    const listIndex = displayIndices
      ? displayIndices.indexOf(currentSubtitleIndex)
      : currentSubtitleIndex;
    if (listIndex < 0) return;
    const frame = requestAnimationFrame(() => {
      virtualizer.scrollToIndex(listIndex, { align: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
    // displayIndices content changes as failed rows update; only reposition when current row or filter toggle changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSubtitleIndex, failedOnly, speakerFilter, virtualizer, inline]);

  const virtualItems = inline
    ? Array.from({ length: displayCount }, (_, index) => ({
        index,
        key: getItemKey(index),
      }))
    : virtualizer.getVirtualItems();

  return (
    <div
      className={`${inline ? '' : 'h-full overflow-hidden'} flex min-w-0 flex-col rounded-md bg-card`}
    >
      {!hideDiagnostics && (
        <MissedSpeechControls warnings={warnings} onSeek={onSeekMissedSpeech} />
      )}
      {/* Status/failed action bar (view controls moved up to the edit toolbar; wraps on narrow widths to avoid overlap).
          Transcription-only mode has no translation status or failed actions, so hide the entire row to avoid an empty bar. */}
      {shouldShowTranslation && !hideDiagnostics && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 p-2 bg-muted/40 flex-shrink-0">
          <div className="flex min-w-0 items-center gap-3 text-sm text-muted-foreground">
            <>
              <div className="flex flex-shrink-0 items-center gap-1.5">
                {failedIndices.length === 0 ? (
                  <CheckCircle2 className="h-4 w-4 text-success" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-warning" />
                )}
                <span className="tabular-nums">
                  {t('transStatTotal', { count: mergedSubtitles.length })}
                  {' · '}
                  {t('transStatSuccess', {
                    count: mergedSubtitles.length - failedIndices.length,
                  })}
                  {' · '}
                  <span
                    className={
                      failedIndices.length > 0
                        ? 'text-destructive font-semibold'
                        : ''
                    }
                  >
                    {t('transStatFailed', { count: failedIndices.length })}
                  </span>
                </span>
              </div>
              {(hasFailedTranslations || failedOnly) && (
                <label className="flex flex-shrink-0 cursor-pointer select-none items-center gap-1.5 text-xs">
                  <Switch
                    checked={failedOnly}
                    onCheckedChange={handleFailedOnlyChange}
                    className="scale-75"
                  />
                  {t('failedOnlyLabel')}
                </label>
              )}
              {failedOnly && failedBaseline > 0 && (
                <span className="flex-shrink-0 text-xs tabular-nums">
                  {t('failedProcessedProgress')
                    .replace('{{done}}', String(processedCount))
                    .replace('{{total}}', String(failedBaseline))}
                </span>
              )}
            </>
          </div>
          <div className="flex flex-shrink-0 items-center gap-1.5">
            {shouldShowTranslation &&
              retranslate &&
              hasFailedTranslations &&
              (retranslate.running ? (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span className="tabular-nums">
                    {retranslate.done}/{retranslate.total}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 px-2 text-xs"
                    onClick={retranslate.cancel}
                    disabled={retranslate.cancelling}
                  >
                    <CircleStop className="h-4 w-4" />
                    {retranslate.cancelling ? t('cancelling') : t('cancel')}
                  </Button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={retranslate.start}
                >
                  <RotateCcw className="mr-1 h-3 w-3" />
                  {t('retranslateFailedBtn').replace(
                    '{{count}}',
                    String(failedIndices.length),
                  )}
                </Button>
              ))}
            {shouldShowTranslation && hasFailedTranslations && (
              <div className="flex gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={goToPreviousFailedTranslation}
                  className="h-7 px-2"
                >
                  <ChevronUp className="h-3 w-3" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={goToNextFailedTranslation}
                  className="h-7 px-2"
                >
                  <ChevronDown className="h-3 w-3" />
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Multi-selection action bar: shown after Shift+Click selects a contiguous range */}
      {selRange && selCount >= 2 && (
        <div className="flex items-center justify-between gap-2 border-b bg-accent/40 p-2 flex-shrink-0">
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('selectionInfo', {
              count: selCount,
              from: selRange[0] + 1,
              to: selRange[1] + 1,
            })}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              variant="default"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={handleMergeSelection}
            >
              <Combine className="mr-1 h-3 w-3" />
              {t('mergeSelected', { count: selCount })}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs"
              onClick={() => setSelRange(null)}
            >
              <X className="h-4 w-4" />
              {t('clearSelection')}
            </Button>
          </div>
        </div>
      )}

      {/* Subtitle list (virtualized; shows filtered view in failed-only mode) */}
      <div
        className={inline ? '' : 'min-h-0 flex-1 overflow-y-auto'}
        ref={scrollContainerRef}
      >
        {displayCount === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
            <CheckCircle2 className="h-8 w-8 text-success" />
            <span>
              {failedOnly ? t('failedAllClear') : t('speakers.filterEmpty')}
            </span>
            {failedOnly && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-3 text-xs"
                onClick={() => handleFailedOnlyChange(false)}
              >
                {t('showAllSubtitles')}
              </Button>
            )}
          </div>
        ) : (
          <div
            className="relative w-full"
            ref={inline ? undefined : virtualizer.containerRef}
          >
            {virtualItems.map((virtualItem) => {
              const index = displayIndices
                ? displayIndices[virtualItem.index]
                : virtualItem.index;
              const subtitle = mergedSubtitles[index];
              if (subtitle === undefined) return null;
              return (
                <div
                  key={virtualItem.key}
                  data-index={virtualItem.index}
                  data-compact={
                    index !== currentSubtitleIndex &&
                    !expandAll &&
                    !inlineAi?.suggestions.get(index)
                  }
                  ref={inline ? undefined : virtualizer.measureElement}
                  className={`${inline ? '' : 'absolute left-0 top-0'} w-full px-1 pb-1`}
                  style={{ contain: 'layout style' }}
                >
                  <SubtitleRow
                    sourceLanguage={sourceLanguage}
                    targetLanguage={targetLanguage}
                    suggestion={inlineAi?.suggestions.get(index)}
                    suggestionStale={
                      !!inlineAi?.suggestions.get(index) &&
                      (inlineAi.suggestions.get(index)!.structure !==
                        structure ||
                        inlineAi.suggestions.get(index)!.snapshot !==
                          cueSnapshot(subtitle))
                    }
                    onAcceptAi={onAcceptAi}
                    onDismissAi={onDismissAi}
                    onRetryAi={onRetryAi}
                    subtitle={subtitle}
                    index={index}
                    isCurrent={index === currentSubtitleIndex}
                    isFailed={isTranslationFailed(subtitle)}
                    warningTitle={warningTitles.get(subtitle.id)}
                    isSelected={
                      !!selRange && index >= selRange[0] && index <= selRange[1]
                    }
                    shouldShowTranslation={shouldShowTranslation}
                    forceExpanded={expandAll}
                    fontScale={fontScale}
                    showAiOptimize={!!onAiOptimizeClick}
                    showSplit={!!onSplitClick}
                    showDelete={!!onDeleteClick}
                    labels={labels}
                    onRowClick={onRowClick}
                    onFieldChange={onFieldChange}
                    onSelectionEvent={onSelectionEvent}
                    onSourceKeyDown={onSourceKeyDown}
                    onTargetKeyDown={onTargetKeyDown}
                    onAiOptimize={onAiOptimize}
                    onSplit={onSplit}
                    onDelete={onDelete}
                    onTimeCommit={onTimeCommit}
                    speakers={speakers}
                    showSpeakerControl={speakers.length > 0}
                    onCueSpeakersChange={onCueSpeakersChange}
                    onCreateSpeaker={onCreateSpeaker}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default SubtitleList;
