/**
 * Utility functions related to subtitle proofreading
 * Encapsulates common subtitle detection, PendingFile creation, and related logic
 */

import { v4 as uuidv4 } from 'uuid';
import path from 'path';

// Detected subtitle information
export interface DetectedSubtitle {
  filePath: string;
  type: 'source' | 'translated' | 'bilingual' | 'unknown';
  language?: string;
  confidence: number;
}

// Document items to be proofread
export interface PendingFile {
  id: string;
  videoPath?: string;
  fileName: string;
  detectedSubtitles: DetectedSubtitle[];
  selectedSource?: string;
  selectedTarget?: string;
  proofreadDataFile?: string;
  finalTargetPath?: string;
  translateContent?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  status: 'pending' | 'proofreading' | 'completed';
  isSubtitleOnlyMode?: boolean; // Subtitle-only import mode; source subtitle cannot be switched
}

// Supported subtitle types
export type SubtitleType = 'source' | 'translated' | 'bilingual' | 'unknown';

type ReadOptions = { strict?: boolean };

function assertDetectedSubtitles(
  value: unknown,
): asserts value is DetectedSubtitle[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item) =>
        item &&
        typeof item.filePath === 'string' &&
        item.filePath.length > 0 &&
        ['source', 'translated', 'bilingual', 'unknown'].includes(item.type) &&
        Number.isFinite(item.confidence),
    )
  )
    throw new Error('INVALID_SUBTITLE_DETECTION_RESPONSE');
}

function assertResponse(result: any): void {
  if (result?.success !== true)
    throw new Error(result?.error || 'INVALID_SUBTITLE_DETECTION_RESPONSE');
}

async function assertExistingFile(filePath: string): Promise<void> {
  const result = await window.ipc.invoke('checkFileExists', { filePath });
  if (result?.exists !== true) throw new Error(`File not found: ${filePath}`);
}

/**
 * Determine whether subtitles are source or translated based on the user's task languages; falls back to the "en = source text" heuristic when language direction doesn't match.
 * Must stay consistent with the same-named logic in main/helpers/subtitleDetector.ts (modules cannot be shared across process boundaries).
 */
export function classifySubtitleLang(
  lang: string | undefined | null,
  sourceLanguage?: string,
  targetLanguage?: string,
): 'source' | 'translated' | 'unknown' {
  if (!lang) return 'unknown';
  if (sourceLanguage && sourceLanguage !== 'auto' && lang === sourceLanguage)
    return 'source';
  if (targetLanguage && lang === targetLanguage) return 'translated';
  return lang === 'en' ? 'source' : 'translated';
}

/**
 * Select the best source subtitles and translated subtitles from the list of detected subtitles
 */
export function selectBestSubtitles(
  detectedSubtitles: DetectedSubtitle[],
  excludeSource?: string,
): {
  bestSource: DetectedSubtitle | undefined;
  bestTarget: DetectedSubtitle | undefined;
} {
  // Source subtitles preference source or unknown Type
  const sourceSubtitles = detectedSubtitles
    .filter((s) => s.type === 'source' || s.type === 'unknown')
    .sort((a, b) => b.confidence - a.confidence);

  // Translated subtitles preferred translated Type
  const translatedSubtitles = detectedSubtitles
    .filter(
      (s) =>
        s.type === 'translated' &&
        (!excludeSource || s.filePath !== excludeSource),
    )
    .sort((a, b) => b.confidence - a.confidence);

  return {
    bestSource: sourceSubtitles[0],
    bestTarget: translatedSubtitles[0],
  };
}

/**
 * Create from video path PendingFile
 */
export async function createPendingFileFromVideo(
  videoPath: string,
  options: ReadOptions = {},
): Promise<PendingFile> {
  if (options.strict) await assertExistingFile(videoPath);
  // Detect associated subtitles
  const detectResult = await window.ipc.invoke('detectSubtitles', {
    videoPath,
    strict: options.strict,
  });

  if (options.strict) {
    assertResponse(detectResult);
    assertDetectedSubtitles(detectResult.data?.detectedSubtitles);
  }

  const detectedSubtitles: DetectedSubtitle[] = detectResult.success
    ? detectResult.data.detectedSubtitles
    : [];

  const { bestSource, bestTarget } = selectBestSubtitles(
    detectedSubtitles.filter((subtitle) => subtitle.confidence > 30),
  );

  return {
    id: uuidv4(),
    videoPath,
    fileName: path.basename(videoPath),
    detectedSubtitles,
    selectedSource: bestSource?.filePath,
    selectedTarget: bestTarget?.filePath,
    sourceLanguage: bestSource?.language,
    targetLanguage: bestTarget?.language,
    status: 'pending',
  };
}

/**
 * Create from subtitle file path PendingFile
 * @param sourceFilePath Source subtitle file path
 * @param detectRelated Whether to detect related subtitles (other subtitles in the same directory)
 */
export async function createPendingFileFromSubtitle(
  sourceFilePath: string,
  detectRelated: boolean = true,
  options: ReadOptions = {},
): Promise<PendingFile> {
  if (options.strict) await assertExistingFile(sourceFilePath);
  const sourceFileName = path.basename(sourceFilePath);
  const sourceBaseName = sourceFileName.replace(/\.[^.]+$/, '');

  // Detect source subtitle language
  const sourceLangResult = await window.ipc.invoke('detectLanguage', {
    filePath: sourceFilePath,
  });
  if (options.strict) assertResponse(sourceLangResult);
  const sourceLanguage = sourceLangResult.success
    ? sourceLangResult.data?.code
    : undefined;

  let detectedSubtitles: DetectedSubtitle[] = [];

  if (detectRelated) {
    // Use detection logic to obtain related subtitles in the same directory
    const detectResult = await window.ipc.invoke('detectSubtitles', {
      videoPath: sourceFilePath.replace(/\.[^.]+$/, '.mp4'), // Fake video paths to reuse detection logic
      strict: options.strict,
    });

    if (options.strict) {
      assertResponse(detectResult);
      assertDetectedSubtitles(detectResult.data?.detectedSubtitles);
    }

    if (detectResult.success && detectResult.data.detectedSubtitles) {
      detectedSubtitles = detectResult.data.detectedSubtitles;
    }
  }

  // Ensure the source subtitle is in the list (marked as source, 100% confidence)
  const sourceInList = detectedSubtitles.find(
    (s) => s.filePath === sourceFilePath,
  );
  if (!sourceInList) {
    detectedSubtitles.unshift({
      filePath: sourceFilePath,
      type: 'source',
      language: sourceLanguage,
      confidence: 100,
    });
  } else {
    // Update source subtitle information
    sourceInList.type = 'source';
    sourceInList.confidence = 100;
  }

  // A directory neighbor is only a candidate, not permission to edit it.
  // Reuse the backend's filename grouping, with the user's source kept fixed.
  let bestTranslated: DetectedSubtitle | undefined;
  if (detectRelated && detectedSubtitles.length > 1) {
    const matches = await window.ipc.invoke('matchSubtitleFiles', {
      files: detectedSubtitles.map((subtitle) => subtitle.filePath),
    });
    if (options.strict) {
      assertResponse(matches);
      if (!Array.isArray(matches.data))
        throw new Error('INVALID_SUBTITLE_MATCH_RESPONSE');
    }
    const pair = matches?.data?.find(
      (match) =>
        match.source === sourceFilePath || match.target === sourceFilePath,
    );
    const companion =
      pair?.source === sourceFilePath ? pair.target : pair?.source;
    bestTranslated = detectedSubtitles.find(
      (subtitle) =>
        subtitle.filePath === companion && companion !== sourceFilePath,
    );
  }

  return {
    id: uuidv4(),
    fileName: sourceBaseName,
    detectedSubtitles,
    selectedSource: sourceFilePath,
    selectedTarget: bestTranslated?.filePath,
    sourceLanguage,
    targetLanguage: bestTranslated?.language,
    status: 'pending',
    isSubtitleOnlyMode: true, // Marked as subtitle import mode
  };
}

/**
 * returns the available subtitle list in the directory of the subtitle file
 * @param subtitlePath Subtitle file path
 * @param sourceLanguage Source language of user tasks(Used to determine language direction,Optional)
 * @param targetLanguage Target language for user tasks(Used to determine language direction,Optional)
 */
export async function getAvailableSubtitles(
  subtitlePath: string,
  sourceLanguage?: string,
  targetLanguage?: string,
  options: ReadOptions = {},
): Promise<DetectedSubtitle[]> {
  const dir = path.dirname(subtitlePath);

  const scanResult = await window.ipc.invoke('scanDirectorySubtitles', {
    directoryPath: dir,
    strict: options.strict,
  });

  if (options.strict) {
    assertResponse(scanResult);
    if (
      !Array.isArray(scanResult.data) ||
      !scanResult.data.every((file) => typeof file === 'string')
    )
      throw new Error('INVALID_SUBTITLE_SCAN_RESPONSE');
  }

  if (!scanResult.success || !scanResult.data) {
    return [];
  }

  // Perform language detection and confidence calculation on each subtitle file.
  const detectedSubtitles = await Promise.all(
    scanResult.data.map(async (filePath: string) => {
      const langResult = await window.ipc.invoke('detectLanguage', {
        filePath,
      });
      if (options.strict) assertResponse(langResult);
      const lang = langResult.success ? langResult.data?.code : undefined;

      // Calculate confidence: files with the same base name as the source subtitle have higher confidence
      const sourceName = path
        .basename(subtitlePath, path.extname(subtitlePath))
        .replace(/\.\w{2,3}$/, '');
      const fileName = path
        .basename(filePath, path.extname(filePath))
        .replace(/\.\w{2,3}$/, '');
      const isRelated = sourceName === fileName;
      const confidence = isRelated ? 90 : 70;

      return {
        filePath,
        type: (filePath === subtitlePath
          ? 'source'
          : classifySubtitleLang(
              lang,
              sourceLanguage,
              targetLanguage,
            )) as SubtitleType,
        language: lang,
        confidence,
      };
    }),
  );

  return detectedSubtitles;
}

/**
 * Make sure the specified subtitle file is in the list
 * @param subtitles List of existing subtitles
 * @param filePath File path to ensure exists
 * @param type subtitle type
 * @param language language code
 * @returns Updated subtitle list
 */
export function ensureSubtitleInList(
  subtitles: DetectedSubtitle[],
  filePath: string | undefined,
  type: 'source' | 'translated',
  language?: string,
): DetectedSubtitle[] {
  if (!filePath) return subtitles;

  const exists = subtitles.some((s) => s.filePath === filePath);
  if (exists) return subtitles;

  return [
    ...subtitles,
    {
      filePath,
      type,
      language,
      confidence: 100, // The user has selected the highest confidence level
    },
  ];
}

/**
 * Load PendingFile from ProofreadItem (including detection of available subtitles)
 * @param item ProofreadItem data
 */
export async function loadPendingFileFromItem(
  item: {
    id: string;
    videoPath?: string;
    sourceSubtitlePath: string;
    targetSubtitlePath?: string;
    proofreadDataFile?: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    status: 'pending' | 'in_progress' | 'completed';
    detectedSubtitles?: DetectedSubtitle[];
  },
  options: ReadOptions = {},
): Promise<PendingFile> {
  if (options.strict) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.sourceSubtitlePath !== 'string' ||
      (!item.sourceSubtitlePath && !item.videoPath) ||
      !['pending', 'in_progress', 'completed'].includes(item.status) ||
      [
        'videoPath',
        'targetSubtitlePath',
        'proofreadDataFile',
        'sourceLanguage',
        'targetLanguage',
      ].some(
        (field) => item[field] !== undefined && typeof item[field] !== 'string',
      )
    )
      throw new Error('INVALID_PROOFREAD_ITEM');
    if (item.detectedSubtitles !== undefined)
      assertDetectedSubtitles(item.detectedSubtitles);
  }
  let detectedSubtitles: DetectedSubtitle[] = [];
  const isSubtitleOnlyMode = !item.videoPath;

  // Prefer saved detectedSubtitles on the item if present
  if (item.detectedSubtitles && item.detectedSubtitles.length > 0) {
    detectedSubtitles = item.detectedSubtitles.map((s) => ({
      filePath: s.filePath,
      type: s.type as 'source' | 'translated' | 'unknown',
      language: s.language,
      confidence: s.confidence,
    }));
  } else {
    // Otherwise re-detect
    if (item.videoPath) {
      // Video present: detect using video path
      const detectResult = await window.ipc.invoke('detectSubtitles', {
        videoPath: item.videoPath,
        strict: options.strict,
      });
      if (options.strict) {
        assertResponse(detectResult);
        assertDetectedSubtitles(detectResult.data?.detectedSubtitles);
      }
      if (detectResult.success) {
        detectedSubtitles = detectResult.data.detectedSubtitles || [];
      }
    } else if (item.sourceSubtitlePath) {
      // Subtitles only: detect other subtitle files in the same directory (determine source/target by user's task language direction)
      const userConfig = await window.ipc.invoke('getUserConfig');
      detectedSubtitles = await getAvailableSubtitles(
        item.sourceSubtitlePath,
        item.sourceLanguage || userConfig?.sourceLanguage,
        item.targetLanguage || userConfig?.targetLanguage,
        options,
      );
    }
  }

  // Make sure the selected subtitle is in the list
  detectedSubtitles = ensureSubtitleInList(
    detectedSubtitles,
    item.sourceSubtitlePath,
    'source',
    item.sourceLanguage,
  );
  detectedSubtitles = ensureSubtitleInList(
    detectedSubtitles,
    item.targetSubtitlePath,
    'translated',
    item.targetLanguage,
  );

  return {
    id: item.id,
    videoPath: item.videoPath,
    fileName: item.videoPath
      ? path.basename(item.videoPath)
      : path.basename(item.sourceSubtitlePath),
    detectedSubtitles,
    selectedSource: item.sourceSubtitlePath,
    selectedTarget: item.targetSubtitlePath,
    proofreadDataFile: item.proofreadDataFile,
    sourceLanguage: item.sourceLanguage,
    targetLanguage: item.targetLanguage,
    status:
      item.status === 'completed'
        ? 'completed'
        : item.status === 'in_progress'
          ? 'proofreading'
          : 'pending',
    isSubtitleOnlyMode,
  };
}

/**
 * Convert PendingFile to save format (used to create/update task)
 */
export function pendingFileToSaveFormat(file: PendingFile): {
  id: string;
  videoPath?: string;
  sourceSubtitlePath: string;
  targetSubtitlePath?: string;
  proofreadDataFile?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  detectedSubtitles: DetectedSubtitle[];
  status: 'pending' | 'in_progress' | 'completed';
} {
  // will PendingFile of status mapped to ProofreadItem of status
  const itemStatus =
    file.status === 'completed'
      ? 'completed'
      : file.status === 'proofreading'
        ? 'in_progress'
        : 'pending';

  return {
    id: file.id, // keep original ID
    videoPath: file.videoPath,
    sourceSubtitlePath: file.selectedSource || '',
    targetSubtitlePath: file.selectedTarget,
    proofreadDataFile: file.proofreadDataFile,
    sourceLanguage: file.sourceLanguage,
    targetLanguage: file.targetLanguage,
    detectedSubtitles: file.detectedSubtitles.map((s) => ({
      filePath: s.filePath,
      type: s.type,
      language: s.language,
      confidence: s.confidence,
    })),
    status: itemStatus,
  };
}
