/**
 * Subtitle file detector
 * Detects subtitle files corresponding to a video and pairs subtitle files by rules
 */

import path from 'path';
import fs from 'fs-extra';
import {
  DetectedSubtitle,
  SubtitleDetectionResult,
  SubtitleMatchResult,
} from '../../types/proofread';
import { detectLanguageFromFilename } from './languageDetector';
import { store } from './storeManager';

// Supported subtitle formats
const SUBTITLE_EXTENSIONS = ['.srt', '.vtt', '.ass', '.ssa', '.lrc'];

// Supported video formats
const VIDEO_EXTENSIONS = [
  '.mp4',
  '.avi',
  '.mov',
  '.mkv',
  '.flv',
  '.wmv',
  '.webm',
  '.3gp',
  '.ts',
  '.m4v',
];

// Common keywords for translated subtitles
const TRANSLATED_KEYWORDS = ['translated', '\u7ffb\u8bd1', 'target', 'trans'];

// Common keywords for source subtitles
const SOURCE_KEYWORDS = ['source', '\u539f\u6587', 'original', 'orig'];

/**
 * Determine whether a subtitle is source or translated based on the user's task languages;
 * falls back to the "en = source" heuristic when languages do not match.
 * Kept consistent with the identically named logic in renderer/lib/proofreadUtils.ts (modules cannot be shared across the process boundary).
 */
function classifySubtitleLang(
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
 * Read user-configured task languages (source/target) for language-role classification
 */
function getUserTaskLanguages(): {
  sourceLanguage?: string;
  targetLanguage?: string;
} {
  const userConfig = store.get('userConfig') || {};
  return {
    sourceLanguage: userConfig.sourceLanguage,
    targetLanguage: userConfig.targetLanguage,
  };
}

/**
 * Check whether a file is a video file
 */
export function isVideoExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return VIDEO_EXTENSIONS.includes(ext);
}

/**
 * Check whether a file is a subtitle file
 */
export function isSubtitleExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUBTITLE_EXTENSIONS.includes(ext);
}

/**
 * Detect subtitle files corresponding to a video file
 */
export async function detectSubtitlesForVideo(
  videoPath: string,
  sourceLanguage: string,
  targetLanguage: string,
  options: { strict?: boolean } = {},
): Promise<SubtitleDetectionResult> {
  const directory = path.dirname(videoPath);
  const videoName = path.basename(videoPath, path.extname(videoPath));

  // Collect all subtitle files in the directory
  let files: string[] = [];
  try {
    const allFiles = await fs.readdir(directory);
    files = allFiles.filter((f) => isSubtitleExtension(f));
  } catch (error) {
    if (options.strict) throw error;
    console.error('Error reading directory:', error);
    return { videoFile: videoPath, detectedSubtitles: [] };
  }

  const detectedSubtitles: DetectedSubtitle[] = [];

  // Empty string from caller means unspecified languages; fall back to user-configured task languages
  const userLangs = getUserTaskLanguages();
  const effectiveSourceLanguage = sourceLanguage || userLangs.sourceLanguage;
  const effectiveTargetLanguage = targetLanguage || userLangs.targetLanguage;

  for (const file of files) {
    const filePath = path.join(directory, file);
    const detection = analyzeSubtitleFile(
      filePath,
      videoName,
      effectiveSourceLanguage,
      effectiveTargetLanguage,
    );
    if (detection) {
      detectedSubtitles.push(detection);
    }
  }

  // Sort by confidence descending
  detectedSubtitles.sort((a, b) => b.confidence - a.confidence);

  return {
    videoFile: videoPath,
    detectedSubtitles,
  };
}

/**
 * Analyze a single subtitle file to determine its type and match confidence
 * Detects language automatically from the filename instead of relying on preset languages
 */
function analyzeSubtitleFile(
  filePath: string,
  videoName: string,
  sourceLanguage?: string,
  targetLanguage?: string,
): DetectedSubtitle | null {
  const fileName = path.basename(filePath, path.extname(filePath));
  const fileNameLower = fileName.toLowerCase();
  const videoNameLower = videoName.toLowerCase();

  // Attempt to detect language from filename
  const langDetection = detectLanguageFromFilename(filePath);
  const detectedLangCode = langDetection?.code;

  // Rule 1: Exact same name as video (highest confidence, the most common naming convention)
  if (fileNameLower === videoNameLower) {
    return {
      type: 'source',
      filePath,
      language: detectedLangCode, // May or may not be present
      confidence: 95,
    };
  }

  // Rule 2: Language code detected and filename matches video name (e.g., test.en.srt)
  if (detectedLangCode) {
    // Strip language suffix and check whether it matches the video name
    const baseName = fileNameLower.replace(/\.[a-z]{2}(?:-[a-z]{2,4})?$/i, '');

    if (baseName === videoNameLower || fileNameLower.includes(videoNameLower)) {
      // Classify as source/translated using user task languages; fall back to "en = source" heuristic on mismatch
      const type = classifySubtitleLang(
        detectedLangCode,
        sourceLanguage,
        targetLanguage,
      );
      return {
        type,
        filePath,
        language: detectedLangCode,
        confidence: 90,
      };
    }
  }

  // Rule 3: Contains translated keyword and video name
  if (
    TRANSLATED_KEYWORDS.some((kw) => fileNameLower.includes(kw)) &&
    fileNameLower.includes(videoNameLower)
  ) {
    return { type: 'translated', filePath, confidence: 75 };
  }

  // Rule 4: Contains source keyword and video name
  if (
    SOURCE_KEYWORDS.some((kw) => fileNameLower.includes(kw)) &&
    fileNameLower.includes(videoNameLower)
  ) {
    return { type: 'source', filePath, confidence: 75 };
  }

  // Rule 5: Filename contains video name (low confidence)
  if (
    fileNameLower.includes(videoNameLower) ||
    videoNameLower.includes(fileNameLower)
  ) {
    // Include detected language if available
    return {
      type: 'unknown',
      filePath,
      language: detectedLangCode,
      confidence: 50,
    };
  }

  // Rule 6: Other subtitles in the same directory (lowest confidence)
  return {
    type: 'unknown',
    filePath,
    language: detectedLangCode,
    confidence: 30,
  };
}

/**
 * Extract base name from filename (stripping language suffix)
 */
function extractBaseName(fileName: string): string {
  const name = path.basename(fileName, path.extname(fileName));

  // Common language code patterns (remove common language suffixes)
  const langPatterns = [
    /\.[a-z]{2}(?:-[A-Za-z]{2,4})?$/i, // .en, .zh-CN, etc.
    /_(en|zh|ja|ko|fr|de|es|ru|pt|it)$/i, // _en, _zh, etc.
    /\.(chinese|english|japanese|korean)$/i, // .chinese, .english, etc.
  ];

  for (const pattern of langPatterns) {
    if (pattern.test(name)) {
      return name.replace(pattern, '');
    }
  }

  return name;
}

/**
 * Automatically pair subtitle files by filename rules
 * Detects language from filenames automatically instead of requiring preset languages
 */
export async function matchSubtitlesByRules(
  files: string[],
  sourceLanguage?: string,
  targetLanguage?: string,
): Promise<SubtitleMatchResult[]> {
  // Empty string from caller means unspecified languages; fall back to user-configured task languages
  const userLangs = getUserTaskLanguages();
  const effectiveSourceLanguage = sourceLanguage || userLangs.sourceLanguage;
  const effectiveTargetLanguage = targetLanguage || userLangs.targetLanguage;

  // Group by directory and base filename
  const fileGroups = new Map<string, string[]>();

  for (const file of files) {
    if (!isSubtitleExtension(file)) continue;

    const dir = path.dirname(file);
    const baseName = extractBaseName(file);
    const key = `${dir}/${baseName}`;

    if (!fileGroups.has(key)) {
      fileGroups.set(key, []);
    }
    fileGroups.get(key)!.push(file);
  }

  const results: SubtitleMatchResult[] = [];

  // Match files within each group
  for (const [key, groupFiles] of Array.from(fileGroups.entries())) {
    const match: SubtitleMatchResult = {
      baseName: path.basename(key),
    };

    // Detect each file's language and classify source/translated role by user task languages
    const filesWithLang: Array<{
      file: string;
      lang: string | undefined;
      isEnglish: boolean;
      role: 'source' | 'translated' | 'unknown';
    }> = groupFiles.map((file) => {
      const detection = detectLanguageFromFilename(file);
      return {
        file,
        lang: detection?.code,
        isEnglish: detection?.code === 'en',
        role: classifySubtitleLang(
          detection?.code,
          effectiveSourceLanguage,
          effectiveTargetLanguage,
        ),
      };
    });

    // Pair files with detected languages by role (mutually exclusive: each file is either source or translated)
    const detectedFiles = filesWithLang.filter((f) => f.lang);
    let sourceFile = detectedFiles.find((f) => f.role === 'source');
    let translatedFile = detectedFiles.find((f) => f.role === 'translated');

    // On classification conflict (multiple detected-language files all resolve to the same role and cannot form a pair),
    // fall back to the legacy "English = source, non-English = translated" pairing behavior
    if (detectedFiles.length >= 2 && (!sourceFile || !translatedFile)) {
      sourceFile = detectedFiles.find((f) => f.isEnglish);
      translatedFile = detectedFiles.find((f) => !f.isEnglish);
    }

    if (sourceFile) {
      match.source = sourceFile.file;
      match.sourceLanguage = sourceFile.lang;
    }
    if (translatedFile) {
      match.target = translatedFile.file;
      match.targetLanguage = translatedFile.lang;
    }

    // If no language was detected, match by keywords
    if (!match.source && !match.target) {
      for (const file of groupFiles) {
        const fileName = path.basename(file, path.extname(file)).toLowerCase();

        if (SOURCE_KEYWORDS.some((kw) => fileName.includes(kw))) {
          match.source = file;
        } else if (TRANSLATED_KEYWORDS.some((kw) => fileName.includes(kw))) {
          match.target = file;
        } else if (!match.source) {
          // Default first file as source
          match.source = file;
        } else if (!match.target) {
          match.target = file;
        }
      }
    }

    // If only one side was detected, fill the other with fallback logic
    if (match.source && !match.target && groupFiles.length > 1) {
      const other = groupFiles.find((f) => f !== match.source);
      if (other) {
        match.target = other;
        const detection = detectLanguageFromFilename(other);
        match.targetLanguage = detection?.code;
      }
    }
    if (!match.source && match.target && groupFiles.length > 1) {
      const other = groupFiles.find((f) => f !== match.target);
      if (other) {
        match.source = other;
        const detection = detectLanguageFromFilename(other);
        match.sourceLanguage = detection?.code;
      }
    }

    // Only include groups that have at least one file
    if (match.source || match.target) {
      results.push(match);
    }
  }

  return results;
}

/**
 * Scan directory for all subtitle files
 */
export async function scanDirectoryForSubtitles(
  directoryPath: string,
  options: { strict?: boolean } = {},
): Promise<string[]> {
  const subtitleFiles: string[] = [];

  try {
    const files = await fs.readdir(directoryPath);

    for (const file of files) {
      const filePath = path.join(directoryPath, file);
      const stat = await fs.stat(filePath);

      if (stat.isFile() && isSubtitleExtension(file)) {
        subtitleFiles.push(filePath);
      }
    }
  } catch (error) {
    if (options.strict) throw error;
    console.error('Error scanning directory:', error);
  }

  return subtitleFiles;
}

/**
 * Smart directory scan - returns video and subtitle files
 */
export async function smartScanDirectory(
  directoryPath: string,
  options: { strict?: boolean } = {},
): Promise<{ videos: string[]; subtitles: string[] }> {
  const videos: string[] = [];
  const subtitles: string[] = [];

  try {
    const files = await fs.readdir(directoryPath);

    for (const file of files) {
      const filePath = path.join(directoryPath, file);
      const stat = await fs.stat(filePath);

      if (stat.isFile()) {
        if (isVideoExtension(file)) {
          videos.push(filePath);
        } else if (isSubtitleExtension(file)) {
          subtitles.push(filePath);
        }
      }
    }
  } catch (error) {
    if (options.strict) throw error;
    console.error('Error scanning directory:', error);
  }

  return { videos, subtitles };
}

/**
 * Verify that a subtitle file exists and is readable
 */
export async function validateSubtitleFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.R_OK);
    return isSubtitleExtension(filePath);
  } catch {
    return false;
  }
}
