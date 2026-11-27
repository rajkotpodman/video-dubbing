/**
 * Subtitle management in independent proofreading mode Hook
 * Does not depend on IFiles; receives file paths directly
 */

import {
  useState,
  useEffect,
  useCallback,
  useRef,
  useLayoutEffect,
  useMemo,
} from 'react';
import path from 'path';
import {
  emptyQualityReview,
  parseQualityReview,
  type QualityReviewState,
  type QualityIssue,
} from '../../types/qualityReview';
import { validCueRange } from '../lib/waveformEditing';
import { qualityCheckSteps } from '../lib/qualityChecks';
import {
  buildPreviewTrackSpecs,
  type PreviewTrackSpec,
} from '../lib/subtitlePreview';
import { toast } from 'sonner';
import { useTranslation } from 'next-i18next';
import { Subtitle, SubtitleStats, PlayerSubtitleTrack } from './useSubtitles';
import { useSubtitleHistory, computeRangeDiff } from './useSubtitleHistory';
import { mergeSpeakerIds } from '../../types/speakerDiarization';
import {
  proofreadDraftKey,
  readProofreadDraft,
  writeProofreadDraft,
  clearProofreadDraft,
  type ProofreadDraft,
} from '../lib/proofreadDraft';
import {
  normalizeMissedSpeechWarnings,
  type MissedSpeechWarning,
} from '../../types/missedSpeech';
import {
  SPEAKER_COLOR_PALETTE,
  countSpeakerCues,
  createDefaultSpeaker,
  moveSpeakerAssignments,
  nextSpeakerId,
  normalizePrimarySpeakerId,
  normalizeSpeakerAssignment,
  normalizeSpeakerIds,
  sanitizeSpeakerDisplayName,
  speakerListsEqual,
  type SpeakerInfo,
} from '../../types/proofreadData';

interface StandaloneSubtitlesConfig {
  videoPath?: string;
  sourceSubtitlePath?: string;
  targetSubtitlePath?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  finalTargetSubtitlePath?: string; // Target translation file (user-configured format, possibly bilingual)
  translateContent?: string; // Translation content formatting
  proofreadDataFile?: string;
}

// Convert time string to seconds
const timeToSeconds = (timeStr: string): number => {
  const parts = timeStr.replace(',', '.').split(':');
  if (parts.length !== 3) return 0;
  const hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  const seconds = parseFloat(parts[2]);
  return hours * 3600 + minutes * 60 + seconds;
};

// extracts the start and end times from a time range string
const parseTimeRange = (timeRange: string): { start: number; end: number } => {
  const times = timeRange.split(' --> ');
  if (times.length !== 2) return { start: 0, end: 0 };
  return {
    start: timeToSeconds(times[0]),
    end: timeToSeconds(times[1]),
  };
};

// Normalize id to "index + 1": clone only rows whose id changed (called after merge/split/undo/redo)
const renormalizeIds = (arr: Subtitle[]): Subtitle[] =>
  arr.map((sub, idx) => {
    const id = String(idx + 1);
    return sub.id === id ? sub : { ...sub, id };
  });

// Convert seconds to SRT timestamp string (HH:MM:SS,mmm)
const secondsToTime = (seconds: number): string => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = (seconds % 60).toFixed(3);
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.padStart(6, '0').replace('.', ',')}`;
};

// Time equality tolerance (SRT precision is milliseconds)
const TIME_EPSILON = 0.0005;

// How long after editing is paused to rebuild the player subtitle preview
const PREVIEW_DEBOUNCE_MS = 250;

export const useStandaloneSubtitles = (
  input: StandaloneSubtitlesConfig,
  isOpen: boolean,
  qualityEnabled = false,
) => {
  const { t } = useTranslation('home');
  const translateRef = useRef(t);
  translateRef.current = t;
  const config = useMemo(
    () => ({ ...input }),
    [
      input.videoPath,
      input.sourceSubtitlePath,
      input.targetSubtitlePath,
      input.sourceLanguage,
      input.targetLanguage,
      input.finalTargetSubtitlePath,
      input.translateContent,
      input.proofreadDataFile,
    ],
  );
  const documentKey = JSON.stringify([config, isOpen, qualityEnabled]);
  const activeKey = useRef(documentKey);
  activeKey.current = documentKey;
  const loadVersion = useRef(0);
  const loadedKey = useRef<string | null>(null);
  const [loadedDocument, setLoadedDocument] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const tracksRef = useRef<PlayerSubtitleTrack[]>([]);
  // Content signature of the published preview; null means not published yet (document just loaded or released)
  const previewSignature = useRef<string | null>(null);
  const [mergedSubtitles, setMergedSubtitles] = useState<Subtitle[]>([]);
  const [videoPath, setVideoPath] = useState<string>('');
  const [currentSubtitleIndex, setCurrentSubtitleIndex] = useState(-1);
  const [previousSubtitleIndex, setPreviousSubtitleIndex] = useState(-1);
  const [videoInfo, setVideoInfo] = useState({ fileName: '', extension: '' });
  const [hasTranslationFile, setHasTranslationFile] = useState(false);
  const [subtitleTracksForPlayer, setSubtitleTracksForPlayer] = useState<
    PlayerSubtitleTrack[]
  >([]);
  const [loading, setIsLoading] = useState(false);
  const isLoading = isOpen && (loading || loadedDocument !== documentKey);
  const [speakers, setSpeakers] = useState<SpeakerInfo[]>([]);
  const [missedSpeechWarnings, setMissedSpeechWarnings] = useState<
    MissedSpeechWarning[]
  >([]);
  const speakersRef = useRef<SpeakerInfo[]>([]);
  const [embedSpeakerNames, setEmbedSpeakerNames] = useState(false);

  // Undo/redo history (command pattern: range diff command stack)
  const history = useSubtitleHistory();
  const [qualityReview, setQualityState] = useState(emptyQualityReview);
  const qualityRef = useRef(qualityReview);
  const [qualityLoadError, setQualityLoadError] = useState('');
  const qualityErrorRef = useRef('');
  const qualityLocallyChanged = useRef(false);
  const savedDocument = useRef<{
    subtitles: Subtitle[];
    speakers: SpeakerInfo[];
    embed: boolean;
  } | null>(null);
  const applyQuality = useCallback((value: QualityReviewState) => {
    qualityRef.current = value;
    setQualityState(value);
  }, []);

  // Synchronous mirror of the subtitle array: all mutations go through applySubtitles,
  // read by synchronous logic such as command construction / merge windows to avoid relying on async setState
  const subtitlesRef = useRef<Subtitle[]>([]);

  // Character-by-character edit merge window: consecutive input on the same row and field merges into one undo command
  const pendingEditRef = useRef<{
    index: number;
    field: 'sourceContent' | 'targetContent';
    before: Subtitle;
  } | null>(null);

  // Are there any unsaved changes since the last save?
  const [isDirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setIsDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    setDirtyState(dirty);
  }, []);
  const getIsDirty = useCallback(() => dirtyRef.current, []);
  const [saveStatus, setSaveStatus] = useState<
    'idle' | 'saving' | 'saved' | 'save_error'
  >('idle');
  const [saveError, setSaveError] = useState('');
  const [recoveryDraft, setRecoveryDraft] = useState<ProofreadDraft | null>(
    null,
  );
  const [draftStorageFailed, setDraftStorageFailed] = useState(false);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const embedSpeakerNamesRef = useRef(embedSpeakerNames);
  embedSpeakerNamesRef.current = embedSpeakerNames;
  const draftKey = proofreadDraftKey(config);

  useEffect(() => {
    if (saveStatus !== 'saved') return;
    const timer = setTimeout(() => setSaveStatus('idle'), 3000);
    return () => clearTimeout(timer);
  }, [saveStatus]);

  const useDraftEffect =
    typeof window === 'undefined' ? useEffect : useLayoutEffect;
  useDraftEffect(() => {
    if (
      !isDirty ||
      isLoading ||
      recoveryDraft ||
      loadedKey.current !== documentKey
    )
      return;
    setDraftStorageFailed(
      !writeProofreadDraft(draftKey, {
        subtitles: mergedSubtitles,
        speakers,
        embedSpeakerNames,
        ...(qualityEnabled ? { qualityReview } : {}),
        savedAt: Date.now(),
      }),
    );
    if (saveStatus === 'saved') setSaveStatus('idle');
  }, [
    draftKey,
    isDirty,
    isLoading,
    recoveryDraft,
    mergedSubtitles,
    speakers,
    embedSpeakerNames,
    qualityReview,
    qualityEnabled,
    saveStatus,
    documentKey,
  ]);

  // Cursor position (for split feature)
  const cursorPositionRef = useRef(0);

  // Are there translated subtitles?
  const shouldShowTranslation = !!config.targetSubtitlePath;

  // Unified setter: update mirror ref and state synchronously
  const applySubtitles = useCallback((next: Subtitle[]) => {
    subtitlesRef.current = next;
    setMergedSubtitles(next);
  }, []);

  const applySpeakers = useCallback((next: SpeakerInfo[]) => {
    speakersRef.current = next;
    setSpeakers(next);
  }, []);

  // Read the latest subtitle array (used for backfill after async flows finish to avoid stale snapshots)
  const getSubtitles = useCallback(() => subtitlesRef.current, []);

  // Read subtitle file
  const validateRows = (rows: unknown): Subtitle[] => {
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => {
        if (
          !row ||
          typeof row.startEndTime !== 'string' ||
          !Array.isArray(row.content) ||
          !row.content.every((line: unknown) => typeof line === 'string')
        )
          return false;
        const { start, end } = parseTimeRange(row.startEndTime);
        return (
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          start >= 0 &&
          end > start
        );
      })
    )
      throw new Error('INVALID_SUBTITLE_RESPONSE');
    return rows;
  };
  const readSubtitleFile = async (filePath: string): Promise<Subtitle[]> => {
    const result = await window.ipc.invoke('readSubtitleFile', {
      filePath,
      strict: true,
    });
    return validateRows(result);
  };

  const readProofreadDataFile = async (
    filePath: string,
  ): Promise<{
    subtitles: Subtitle[];
    speakers: SpeakerInfo[];
    missedSpeechWarnings?: MissedSpeechWarning[];
  }> => {
    const result = await window.ipc.invoke('readProofreadDataFile', {
      filePath,
      strict: true,
    });
    if (Array.isArray(result)) {
      return { subtitles: validateRows(result), speakers: [] };
    }
    if (!result || !Array.isArray(result.speakers))
      throw new Error('INVALID_PROOFREAD_RESPONSE');
    const localizedSpeakers = result.speakers.map((speaker: SpeakerInfo) =>
      speaker.autoName
        ? {
            ...speaker,
            displayName: translateRef.current('speakers.defaultName', {
              number: speaker.id,
            }),
          }
        : speaker,
    );
    return {
      subtitles: validateRows(result.subtitles),
      speakers: localizedSpeakers,
      missedSpeechWarnings: normalizeMissedSpeechWarnings(
        result?.missedSpeechWarnings,
      ),
    };
  };

  const releaseTracks = useCallback(() => {
    tracksRef.current.forEach((track) => URL.revokeObjectURL(track.src));
    tracksRef.current = [];
    previewSignature.current = null;
    setSubtitleTracksForPlayer([]);
  }, []);

  // Publish new preview tracks: replace and revoke old URLs only after all succeed; keep existing preview on failure
  const publishPreview = useCallback((specs: PreviewTrackSpec[]) => {
    const created: PlayerSubtitleTrack[] = [];
    try {
      for (const spec of specs) {
        created.push({
          kind: 'subtitles',
          src: URL.createObjectURL(new Blob([spec.vtt], { type: 'text/vtt' })),
          srcLang: spec.srcLang,
          label: spec.label,
          default: spec.default,
        });
      }
    } catch (error) {
      created.forEach((track) => URL.revokeObjectURL(track.src));
      throw error;
    }
    tracksRef.current.forEach((track) => URL.revokeObjectURL(track.src));
    tracksRef.current = created;
    setSubtitleTracksForPlayer(created);
  }, []);

  // Load file
  const loadFiles = useCallback(async () => {
    if (!isOpen || (dirtyRef.current && loadedKey.current === documentKey))
      return;
    const version = ++loadVersion.current;
    const current = () =>
      version === loadVersion.current && activeKey.current === documentKey;
    loadedKey.current = null;
    releaseTracks();
    setMissedSpeechWarnings([]);
    setLoadError('');
    applyQuality(emptyQualityReview());
    qualityLocallyChanged.current = false;
    setQualityLoadError('');
    qualityErrorRef.current = '';
    savedDocument.current = null;
    applySubtitles([]);
    applySpeakers([]);
    setCurrentSubtitleIndex(-1);
    setPreviousSubtitleIndex(-1);
    setHasTranslationFile(false);
    setEmbedSpeakerNames(false);
    setVideoPath(config.videoPath || '');
    history.reset();
    pendingEditRef.current = null;
    setIsDirty(false);
    setSaveStatus('idle');
    setSaveError('');
    setRecoveryDraft(null);
    setDraftStorageFailed(false);
    setIsLoading(true);
    try {
      if (!config.sourceSubtitlePath)
        throw new Error('SOURCE_SUBTITLE_REQUIRED');
      if (
        config.sourceSubtitlePath === config.targetSubtitlePath ||
        config.sourceSubtitlePath === config.finalTargetSubtitlePath
      )
        throw new Error(translateRef.current('proofreadImportState.sameFile'));

      // Read source subtitles
      const proofreadData = config.proofreadDataFile
        ? await readProofreadDataFile(config.proofreadDataFile)
        : { subtitles: [], speakers: [] };
      if (!current()) return;
      const proofreadDataSubtitles = proofreadData.subtitles;
      const sourceSubtitles = config.proofreadDataFile
        ? proofreadDataSubtitles
        : await readSubtitleFile(config.sourceSubtitlePath);
      if (!current()) return;

      // Read translated subtitles
      let translatedSubtitles: Subtitle[] = [];
      if (!config.proofreadDataFile && config.targetSubtitlePath) {
        translatedSubtitles = await readSubtitleFile(config.targetSubtitlePath);
      }
      if (!current()) return;

      // Merge subtitles
      if (translatedSubtitles.length > sourceSubtitles.length)
        throw new Error(
          translateRef.current('proofreadLoad.extraTranslations'),
        );
      if (sourceSubtitles.length > 0) {
        const translatedMap = new Map<
          string,
          { indices: number[]; next: number }
        >();
        translatedSubtitles.forEach((sub, index) => {
          const matches = translatedMap.get(sub.startEndTime);
          if (matches) matches.indices.push(index);
          else
            translatedMap.set(sub.startEndTime, { indices: [index], next: 0 });
        });
        const usedTranslations = new Set<number>();
        // Reserve exact time matches first; duplicate timestamps consume distinct rows.
        const translationIndices = sourceSubtitles.map((sub) => {
          const matches = translatedMap.get(sub.startEndTime);
          if (!matches || matches.next === matches.indices.length) return -1;
          const index = matches.indices[matches.next++];
          usedTranslations.add(index);
          return index;
        });
        // Keep the legacy positional fallback without reusing another row's translation.
        let nextUnused = 0;
        translationIndices.forEach((match, index) => {
          if (match !== -1) return;
          if (
            index < translatedSubtitles.length &&
            !usedTranslations.has(index)
          ) {
            translationIndices[index] = index;
            usedTranslations.add(index);
            return;
          }
          while (usedTranslations.has(nextUnused)) nextUnused++;
          if (nextUnused < translatedSubtitles.length) {
            translationIndices[index] = nextUnused;
            usedTranslations.add(nextUnused++);
          }
        });

        const merged = sourceSubtitles.map((sub, index) => {
          if (config.proofreadDataFile) {
            return { ...sub, isEditing: false };
          }

          const translated = translatedSubtitles[translationIndices[index]];

          const { start, end } = parseTimeRange(sub.startEndTime);

          return {
            ...sub,
            sourceContent: sub.content.join('\n'),
            targetContent: translated ? translated.content.join('\n') : '',
            isEditing: false,
            startTimeInSeconds: start,
            endTimeInSeconds: end,
          };
        });

        applySubtitles(merged);
      }
      applySpeakers(proofreadData.speakers);
      setMissedSpeechWarnings(proofreadData.missedSpeechWarnings || []);
      setHasTranslationFile(
        config.proofreadDataFile
          ? proofreadDataSubtitles.some((sub) => !!sub.targetContent?.trim())
          : translatedSubtitles.length > 0,
      );
      savedDocument.current = {
        subtitles: subtitlesRef.current,
        speakers: speakersRef.current,
        embed: false,
      };
      if (qualityEnabled) {
        try {
          const review = await window.ipc.invoke(
            'qualityReview:read',
            draftKey,
          );
          if (!current()) return;
          if (!review?.success)
            throw new Error(review?.error || 'QUALITY_READ_FAILED');
          applyQuality(parseQualityReview(review.data));
        } catch (error) {
          if (!current()) return;
          qualityErrorRef.current = String(error);
          setQualityLoadError(String(error));
        }
      }
      const recoveredDraft = readProofreadDraft(draftKey);
      loadedKey.current = documentKey;
      setRecoveryDraft(recoveredDraft);
    } catch (error) {
      if (current())
        setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (current()) {
        setLoadedDocument(documentKey);
        setIsLoading(false);
      }
    }
  }, [
    config,
    documentKey,
    isOpen,
    releaseTracks,
    applySubtitles,
    applySpeakers,
    history.reset,
    draftKey,
    qualityEnabled,
    applyQuality,
  ]);

  const restoreDraft = useCallback(() => {
    if (!recoveryDraft || loadedKey.current !== documentKey) return;
    applySubtitles(recoveryDraft.subtitles);
    applySpeakers(recoveryDraft.speakers);
    setEmbedSpeakerNames(recoveryDraft.embedSpeakerNames);
    if (qualityEnabled) {
      applyQuality(recoveryDraft.qualityReview || qualityRef.current);
      qualityLocallyChanged.current = true;
    }
    history.reset();
    pendingEditRef.current = null;
    setIsDirty(true);
    setRecoveryDraft(null);
  }, [
    recoveryDraft,
    applySubtitles,
    applySpeakers,
    history.reset,
    documentKey,
    qualityEnabled,
    applyQuality,
  ]);

  const discardDraft = useCallback(() => {
    try {
      clearProofreadDraft(draftKey);
      setRecoveryDraft(null);
      setDraftStorageFailed(false);
    } catch {
      setDraftStorageFailed(true);
    }
  }, [draftKey]);

  // Load file
  useEffect(() => {
    void loadFiles();
    return () => {
      loadVersion.current++;
      loadedKey.current = null;
      savingRef.current = null;
      tracksRef.current.forEach((track) => URL.revokeObjectURL(track.src));
      tracksRef.current = [];
      previewSignature.current = null;
    };
  }, [loadFiles]);

  // Player preview is a projection of the editor's in-memory document: debounced rebuild after document (text/time/language tag) changes,
  // without reading disk or relying on language metadata; skip rebuild if content is unchanged (e.g. only speaker changed). Preview failures only log and do not block editing
  useEffect(() => {
    if (!isOpen || isLoading || loadedKey.current !== documentKey) return;
    const timer = setTimeout(
      () => {
        try {
          const specs = buildPreviewTrackSpecs(mergedSubtitles, {
            source: config.sourceLanguage,
            target: config.targetLanguage,
          });
          const signature = specs
            .map((spec) =>
              [
                spec.role,
                spec.default,
                spec.srcLang,
                spec.label,
                spec.vtt,
              ].join('|'),
            )
            .join('\0');
          if (signature === previewSignature.current) return;
          publishPreview(specs);
          previewSignature.current = signature;
        } catch (error) {
          console.error('[proofread] player preview unavailable', error);
        }
      },
      previewSignature.current === null ? 0 : PREVIEW_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [
    mergedSubtitles,
    isOpen,
    isLoading,
    documentKey,
    config.sourceLanguage,
    config.targetLanguage,
    publishPreview,
  ]);

  // Update video information
  useEffect(() => {
    if (videoPath) {
      const fileName = path.basename(videoPath, path.extname(videoPath));
      const extension = path.extname(videoPath).replace('.', '');
      setVideoInfo({ fileName, extension });
    } else if (config.sourceSubtitlePath) {
      const fileName = path.basename(
        config.sourceSubtitlePath,
        path.extname(config.sourceSubtitlePath),
      );
      setVideoInfo({ fileName, extension: '' });
    }
  }, [videoPath, config.sourceSubtitlePath]);

  // Submit the line-by-line editing of the merged window as an undo command
  const flushPendingEdit = useCallback(() => {
    const pending = pendingEditRef.current;
    if (!pending) return;
    pendingEditRef.current = null;
    const after = subtitlesRef.current[pending.index];
    if (!after || after === pending.before) return;
    if ((after[pending.field] ?? '') === (pending.before[pending.field] ?? ''))
      return;
    history.push({
      start: pending.index,
      removed: [pending.before],
      inserted: [after],
    });
  }, [history.push]);

  // Update subtitle content (row-level cloning; consecutive input merges into one command)
  const handleSubtitleChange = useCallback(
    (
      index: number,
      field: 'sourceContent' | 'targetContent',
      value: string,
    ) => {
      const current = subtitlesRef.current;
      const row = current[index];
      if (!row) return;

      const pending = pendingEditRef.current;
      // Switching row or field: flush the previous merge window first
      if (pending && (pending.index !== index || pending.field !== field)) {
        flushPendingEdit();
      }
      if (!pendingEditRef.current) {
        pendingEditRef.current = { index, field, before: row };
      }

      const next = current.slice();
      next[index] = {
        ...row,
        [field]: value,
        ...(field === 'targetContent' &&
        value.trim() &&
        !/^\[Translation failed:/.test(value.trim())
          ? {
              translationStatus: 'success' as const,
              translationError: undefined,
            }
          : {}),
        content: field === 'sourceContent' ? value.split('\n') : row.content,
      };
      applySubtitles(next);
      setIsDirty(true);
    },
    [applySubtitles, flushPendingEdit],
  );

  // Save subtitle files; returns whether all writes succeeded
  const saveSnapshot = useCallback(async (): Promise<boolean> => {
    if (
      loadedKey.current !== documentKey ||
      activeKey.current !== documentKey ||
      recoveryDraft
    )
      return false;
    const version = loadVersion.current;
    const current = () =>
      version === loadVersion.current &&
      activeKey.current === documentKey &&
      loadedKey.current === documentKey;
    // Flush uncommitted character-by-character edits into undo history first so they remain undoable after saving
    flushPendingEdit();
    const subtitles = subtitlesRef.current;
    const savedSpeakers = speakersRef.current;
    const savedEmbedNames = embedSpeakerNamesRef.current;
    const savedQuality = qualityRef.current;
    setSaveStatus('saving');
    setSaveError('');
    const assertSaved = (
      result: { success?: boolean; error?: string } | undefined,
    ) => {
      if (result?.success !== true)
        throw new Error(result?.error || t('saveFailed'));
    };
    const finishSave = async () => {
      if (!current()) return false;
      if (qualityEnabled) {
        assertSaved(
          await window.ipc.invoke('qualityReview:save', {
            key: draftKey,
            state: savedQuality,
          }),
        );
      }

      if (!current()) return false;
      const unchanged =
        subtitlesRef.current === subtitles &&
        speakersRef.current === savedSpeakers &&
        embedSpeakerNamesRef.current === savedEmbedNames &&
        (!qualityEnabled || qualityRef.current === savedQuality);
      savedDocument.current = {
        subtitles,
        speakers: savedSpeakers,
        embed: savedEmbedNames,
      };
      if (unchanged) clearProofreadDraft(draftKey);
      if (unchanged) setDraftStorageFailed(false);
      setIsDirty(!unchanged);
      setSaveStatus(unchanged ? 'saved' : 'idle');
      toast.success(t('subtitleSavedSuccess'));
      // Navigation must wait until the current revision, including edits during IPC, is saved.
      return unchanged;
    };
    try {
      if (qualityEnabled && qualityErrorRef.current)
        throw new Error(qualityErrorRef.current);
      if (isLoading || recoveryDraft || !config.sourceSubtitlePath)
        throw new Error(t('saveFailed'));
      const baseline = savedDocument.current;
      if (
        qualityEnabled &&
        baseline?.subtitles === subtitles &&
        baseline.speakers === savedSpeakers &&
        baseline.embed === savedEmbedNames
      )
        return await finishSave();
      if (config.proofreadDataFile) {
        const outputs: { filePath?: string; contentType?: string }[] = [];
        const finalTargetPath = config.finalTargetSubtitlePath;

        if (config.sourceSubtitlePath) {
          outputs.push({
            filePath: config.sourceSubtitlePath,
            contentType: 'source',
          });
        }

        if (shouldShowTranslation) {
          if (
            config.targetSubtitlePath &&
            config.targetSubtitlePath !== finalTargetPath
          ) {
            outputs.push({
              filePath: config.targetSubtitlePath,
              contentType: 'onlyTranslate',
            });
          }
          outputs.push({
            filePath: finalTargetPath || config.targetSubtitlePath,
            contentType: finalTargetPath
              ? config.translateContent || 'onlyTranslate'
              : 'onlyTranslate',
          });
        }

        const result = await window.ipc.invoke('saveProofreadDataAndRender', {
          proofreadDataFile: config.proofreadDataFile,
          subtitles,
          speakers: savedSpeakers,
          embedSpeakerNames: savedEmbedNames,
          outputs: outputs.filter((output) => output.filePath),
        });

        assertSaved(result);
        return await finishSave();
      }

      const results: { success?: boolean; error?: string }[] = [];

      // Save source subtitles
      if (config.sourceSubtitlePath) {
        results.push(
          await window.ipc.invoke('saveSubtitleFile', {
            filePath: config.sourceSubtitlePath,
            subtitles,
            contentType: 'source',
          }),
        );
      }

      // Save translated subtitles (translation-only content to temp file)
      if (config.targetSubtitlePath && shouldShowTranslation) {
        if (!current()) return false;
        results.push(
          await window.ipc.invoke('saveSubtitleFile', {
            filePath: config.targetSubtitlePath,
            subtitles,
            contentType: 'onlyTranslate',
          }),
        );
      }

      // Save to final target translation file (user-configured format, possibly bilingual)
      if (config.finalTargetSubtitlePath && shouldShowTranslation) {
        if (!current()) return false;
        const contentType = config.translateContent || 'onlyTranslate';
        results.push(
          await window.ipc.invoke('saveSubtitleFile', {
            filePath: config.finalTargetSubtitlePath,
            subtitles,
            contentType,
          }),
        );
      }

      results.forEach(assertSaved);
      return await finishSave();
    } catch (error) {
      if (!current()) return false;
      console.error('Error saving subtitles:', error);
      setSaveStatus('save_error');
      setSaveError(error instanceof Error ? error.message : String(error));
      toast.error(t('saveFailed'));
      return false;
    }
  }, [
    flushPendingEdit,
    config,
    shouldShowTranslation,
    qualityEnabled,
    draftKey,
    isLoading,
    recoveryDraft,
    t,
    documentKey,
  ]);

  const handleSave = useCallback((): Promise<boolean> => {
    if (savingRef.current) return savingRef.current;
    const saving = saveSnapshot().finally(() => {
      if (savingRef.current === saving) savingRef.current = null;
    });
    savingRef.current = saving;
    return saving;
  }, [saveSnapshot]);

  // Subtitle statistics
  const subtitleStats = useMemo<SubtitleStats>(() => {
    const total = mergedSubtitles.length;
    const withTranslation = shouldShowTranslation
      ? mergedSubtitles.filter(
          (sub) => sub.targetContent && sub.targetContent.trim() !== '',
        ).length
      : 0;
    const percent =
      total > 0 && shouldShowTranslation
        ? Math.round((withTranslation / total) * 100)
        : 0;
    return { total, withTranslation, percent };
  }, [mergedSubtitles, shouldShowTranslation]);
  const getSubtitleStats = useCallback(() => subtitleStats, [subtitleStats]);

  // Check if translation failed
  const isTranslationFailed = useCallback(
    (subtitle: Subtitle): boolean => {
      if (!shouldShowTranslation) return false;
      return (
        !!subtitle.sourceContent &&
        subtitle.sourceContent.trim() !== '' &&
        (subtitle.translationStatus === 'failed' ||
          !subtitle.targetContent ||
          subtitle.targetContent.trim() === '' ||
          /^\[Translation failed:/.test(subtitle.targetContent.trim()))
      );
    },
    [shouldShowTranslation],
  );

  // Get index of translation failure
  const failedTranslationIndices = useMemo(() => {
    if (!shouldShowTranslation) return [];
    return mergedSubtitles
      .map((subtitle, index) => (isTranslationFailed(subtitle) ? index : -1))
      .filter((index) => index !== -1);
  }, [mergedSubtitles, shouldShowTranslation, isTranslationFailed]);
  const getFailedTranslationIndices = useCallback(
    () => failedTranslationIndices,
    [failedTranslationIndices],
  );

  // Navigate to the next failed translation
  const goToNextFailedTranslation = (): void => {
    const failedIndices = getFailedTranslationIndices();
    if (failedIndices.length === 0) return;
    const nextIndex = failedIndices.find(
      (index) => index > currentSubtitleIndex,
    );
    if (nextIndex !== undefined) {
      setCurrentSubtitleIndex(nextIndex);
    } else {
      setCurrentSubtitleIndex(failedIndices[0]);
    }
  };

  // Navigate to the previous failed translation
  const goToPreviousFailedTranslation = (): void => {
    const failedIndices = getFailedTranslationIndices();
    if (failedIndices.length === 0) return;
    const previousIndex = failedIndices
      .slice()
      .reverse()
      .find((index) => index < currentSubtitleIndex);
    if (previousIndex !== undefined) {
      setCurrentSubtitleIndex(previousIndex);
    } else {
      setCurrentSubtitleIndex(failedIndices[failedIndices.length - 1]);
    }
  };

  // Update subtitles (batch operation entry: compute minimal range diff and push to stack)
  const updateSubtitles = useCallback(
    (newSubtitles: Subtitle[]) => {
      flushPendingEdit();
      const diff = computeRangeDiff(subtitlesRef.current, newSubtitles);
      if (diff) history.push(diff);
      applySubtitles(newSubtitles);
      setIsDirty(true);
    },
    [applySubtitles, flushPendingEdit, history.push],
  );

  // Undo: flush the merge window first (ensuring the "last input" is also undoable), then apply the range command
  const handleUndo = useCallback(() => {
    flushPendingEdit();
    const next = history.undo(subtitlesRef.current, speakersRef.current);
    if (next) {
      if (next.subtitles !== subtitlesRef.current)
        applySubtitles(renormalizeIds(next.subtitles));
      applySpeakers(next.speakers);
      if (next.qualityReview) {
        applyQuality({
          ...next.qualityReview,
          insertionDrafts: qualityRef.current.insertionDrafts,
        });
        qualityLocallyChanged.current = true;
      }
      setIsDirty(true);
    }
  }, [
    applySpeakers,
    applySubtitles,
    applyQuality,
    flushPendingEdit,
    history.undo,
  ]);

  // Redo: if the merge window has content, flush it as a new command and clear the redo branch (consistent with mainstream editors)
  const handleRedo = useCallback(() => {
    flushPendingEdit();
    const next = history.redo(subtitlesRef.current, speakersRef.current);
    if (next) {
      if (next.subtitles !== subtitlesRef.current)
        applySubtitles(renormalizeIds(next.subtitles));
      applySpeakers(next.speakers);
      if (next.qualityReview) {
        applyQuality({
          ...next.qualityReview,
          insertionDrafts: qualityRef.current.insertionDrafts,
        });
        qualityLocallyChanged.current = true;
      }
      setIsDirty(true);
    }
  }, [
    applySpeakers,
    applySubtitles,
    applyQuality,
    flushPendingEdit,
    history.redo,
  ]);

  const updateQualityReview = useCallback(
    (next: QualityReviewState, record = false, dirty = true) => {
      if (qualityRef.current === next) return;
      if (record) {
        flushPendingEdit();
        history.pushQuality(qualityRef.current, next);
      }
      applyQuality(next);
      if (dirty) {
        qualityLocallyChanged.current = true;
        setIsDirty(true);
      }
    },
    [applyQuality, flushPendingEdit, history.pushQuality],
  );

  const retryQualityLoad = useCallback(async () => {
    const version = loadVersion.current;
    try {
      const result = await window.ipc.invoke('qualityReview:read', draftKey);
      if (version !== loadVersion.current) return;
      if (!result?.success)
        throw new Error(result?.error || 'QUALITY_READ_FAILED');
      const saved = parseQualityReview(result.data);
      // A successful read clears the error, but recovery/edits remain authoritative.
      if (!qualityLocallyChanged.current) applyQuality(saved);
      qualityErrorRef.current = '';
      setQualityLoadError('');
    } catch (error) {
      if (version === loadVersion.current) {
        qualityErrorRef.current = String(error);
        setQualityLoadError(String(error));
      }
    }
  }, [draftKey, applyQuality]);

  const insertSubtitle = useCallback(
    (
      start: number,
      end: number,
      source: string,
      target = '',
      issue?: QualityIssue,
    ) => {
      const current = subtitlesRef.current;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        !validCueRange(start, end) ||
        !source.trim() ||
        current.some(
          (row) =>
            (row.startTimeInSeconds ?? 0) < end &&
            (row.endTimeInSeconds ?? 0) > start,
        )
      )
        return false;
      let index = current.findIndex(
        (row) => (row.startTimeInSeconds ?? 0) >= end,
      );
      if (index < 0) index = current.length;
      const row: Subtitle = {
        id: String(index + 1),
        startTimeInSeconds: start,
        endTimeInSeconds: end,
        startEndTime: `${secondsToTime(start)} --> ${secondsToTime(end)}`,
        content: source.split('\n'),
        sourceContent: source,
        targetContent: target,
      };
      flushPendingEdit();
      const next = current.slice();
      next.splice(index, 0, row);
      const normalized = renormalizeIds(next);
      const before = qualityRef.current;
      let after: QualityReviewState | undefined;
      if (issue) {
        // Inserting changes the finding's evidence. Record the new evidence so
        // the next automatic check keeps this resolution, including after redo.
        let resolvedIssue = issue;
        const steps = qualityCheckSteps({
          subtitles: normalized,
          warnings: missedSpeechWarnings,
          terms: [],
          translation: false,
        });
        for (let step = steps.next(); !step.done; step = steps.next()) {
          const updated = step.value.find(
            (finding) => finding.key === issue.key,
          );
          if (updated) {
            resolvedIssue = updated;
            break;
          }
        }
        const insertionDrafts = { ...before.insertionDrafts };
        delete insertionDrafts[issue.key];
        after = {
          ...before,
          insertionDrafts,
          decisions: {
            ...before.decisions,
            [issue.key]: { evidence: resolvedIssue.evidence, status: 'fixed' },
          },
        };
      }
      history.push(
        { start: index, removed: [], inserted: [row] },
        after ? { before, after } : undefined,
      );
      if (after) {
        applyQuality(after);
        qualityLocallyChanged.current = true;
      }
      applySubtitles(normalized);
      setIsDirty(true);
      setCurrentSubtitleIndex(index);
      return true;
    },
    [
      applySubtitles,
      applyQuality,
      flushPendingEdit,
      history.push,
      missedSpeechWarnings,
    ],
  );

  // Undo/Redo availability (uncommitted input in the merge window can also be undone)
  const canUndo = history.canUndo || pendingEditRef.current !== null;
  const canRedo = history.canRedo;

  // Blur commit: when switching subtitles, save edits to history if modified
  useEffect(() => {
    if (
      previousSubtitleIndex !== -1 &&
      previousSubtitleIndex !== currentSubtitleIndex
    ) {
      flushPendingEdit();
    }
    setPreviousSubtitleIndex(currentSubtitleIndex);
  }, [currentSubtitleIndex, flushPendingEdit]);

  // Inline edit start/end time: clamp check against adjacent rows, push single-row command onto stack; returns error text or null
  const handleTimeChange = useCallback(
    (index: number, startSec: number, endSec: number): string | null => {
      const current = subtitlesRef.current;
      const row = current[index];
      if (!row) return null;

      if (!validCueRange(startSec, endSec)) {
        return t('timeEditInvalidRange');
      }
      startSec = Math.round(startSec * 1000) / 1000;
      endSec = Math.round(endSec * 1000) / 1000;
      const prevRow = current[index - 1];
      if (
        prevRow &&
        startSec < (prevRow.endTimeInSeconds ?? 0) - TIME_EPSILON
      ) {
        return t('timeEditOverlapPrev');
      }
      const nextRow = current[index + 1];
      if (
        nextRow &&
        endSec > (nextRow.startTimeInSeconds ?? 0) + TIME_EPSILON
      ) {
        return t('timeEditOverlapNext');
      }

      // no real changes
      if (
        Math.abs((row.startTimeInSeconds ?? 0) - startSec) < TIME_EPSILON &&
        Math.abs((row.endTimeInSeconds ?? 0) - endSec) < TIME_EPSILON
      ) {
        return null;
      }

      flushPendingEdit();
      const updated: Subtitle = {
        ...row,
        startEndTime: `${secondsToTime(startSec)} --> ${secondsToTime(endSec)}`,
        startTimeInSeconds: startSec,
        endTimeInSeconds: endSec,
      };
      history.push({ start: index, removed: [row], inserted: [updated] });

      const next = current.slice();
      next[index] = updated;
      applySubtitles(next);
      setIsDirty(true);
      return null;
    },
    [applySubtitles, flushPendingEdit, history.push, t],
  );

  // Merge subtitles (range command: N rows -> 1 row; ids are unified by renormalize)
  const handleMergeSubtitles = useCallback(
    (startIndex: number, endIndex: number) => {
      const current = subtitlesRef.current;
      if (startIndex < 0 || endIndex > current.length || startIndex >= endIndex)
        return;

      const toMerge = current.slice(startIndex, endIndex);
      if (toMerge.length < 2) return;

      flushPendingEdit();

      // Merge content
      const mergedContent = toMerge
        .map((s) => s.sourceContent)
        .filter(Boolean)
        .join('\n');
      const mergedTarget = toMerge
        .map((s) => s.targetContent)
        .filter(Boolean)
        .join('\n');

      // Start time of the first line and end time of the last line
      const startTime = toMerge[0].startTimeInSeconds || 0;
      const endTime = toMerge[toMerge.length - 1].endTimeInSeconds || 0;

      const mergedSpeakerIds = mergeSpeakerIds(
        ...toMerge.map((s) => s.speakerIds),
      );
      const preferredPrimary = toMerge.find((subtitle) =>
        mergedSpeakerIds.includes(subtitle.primarySpeakerId || -1),
      )?.primarySpeakerId;
      const merged: Subtitle = {
        ...toMerge[0],
        sourceContent: mergedContent,
        targetContent: mergedTarget,
        content: mergedContent.split('\n'),
        startEndTime: `${secondsToTime(startTime)} --> ${secondsToTime(endTime)}`,
        startTimeInSeconds: startTime,
        endTimeInSeconds: endTime,
        ...(mergedSpeakerIds.length
          ? {
              speakerIds: mergedSpeakerIds,
              primarySpeakerId: normalizePrimarySpeakerId(
                preferredPrimary,
                mergedSpeakerIds,
              ),
            }
          : { speakerIds: undefined, primarySpeakerId: undefined }),
        ...(toMerge.some(
          (subtitle) => subtitle.speakerAssignmentSource === 'manual',
        )
          ? { speakerAssignmentSource: 'manual' as const }
          : {}),
      };

      history.push({ start: startIndex, removed: toMerge, inserted: [merged] });

      const next = current.slice();
      next.splice(startIndex, toMerge.length, merged);
      applySubtitles(renormalizeIds(next));
      setIsDirty(true);
      toast.success(t('mergeSuccess'));
    },
    [applySubtitles, flushPendingEdit, history.push, t],
  );

  // Delete single subtitle row (range command: 1 row -> 0 rows; accidental deletion can be undone)
  const handleDeleteSubtitle = useCallback(
    (index: number) => {
      const current = subtitlesRef.current;
      const row = current[index];
      if (!row) return;

      flushPendingEdit();
      history.push({ start: index, removed: [row], inserted: [] });

      const next = current.slice();
      next.splice(index, 1);
      applySubtitles(renormalizeIds(next));
      // After deleting a row, subsequent indices shift forward: clamp current row pointer to avoid out-of-bounds or pointing to wrong row
      setCurrentSubtitleIndex((prev) => {
        if (prev < 0) return prev;
        if (prev === index) return Math.min(prev, next.length - 1);
        return prev > index ? prev - 1 : prev;
      });
      setIsDirty(true);
      toast.success(t('deleteSuccess'));
    },
    [applySubtitles, flushPendingEdit, history.push, t],
  );

  const commitSpeakerDocument = useCallback(
    (nextSubtitles: Subtitle[], nextSpeakers: SpeakerInfo[]) => {
      flushPendingEdit();
      const currentSubtitles = subtitlesRef.current;
      const currentSpeakers = speakersRef.current;
      if (
        !computeRangeDiff(currentSubtitles, nextSubtitles) &&
        speakerListsEqual(currentSpeakers, nextSpeakers)
      ) {
        return false;
      }
      history.pushDocument(
        currentSubtitles,
        nextSubtitles,
        currentSpeakers,
        nextSpeakers,
      );
      applySubtitles(nextSubtitles);
      applySpeakers(nextSpeakers);
      setIsDirty(true);
      return true;
    },
    [applySpeakers, applySubtitles, flushPendingEdit, history.pushDocument],
  );

  const handleSetCueSpeakers = useCallback(
    (index: number, speakerIds: number[], primarySpeakerId?: number) => {
      const current = subtitlesRef.current;
      const row = current[index];
      if (!row) return;
      const updated = normalizeSpeakerAssignment({
        ...row,
        speakerIds,
        primarySpeakerId,
        speakerAssignmentSource: 'manual' as const,
      });
      const next = current.slice();
      next[index] = updated;
      commitSpeakerDocument(next, speakersRef.current);
    },
    [commitSpeakerDocument],
  );

  const handleCreateSpeaker = useCallback(
    (cueIndex?: number): number => {
      const id = nextSpeakerId(speakersRef.current);
      const speaker = createDefaultSpeaker(
        id,
        t('speakers.defaultName', { number: id }),
      );
      const nextSpeakers = [...speakersRef.current, speaker];
      let nextSubtitles = subtitlesRef.current;
      if (cueIndex !== undefined && nextSubtitles[cueIndex]) {
        nextSubtitles = nextSubtitles.slice();
        nextSubtitles[cueIndex] = normalizeSpeakerAssignment({
          ...nextSubtitles[cueIndex],
          speakerIds: [id],
          primarySpeakerId: id,
          speakerAssignmentSource: 'manual' as const,
        });
      }
      commitSpeakerDocument(nextSubtitles, nextSpeakers);
      return id;
    },
    [commitSpeakerDocument, t],
  );

  const handleRenameSpeaker = useCallback(
    (speakerId: number, displayName: string): boolean => {
      const normalized = sanitizeSpeakerDisplayName(displayName);
      if (!normalized) return false;
      const next = speakersRef.current.map((speaker) =>
        speaker.id === speakerId
          ? { ...speaker, displayName: normalized, autoName: false }
          : speaker,
      );
      commitSpeakerDocument(subtitlesRef.current, next);
      return true;
    },
    [commitSpeakerDocument],
  );

  const handleSetSpeakerColor = useCallback(
    (speakerId: number, color: string) => {
      if (!SPEAKER_COLOR_PALETTE.includes(color as any)) return;
      const next = speakersRef.current.map((speaker) =>
        speaker.id === speakerId ? { ...speaker, color } : speaker,
      );
      commitSpeakerDocument(subtitlesRef.current, next);
    },
    [commitSpeakerDocument],
  );

  const handleMoveSpeaker = useCallback(
    (sourceId: number, targetId: number, removeSource: boolean) => {
      if (sourceId === targetId) return;
      const currentSubtitles = subtitlesRef.current;
      const affected = currentSubtitles.map((subtitle) =>
        normalizeSpeakerIds(subtitle.speakerIds).includes(sourceId),
      );
      const nextSubtitles = moveSpeakerAssignments(
        currentSubtitles,
        sourceId,
        targetId,
      ).map((subtitle, index) =>
        affected[index]
          ? { ...subtitle, speakerAssignmentSource: 'manual' as const }
          : subtitle,
      );
      const nextSpeakers = removeSource
        ? speakersRef.current.filter((speaker) => speaker.id !== sourceId)
        : speakersRef.current;
      commitSpeakerDocument(nextSubtitles, nextSpeakers);
    },
    [commitSpeakerDocument],
  );

  const handleDeleteSpeaker = useCallback(
    (speakerId: number): boolean => {
      if (countSpeakerCues(subtitlesRef.current, speakerId) > 0) return false;
      const next = speakersRef.current.filter(
        (speaker) => speaker.id !== speakerId,
      );
      commitSpeakerDocument(subtitlesRef.current, next);
      return true;
    },
    [commitSpeakerDocument],
  );

  const handleEmbedSpeakerNamesChange = useCallback((enabled: boolean) => {
    setEmbedSpeakerNames((current) => {
      if (current === enabled) return current;
      setIsDirty(true);
      return enabled;
    });
  }, []);

  // Split subtitle (range command: 1 row -> 2 rows; supports custom split timestamp)
  const handleSplitSubtitle = useCallback(
    (index: number, splitPoint: number, splitTime?: number) => {
      const current = subtitlesRef.current;
      if (index < 0 || index >= current.length) return;

      const subtitle = current[index];
      const content = subtitle.sourceContent || '';
      const targetContent = subtitle.targetContent || '';

      const startTime = subtitle.startTimeInSeconds || 0;
      const endTime = subtitle.endTimeInSeconds || 0;
      const midTime =
        Math.round((splitTime ?? (startTime + endTime) / 2) * 1000) / 1000;
      if (
        content.length < 2 ||
        !Number.isInteger(splitPoint) ||
        splitPoint <= 0 ||
        splitPoint >= content.length ||
        !validCueRange(startTime, midTime) ||
        !validCueRange(midTime, endTime)
      )
        return;

      flushPendingEdit();

      // Calculate the split content
      const content1 = content.slice(0, splitPoint);
      const content2 = content.slice(splitPoint);
      const targetSplitPoint = Math.floor(
        targetContent.length * (splitPoint / Math.max(content.length, 1)),
      );
      const target1 = targetContent.slice(0, targetSplitPoint);
      const target2 = targetContent.slice(targetSplitPoint);

      // Compute timestamps after split (supports custom split timestamp)
      const sub1: Subtitle = {
        ...subtitle,
        sourceContent: content1,
        targetContent: target1,
        content: content1.split('\n'),
        startEndTime: `${secondsToTime(startTime)} --> ${secondsToTime(midTime)}`,
        endTimeInSeconds: midTime,
      };

      const sub2: Subtitle = {
        ...subtitle,
        id: String(index + 2),
        sourceContent: content2,
        targetContent: target2,
        content: content2.split('\n'),
        startEndTime: `${secondsToTime(midTime)} --> ${secondsToTime(endTime)}`,
        startTimeInSeconds: midTime,
      };

      history.push({
        start: index,
        removed: [subtitle],
        inserted: [sub1, sub2],
      });

      const next = current.slice();
      next.splice(index, 1, sub1, sub2);
      applySubtitles(renormalizeIds(next));
      setIsDirty(true);
      toast.success(t('splitSuccess'));
    },
    [applySubtitles, flushPendingEdit, history.push, t],
  );

  // Update cursor position
  const handleCursorPositionChange = useCallback((position: number) => {
    cursorPositionRef.current = position;
  }, []);

  // Get the current cursor position
  const getCursorPosition = useCallback(() => {
    return cursorPositionRef.current;
  }, []);

  return {
    mergedSubtitles,
    qualityReview,
    updateQualityReview,
    qualityLoadError,
    retryQualityLoad,
    insertSubtitle,
    missedSpeechWarnings,
    setMergedSubtitles,
    updateSubtitles,
    getSubtitles,
    speakers,
    embedSpeakerNames,
    hasSpeakerData:
      speakers.length > 0 ||
      mergedSubtitles.some((subtitle) => subtitle.speakerIds?.length),
    videoPath,
    currentSubtitleIndex,
    setCurrentSubtitleIndex,
    videoInfo,
    hasTranslationFile,
    shouldShowTranslation,
    subtitleTracksForPlayer,
    isLoading,
    loadError,
    retryLoad: loadFiles,
    handleSubtitleChange,
    handleSave,
    isDirty,
    saveStatus,
    getIsDirty,
    saveError,
    recoveryDraft,
    draftStorageFailed,
    restoreDraft,
    discardDraft,
    flushPendingEdit,
    getSubtitleStats,
    isTranslationFailed,
    getFailedTranslationIndices,
    goToNextFailedTranslation,
    goToPreviousFailedTranslation,
    // Edit enhancements
    handleUndo,
    handleRedo,
    canUndo,
    canRedo,
    handleMergeSubtitles,
    handleSplitSubtitle,
    handleDeleteSubtitle,
    handleTimeChange,
    handleSetCueSpeakers,
    handleCreateSpeaker,
    handleRenameSpeaker,
    handleSetSpeakerColor,
    handleMoveSpeaker,
    handleDeleteSpeaker,
    handleEmbedSpeakerNamesChange,
    // cursor position
    handleCursorPositionChange,
    getCursorPosition,
  };
};
