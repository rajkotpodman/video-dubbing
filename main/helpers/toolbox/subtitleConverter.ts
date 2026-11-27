/**
 * Subtitle format and encoding conversion core service
 *
 * Supports mutual conversion between SRT, VTT, ASS, SSA, LRC, and TXT;
 * cross-platform encoding detection and repair (UTF-8, UTF-8 BOM, GB18030, Big5);
 * Simplified/Traditional Chinese conversion, style tag stripping, and atomic file output.
 */

import fs from 'fs';
import { reserveToolboxOutput, toolboxOutputDirectory } from './outputPath';
import path from 'path';
import { Converter } from 'opencc-js';
import {
  detectBufferEncoding,
  decodeBufferToString,
  encodeStringToBuffer,
} from './encodingDetector';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleCues,
  serializeSubtitleCues,
  formatSrtTime,
  type SubtitleCue,
  type SubtitleFormat,
} from '../subtitleFormats';
import type {
  SubtitleConvertItemConfig,
  SubtitleConvertItemResult,
  ChineseConvertMode,
  EncodingDetectResult,
} from '../../../types/toolbox';

// Cache OpenCC converter instances to avoid repeated creation overhead
const converterCache: Partial<
  Record<ChineseConvertMode, (s: string) => string>
> = {};

function getOpenCCConverter(
  mode: ChineseConvertMode,
): ((s: string) => string) | null {
  if (mode === 'none') return null;
  if (converterCache[mode]) return converterCache[mode]!;

  const modeMap: Record<
    Exclude<ChineseConvertMode, 'none'>,
    [string, string]
  > = {
    s2t: ['cn', 't'],
    t2s: ['t', 'cn'],
    s2tw: ['cn', 'tw'],
    tw2s: ['tw', 'cn'],
    s2hk: ['cn', 'hk'],
    hk2s: ['hk', 'cn'],
  };

  const [from, to] = modeMap[mode];
  const cv = Converter({ from: from as any, to: to as any });
  converterCache[mode] = cv;
  return cv;
}

/** Strip ASS override tags and HTML formatting tags from text */
export function cleanSubtitleFormatting(text: string): string {
  if (!text) return '';
  return text
    .replace(/\{[^}]*\}/g, '') // Remove ASS styles such as {\an8} and {\pos(..)}
    .replace(/<\/?[a-zA-Z][^>]*>/g, '') // Remove HTML/VTT tags such as <i>, <b>, and <font color="...">
    .replace(/\\N/gi, '\n') // Convert ASS hard line breaks
    .replace(/\\h/g, ' ') // Convert ASS hard spaces
    .trim();
}

/**
 * Detect character encoding of a subtitle file
 */
export async function detectSubtitleFileEncoding(
  filePath: string,
): Promise<EncodingDetectResult> {
  const buffer = await fs.promises.readFile(filePath);
  return detectBufferEncoding(buffer);
}

/**
 * Read and preview the first N subtitle cues
 */
export async function previewSubtitleFile(
  filePath: string,
  forcedEncoding?: string,
  limit: number = 5,
): Promise<{ cues: SubtitleCue[]; format: string; encoding: string }> {
  const buffer = await fs.promises.readFile(filePath);
  const { text, detectedEncoding } = decodeBufferToString(
    buffer,
    forcedEncoding,
  );
  const format = detectSubtitleFormatFromContent(filePath, text);
  const cues = parseSubtitleCues(text, format);
  return {
    cues: cues.slice(0, limit),
    format,
    encoding: detectedEncoding,
  };
}

/**
 * Convert a single subtitle file
 */
export async function convertSubtitleFile(
  config: SubtitleConvertItemConfig,
): Promise<SubtitleConvertItemResult> {
  try {
    const {
      filePath,
      targetFormat,
      sourceEncoding = 'auto',
      targetEncoding = 'utf-8',
      chineseConversion = 'none',
      cleanFormatting = false,
      includeTimestampsInTxt = true,
      outputDir,
    } = config;

    if (!fs.existsSync(filePath)) {
      return {
        success: false,
        sourcePath: filePath,
        error: `Source file not found: ${filePath}`,
      };
    }

    const buffer = await fs.promises.readFile(filePath);
    const { text, detectedEncoding } = decodeBufferToString(
      buffer,
      sourceEncoding,
    );
    const sourceFormat = detectSubtitleFormatFromContent(filePath, text);
    let cues = parseSubtitleCues(text, sourceFormat);

    if (cues.length === 0 && sourceFormat !== 'txt') {
      return {
        success: false,
        sourcePath: filePath,
        detectedEncoding,
        error: 'No valid subtitle cues parsed from file',
      };
    }

    // 1. Clean formatting
    if (cleanFormatting) {
      cues = cues.map((cue) => ({
        ...cue,
        text: cleanSubtitleFormatting(cue.text),
      }));
    }

    // 2. Simplified/Traditional Chinese conversion
    const ccConverter = getOpenCCConverter(chineseConversion);
    if (ccConverter) {
      cues = cues.map((cue) => ({
        ...cue,
        text: ccConverter(cue.text),
      }));
    }

    // 3. Serialize to target format
    let outputContent = '';
    if (targetFormat === 'txt') {
      if (includeTimestampsInTxt) {
        outputContent = cues
          .map(
            (c, i) =>
              `${i + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(
                c.endMs,
              )}\n${c.text}\n`,
          )
          .join('\n');
      } else {
        outputContent = cues.map((c) => c.text).join('\n\n');
      }
    } else {
      outputContent = serializeSubtitleCues(
        cues,
        targetFormat as SubtitleFormat,
      );
    }

    // 4. Compute output path
    const dir = toolboxOutputDirectory(outputDir, filePath);
    const originalExt = path.extname(filePath);
    const baseName = path.basename(filePath, originalExt);

    let newFileName = `${baseName}.${targetFormat}`;
    let targetFilePath = path.join(dir, newFileName);

    // If the output path matches the source path (same-format overwrite), append _converted suffix to avoid overwriting the source file
    if (path.resolve(targetFilePath) === path.resolve(filePath)) {
      newFileName = `${baseName}_converted.${targetFormat}`;
      targetFilePath = path.join(dir, newFileName);
    }

    targetFilePath = reserveToolboxOutput(targetFilePath);
    // 5. Encode and write atomically
    const outputBuffer = encodeStringToBuffer(outputContent, targetEncoding);
    const tempFilePath = path.join(
      dir,
      `.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}.${targetFormat}`,
    );

    try {
      await fs.promises.writeFile(tempFilePath, outputBuffer);
      try {
        await fs.promises.rename(tempFilePath, targetFilePath);
      } catch {
        await fs.promises.copyFile(tempFilePath, targetFilePath);
      }
    } catch (error) {
      await fs.promises.unlink(targetFilePath).catch(() => {});
      throw error;
    } finally {
      await fs.promises.unlink(tempFilePath).catch(() => {});
    }

    return {
      success: true,
      sourcePath: filePath,
      outputPath: targetFilePath,
      format: targetFormat,
      count: cues.length,
      detectedEncoding,
    };
  } catch (err: any) {
    return {
      success: false,
      sourcePath: config.filePath,
      error: err.message || String(err),
    };
  }
}

/**
 * Batch convert subtitle files
 */
export async function batchConvertSubtitles(
  configs: SubtitleConvertItemConfig[],
): Promise<SubtitleConvertItemResult[]> {
  const results: SubtitleConvertItemResult[] = [];
  for (const cfg of configs) {
    const res = await convertSubtitleFile(cfg);
    results.push(res);
  }
  return results;
}
