import { useState, useEffect, useCallback, useRef } from 'react';
import path from 'path';
import { isSubtitleFile } from 'lib/utils';
import { toast } from 'sonner';
import { useTranslation } from 'next-i18next';
import { IFiles } from '../../types';
import {
  subtitleOutputFilesToSave,
  getProofreadSourcePath,
} from '../../types/subtitleOutput';

// Subtitle format interface
export interface Subtitle {
  id: string;
  startEndTime: string;
  content: string[];
  sourceContent?: string;
  targetContent?: string;
  translationStatus?: 'success' | 'failed';
  translationError?: string;
  missedSpeechWarnings?: import('../../types/missedSpeech').MissedSpeechWarning[];
  startTimeInSeconds?: number;
  endTimeInSeconds?: number;
  isEditing?: boolean;
  /** 1-based speaker ID; stays with the cue during proofreading merge/split. */
  speakerIds?: number[];
  /** Explicit primary speaker; does not rely on ordering of multiple speaker IDs. */
  primarySpeakerId?: number;
  /** Manual speaker assignment takes precedence over future automatic passes. */
  speakerAssignmentSource?: 'manual';
}

export interface SubtitleStats {
  total: number;
  withTranslation: number;
  percent: number;
}

// Player subtitle track interface
export interface PlayerSubtitleTrack {
  kind: string;
  src: string;
  srcLang: string;
  label: string;
  default?: boolean;
}

// Convert time string to seconds
const timeToSeconds = (timeStr: string): number => {
  // Process "00:00:00,000" or "00:00:00.000" Format
  const parts = timeStr.replace(',', '.').split(':');
  if (parts.length !== 3) return 0;

  const hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  const seconds = parseFloat(parts[2]);

  return hours * 3600 + minutes * 60 + seconds;
};

// Extract start and end times from a time range string (in seconds)
const parseTimeRange = (timeRange: string): { start: number; end: number } => {
  // Process "00:00:00,000 --> 00:00:00,000" Format
  const times = timeRange.split(' --> ');
  if (times.length !== 2) return { start: 0, end: 0 };

  return {
    start: timeToSeconds(times[0]),
    end: timeToSeconds(times[1]),
  };
};

export const useSubtitles = (
  file: IFiles,
  open: boolean,
  taskType: string,
  formData: any,
) => {
  const { t } = useTranslation('home');
  const [mergedSubtitles, setMergedSubtitles] = useState<Subtitle[]>([]);
  const [videoPath, setVideoPath] = useState<string>('');
  const [currentSubtitleIndex, setCurrentSubtitleIndex] = useState(-1);
  const [previousSubtitleIndex, setPreviousSubtitleIndex] = useState(-1);
  const [videoInfo, setVideoInfo] = useState({ fileName: '', extension: '' });
  const [hasTranslationFile, setHasTranslationFile] = useState(false);
  const [subtitleTracksForPlayer, setSubtitleTracksForPlayer] = useState<
    PlayerSubtitleTrack[]
  >([]);

  // Cancel/redo history
  const [history, setHistory] = useState<Subtitle[][]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const maxHistoryLength = 50;

  // Record snapshot before editing (for blur-based history recording)
  const [editSnapshot, setEditSnapshot] = useState<Subtitle[] | null>(null);

  // Cursor position (for split feature)
  const cursorPositionRef = useRef(0);

  // Do you need to display translated content?
  const shouldShowTranslation = taskType !== 'generateOnly';

  useEffect(() => {
    if (file && open) {
      loadFiles();
    }

    // 4. management Object URL life cycle
    return () => {
      subtitleTracksForPlayer.forEach((track) => {
        if (track.src && track.src.startsWith('blob:')) {
          URL.revokeObjectURL(track.src);
        }
      });
      setSubtitleTracksForPlayer([]); // Clear track information
    };
  }, [file, open]);

  // Get video file information
  useEffect(() => {
    if (videoPath) {
      const fileName = path.basename(videoPath, path.extname(videoPath));
      const extension = path.extname(videoPath).replace('.', '');
      setVideoInfo({ fileName, extension });
    }
  }, [videoPath]);

  // Read subtitle file
  const readSubtitleFile = async (filePath: string): Promise<Subtitle[]> => {
    try {
      const result: Subtitle[] = await window.ipc.invoke('readSubtitleFile', {
        filePath,
      });
      return result;
    } catch (error) {
      console.error('Error reading subtitle file:', error);
      return [];
    }
  };

  // Load file
  const loadFiles = async () => {
    try {
      // Get file path
      const { filePath, translatedSrtFile, tempTranslatedSrtFile } = file;
      const directory = path.dirname(filePath);
      const fileName = path.basename(filePath, path.extname(filePath));

      // If not a subtitle file, use directly as the video file
      if (!isSubtitleFile(filePath)) {
        setVideoPath(filePath);
      }

      // Determine the original subtitle file path
      let originalSrtPath: string | null | undefined = null;
      let translatedSrtPath: string | null | undefined = null;

      // determine which original subtitle file to use based on the task type
      if (taskType === 'generateOnly') {
        originalSrtPath =
          getProofreadSourcePath(file) ||
          path.join(directory, `${fileName}.srt`);
        setHasTranslationFile(false);
      } else {
        // For tasks requiring translation, prefer the temporary source subtitle file
        originalSrtPath =
          getProofreadSourcePath(file) ||
          path.join(directory, `${fileName}.srt`);

        // Use translated subtitles directlytempTranslatedSrtFile
        if (tempTranslatedSrtFile) {
          translatedSrtPath = tempTranslatedSrtFile;
          setHasTranslationFile(true);
        } else if (translatedSrtFile) {
          translatedSrtPath = translatedSrtFile;
          setHasTranslationFile(true);
        }
      }

      // Read original subtitle file
      let originalSubtitles = [];
      let translatedSubtitles = [];

      // subtitle track for player
      const playerTracks: PlayerSubtitleTrack[] = [];

      const createPlayerTrack = async (
        srtPath: string | null | undefined,
        language: string,
        isDefault?: boolean,
      ): Promise<PlayerSubtitleTrack | null> => {
        if (!srtPath) return null;
        try {
          const result = await window.ipc.invoke('getSubtitleAsVtt', {
            filePath: srtPath,
          });
          if (result.error || !result.content) {
            console.error(`Unable to read subtitle file ${srtPath}:`, result.error);
            toast.error(
              t('errorReadSubtitle', { file: path.basename(srtPath) }),
            );
            return null;
          }
          const vttBlob = new Blob([result.content], { type: 'text/vtt' });
          const vttUrl = URL.createObjectURL(vttBlob);
          return {
            kind: 'subtitles',
            src: vttUrl,
            srcLang: language,
            label: `(${language})`,
            default: isDefault,
          };
        } catch (error) {
          console.error(`Convert subtitles ${srtPath} Arrive VTT failed:`, error);
          toast.error(t('errorConvertToVTT', { file: path.basename(srtPath) }));
          return null;
        }
      };

      if (originalSrtPath) {
        originalSubtitles = await readSubtitleFile(originalSrtPath);
        if (formData.sourceLanguage) {
          const track = await createPlayerTrack(
            originalSrtPath,
            formData.sourceLanguage,
            !shouldShowTranslation,
          );
          if (track) playerTracks.push(track);
        }
      }

      // Read translated subtitle file (if it exists)
      if (shouldShowTranslation && translatedSrtPath) {
        translatedSubtitles = await readSubtitleFile(translatedSrtPath);
        if (formData.targetLanguage) {
          const track = await createPlayerTrack(
            translatedSrtPath,
            formData.targetLanguage,
            true,
          );
          if (track) playerTracks.push(track);
        }
      }

      setSubtitleTracksForPlayer(playerTracks);

      // Merge subtitles, matching by identical timecode
      if (originalSubtitles.length > 0) {
        // Build timecode map for translated subtitles to improve lookup efficiency
        const translatedMap = new Map();
        translatedSubtitles.forEach((sub) => {
          translatedMap.set(sub.startEndTime, sub);
        });

        // Create merged subtitle data
        const merged = originalSubtitles.map((sub, index) => {
          // directly fromMapObtain the translated subtitles corresponding to the time code in
          const translated =
            translatedMap.get(sub.startEndTime) ||
            (index < translatedSubtitles.length
              ? translatedSubtitles[index]
              : null);

          // Parse start and end times from startEndTime (in seconds)
          const { start, end } = parseTimeRange(sub.startEndTime);

          return {
            ...sub,
            sourceContent: sub.content.join('\n'),
            targetContent: translated ? translated.content.join('\n') : '',
            ...(file.translationFailures?.some(
              (f) => String(f.subtitleId) === String(sub.id),
            )
              ? {
                  translationStatus: 'failed' as const,
                  translationError: file.translationFailures.find(
                    (f) => String(f.subtitleId) === String(sub.id),
                  )?.error,
                }
              : {}),
            isEditing: false,
            // Add computed start and end times (in seconds)
            startTimeInSeconds: start,
            endTimeInSeconds: end,
          };
        });

        setMergedSubtitles(merged);
      }
    } catch (error) {
      console.error('Error loading files:', error);
    }
  };

  // Update subtitle content (with blur-based history support)
  const handleSubtitleChange = (
    index: number,
    field: 'sourceContent' | 'targetContent',
    value: string,
  ) => {
    // Save a snapshot when editing for the first time
    if (!editSnapshot) {
      setEditSnapshot(JSON.parse(JSON.stringify(mergedSubtitles)));
    }

    const newSubtitles = [...mergedSubtitles];
    newSubtitles[index][field] = value;
    // updatecontentarray
    newSubtitles[index].content =
      field === 'sourceContent'
        ? value.split('\n')
        : newSubtitles[index].content;
    setMergedSubtitles(newSubtitles);
  };

  // Save subtitle file
  const handleSave = async () => {
    try {
      // Get file path
      const { srtFile, tempSrtFile, translatedSrtFile, tempTranslatedSrtFile } =
        file;

      const outputs = subtitleOutputFilesToSave(
        file,
        formData.translateContent,
      );
      // Save original subtitles
      if (srtFile && formData.sourceSrtSaveOption !== 'noSave') {
        outputs.push({
          filePath: srtFile,
          contentType: 'source',
        });
      }
      if (tempSrtFile) {
        outputs.push({
          filePath: tempSrtFile,
          contentType: 'source',
        });
      }

      // Save translated subtitles (only when translation should be shown and is available)
      if (shouldShowTranslation) {
        // Save to translated subtitle file
        if (translatedSrtFile) {
          outputs.push({
            filePath: translatedSrtFile,
            contentType: formData.translateContent,
          });
        }

        // If a separate temporary translation file is specified, save a copy there as well
        if (tempTranslatedSrtFile) {
          outputs.push({
            filePath: tempTranslatedSrtFile,
            contentType: 'onlyTranslate',
          });
        }
      }
      const written = new Set<string>();
      for (const output of outputs) {
        if (written.has(output.filePath)) continue;
        written.add(output.filePath);
        const result = await window.ipc.invoke('saveSubtitleFile', {
          ...output,
          subtitles: mergedSubtitles,
        });
        if (result?.error) throw new Error(result.error);
      }
      toast.success(t('subtitleSavedSuccess'));
    } catch (error) {
      console.error('Error saving subtitles:', error);
      toast.error(t('saveFailed'));
    }
  };

  // Calculate subtitle statistics
  const getSubtitleStats = (): SubtitleStats => {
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
  };

  // Check if subtitle translation failed
  const isTranslationFailed = (subtitle: Subtitle): boolean => {
    if (!shouldShowTranslation) return false;
    return (
      subtitle.sourceContent &&
      subtitle.sourceContent.trim() !== '' &&
      (subtitle.translationStatus === 'failed' ||
        !subtitle.targetContent ||
        subtitle.targetContent.trim() === '' ||
        /^\[Translation failed:/.test(subtitle.targetContent.trim()))
    );
  };

  // Get the index of all subtitles that failed to be translated
  const getFailedTranslationIndices = (): number[] => {
    if (!shouldShowTranslation) return [];
    return mergedSubtitles
      .map((subtitle, index) => (isTranslationFailed(subtitle) ? index : -1))
      .filter((index) => index !== -1);
  };

  // Navigate to the next subtitle that failed to translate
  const goToNextFailedTranslation = (): void => {
    const failedIndices = getFailedTranslationIndices();
    if (failedIndices.length === 0) return;

    const nextIndex = failedIndices.find(
      (index) => index > currentSubtitleIndex,
    );
    if (nextIndex !== undefined) {
      setCurrentSubtitleIndex(nextIndex);
    } else {
      // If there is no subsequent failed item, jump to the first failed item
      setCurrentSubtitleIndex(failedIndices[0]);
    }
  };

  // Navigate to the previous subtitle that failed to be translated
  const goToPreviousFailedTranslation = (): void => {
    const failedIndices = getFailedTranslationIndices();
    if (failedIndices.length === 0) return;

    // Reverse search for failed items smaller than the current index
    const previousIndex = failedIndices
      .slice()
      .reverse()
      .find((index) => index < currentSubtitleIndex);

    if (previousIndex !== undefined) {
      setCurrentSubtitleIndex(previousIndex);
    } else {
      // If there is no preceding failed item, jump to the last failed item
      setCurrentSubtitleIndex(failedIndices[failedIndices.length - 1]);
    }
  };

  // ============ Edit enhancements ============

  // Seconds to timestamp string
  const secondsToTime = (seconds: number): string => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = (seconds % 60).toFixed(3);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.padStart(6, '0').replace('.', ',')}`;
  };

  // Save to history (for undo/redo)
  const pushToHistory = useCallback(
    (oldState: Subtitle[], newState: Subtitle[]) => {
      setHistory((prev) => {
        const newHistory = prev.slice(0, historyIndex + 1);
        if (newHistory.length === 0) {
          newHistory.push(JSON.parse(JSON.stringify(oldState)));
        }
        newHistory.push(JSON.parse(JSON.stringify(newState)));
        while (newHistory.length > maxHistoryLength) {
          newHistory.shift();
        }
        return newHistory;
      });
      setHistoryIndex((prev) => {
        if (prev === -1) return 1;
        return Math.min(prev + 1, maxHistoryLength - 1);
      });
    },
    [historyIndex],
  );

  // Update subtitles (with history)
  const updateSubtitles = useCallback(
    (newSubtitles: Subtitle[]) => {
      pushToHistory(mergedSubtitles, newSubtitles);
      setMergedSubtitles(newSubtitles);
    },
    [mergedSubtitles, pushToHistory],
  );

  // Cancel
  const handleUndo = useCallback(() => {
    if (historyIndex > 0 && history.length > 0) {
      const newIndex = historyIndex - 1;
      setHistoryIndex(newIndex);
      setMergedSubtitles(JSON.parse(JSON.stringify(history[newIndex])));
      setEditSnapshot(null);
    }
  }, [historyIndex, history]);

  // Redo
  const handleRedo = useCallback(() => {
    if (historyIndex < history.length - 1) {
      const newIndex = historyIndex + 1;
      setHistoryIndex(newIndex);
      setMergedSubtitles(JSON.parse(JSON.stringify(history[newIndex])));
      setEditSnapshot(null);
    }
  }, [historyIndex, history]);

  // Can it be revoked?/Redo
  const canUndo = historyIndex > 0 && history.length > 1;
  const canRedo = historyIndex < history.length - 1 && historyIndex >= 0;

  // Blur commit: when switching subtitles, save edits to history if modified
  useEffect(() => {
    if (
      previousSubtitleIndex !== -1 &&
      previousSubtitleIndex !== currentSubtitleIndex &&
      editSnapshot
    ) {
      const hasChanged =
        JSON.stringify(editSnapshot) !== JSON.stringify(mergedSubtitles);
      if (hasChanged) {
        pushToHistory(editSnapshot, mergedSubtitles);
      }
      setEditSnapshot(null);
    }
    setPreviousSubtitleIndex(currentSubtitleIndex);
  }, [currentSubtitleIndex, editSnapshot, mergedSubtitles, pushToHistory]);

  // Merge subtitles
  const handleMergeSubtitles = useCallback(
    (startIndex: number, endIndex: number) => {
      if (
        startIndex < 0 ||
        endIndex > mergedSubtitles.length ||
        startIndex >= endIndex
      )
        return;

      const toMerge = mergedSubtitles.slice(startIndex, endIndex);
      if (toMerge.length < 2) return;

      const mergedContent = toMerge
        .map((s) => s.sourceContent)
        .filter(Boolean)
        .join('\n');
      const mergedTarget = toMerge
        .map((s) => s.targetContent)
        .filter(Boolean)
        .join('\n');

      const startTime = toMerge[0].startTimeInSeconds || 0;
      const endTime = toMerge[toMerge.length - 1].endTimeInSeconds || 0;

      const merged: Subtitle = {
        ...toMerge[0],
        sourceContent: mergedContent,
        targetContent: mergedTarget,
        content: mergedContent.split('\n'),
        startEndTime: `${secondsToTime(startTime)} --> ${secondsToTime(endTime)}`,
        startTimeInSeconds: startTime,
        endTimeInSeconds: endTime,
      };

      const newSubtitles = [
        ...mergedSubtitles.slice(0, startIndex),
        merged,
        ...mergedSubtitles.slice(endIndex),
      ];

      newSubtitles.forEach((sub, idx) => {
        sub.id = String(idx + 1);
      });

      updateSubtitles(newSubtitles);
      toast.success(t('mergeSuccess'));
    },
    [mergedSubtitles, updateSubtitles, t],
  );

  // Split subtitle (supports custom split timestamp)
  const handleSplitSubtitle = useCallback(
    (index: number, splitPoint: number, splitTime?: number) => {
      if (index < 0 || index >= mergedSubtitles.length) return;

      const subtitle = mergedSubtitles[index];
      const content = subtitle.sourceContent || '';
      const targetContent = subtitle.targetContent || '';

      if (content.length < 2) return;

      const content1 = content.slice(0, splitPoint);
      const content2 = content.slice(splitPoint);
      const targetSplitPoint = Math.floor(
        targetContent.length * (splitPoint / Math.max(content.length, 1)),
      );
      const target1 = targetContent.slice(0, targetSplitPoint);
      const target2 = targetContent.slice(targetSplitPoint);

      const startTime = subtitle.startTimeInSeconds || 0;
      const endTime = subtitle.endTimeInSeconds || 0;
      const midTime =
        splitTime !== undefined
          ? splitTime
          : startTime + (endTime - startTime) / 2;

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

      const newSubtitles = [
        ...mergedSubtitles.slice(0, index),
        sub1,
        sub2,
        ...mergedSubtitles.slice(index + 1),
      ];

      newSubtitles.forEach((sub, idx) => {
        sub.id = String(idx + 1);
      });

      updateSubtitles(newSubtitles);
      toast.success(t('splitSuccess'));
    },
    [mergedSubtitles, updateSubtitles, t],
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
    setMergedSubtitles,
    updateSubtitles,
    videoPath,
    currentSubtitleIndex,
    setCurrentSubtitleIndex,
    videoInfo,
    hasTranslationFile,
    shouldShowTranslation,
    subtitleTracksForPlayer,
    handleSubtitleChange,
    handleSave,
    getSubtitleStats,
    // Translation failure related functions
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
    handleCursorPositionChange,
    getCursorPosition,
  };
};
