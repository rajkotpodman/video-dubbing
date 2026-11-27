/**
 * Subtitle merging: filter/style helpers and media/subtitle file info utilities.
 *
 * Core merge execution has moved to the unified compose engine (compose/composeRunner + composeQueue,
 * supporting single-pass encoding for the subtitle x audio-track matrix); this module retains burn-in
 * filter building (force_style / ASS generation, shared with preview IPC), safe path copies, and
 * video/subtitle inspection utilities.
 */

import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { logMessage } from './storeManager';
import type { SubtitleStyle, VideoInfo } from '../../types/subtitleMerge';
import { buildStyledAssDocument } from './assCanvas';
import { resolveAssFonts } from './assFonts';
import { normalizeAssFontSections } from './assEmbeddedFonts';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleCues,
} from './subtitleFormats';
import {
  buildAssDocument,
  cssColorToAss,
  convertAlignment,
  backOpacityToAssAlpha,
} from './assStyleBuilder';
import {
  containsCJK,
  resolveBurnFontName,
  isFontAvailable,
  newFontFallbackReport,
  summarizeFontFallbackReport,
  embeddedFontContext,
} from './fontResolver';
import { probeVideoInfo } from './toolbox/videoTrimmer';
import { assertValidSubtitleStyle } from '../../types/subtitleStyleValidation';
import { writableComposeExtension } from '../../types/composeContainer';

// Set ffmpeg path
const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
ffmpeg.setFfmpegPath(ffmpegPath);

/** Cancellation sentinel: renderer uses this to distinguish cancellation from real errors */
export const MERGE_CANCELLED = 'MERGE_CANCELLED';

/**
 * Build the force_style parameter string (used only for the style-override path on ASS/SSA inputs;
 * SRT/VTT/LRC inputs go through the pre-generated ASS pipeline, see assStyleBuilder.buildAssDocument).
 * Color mapping matches buildAssStyleLine (BorderStyle=3 background box color comes from OutlineColour).
 */
export function buildForceStyle(style: SubtitleStyle): string {
  const parts: string[] = [];
  const assAlpha = backOpacityToAssAlpha(style.backOpacity);
  const isBoxMode = style.borderStyle === 3;

  // Font settings
  parts.push(`FontName=${style.fontName}`);
  parts.push(`FontSize=${style.fontSize}`);

  // Color settings (ASS format; in box mode libass uses OutlineColour to draw the background box)
  parts.push(`PrimaryColour=${cssColorToAss(style.primaryColor)}`);
  parts.push(
    `OutlineColour=${
      isBoxMode
        ? cssColorToAss(style.backColor, assAlpha)
        : cssColorToAss(style.outlineColor)
    }`,
  );
  parts.push(`BackColour=${cssColorToAss(style.backColor, assAlpha)}`);

  // Font style
  if (style.bold) parts.push('Bold=1');
  if (style.italic) parts.push('Italic=1');
  if (style.underline) parts.push('Underline=1');

  // Border and shadow (matches buildAssStyleLine: in box mode Outline is clamped to >= 1 and Shadow to 0)
  parts.push(`BorderStyle=${style.borderStyle}`);
  parts.push(
    `Outline=${isBoxMode ? Math.max(style.outline, 1) : style.outline}`,
  );
  parts.push(`Shadow=${isBoxMode ? 0 : style.shadow}`);

  // Alignment (converted to ASS format)
  const assAlignment = convertAlignment(style.alignment);
  parts.push(`Alignment=${assAlignment}`);

  // Margins
  parts.push(`MarginL=${style.marginL}`);
  parts.push(`MarginR=${style.marginR}`);
  parts.push(`MarginV=${style.marginV}`);

  return parts.join(',');
}

/**
 * Escape a subtitle path for placement inside single quotes in a filter (`ass='...'`).
 * FFmpeg parses the filter graph first and then filter options; single quotes in the path must be protected at both layers.
 */
export function escapeSubtitlePath(subtitlePath: string): string {
  return (
    subtitlePath
      .replace(/\\/g, '/')
      // Option layer: escape colons in Windows drive letters and single quotes in the path.
      .replace(/[:']/g, '\\$&')
      // Filtergraph layer: backslashes cannot escape single quotes inside single quotes, so close, escape, and reopen.
      // Outer single quotes protect commas, semicolons, brackets, and spaces from swallowing trailing filters like crop.
      .replace(/'/g, "'\\''")
  );
}

/**
 * Copy a subtitle file to the temp directory using a safe filename (no special characters)
 * and return the temporary file path. Callers must clean up the temp file after use.
 *
 * This is the most reliable way to handle paths containing special characters (such as single quotes '),
 * since ffmpeg filter string parsing can behave inconsistently across versions and wrapper libraries.
 */
export function createSafeSubtitleCopy(subtitlePath: string): string {
  const ext = path.extname(subtitlePath);
  const tmpDir = path.join(os.tmpdir(), 'video-subtitle-master');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  const safeName = `subtitle_${Date.now()}${ext}`;
  const tmpPath = path.join(tmpDir, safeName);
  fs.copyFileSync(subtitlePath, tmpPath);
  logMessage(`Created temp subtitle file: ${tmpPath}`, 'info');
  return tmpPath;
}

/**
 * Clean up temp subtitle file
 */
export function cleanupTempSubtitle(tmpPath: string): void {
  try {
    if (tmpPath.includes('video-subtitle-master') && fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
      logMessage(`Cleaned up temp subtitle file: ${tmpPath}`, 'info');
    }
  } catch (err) {
    logMessage(`Failed to clean up temp file: ${err}`, 'warning');
  }
}

/**
 * Generate an ASS document for a subtitle file using the current style (shared between burn-in and preview for WYSIWYG fidelity).
 * Normalizes system font aliases and writes explicit fallback fonts only for missing glyphs.
 */
export function buildAssForSubtitle(
  subtitleContent: string,
  subtitlePath: string,
  style: SubtitleStyle,
) {
  assertValidSubtitleStyle(style);
  const format = detectSubtitleFormatFromContent(subtitlePath, subtitleContent);
  const cues = parseSubtitleCues(subtitleContent, format);
  const fontContext =
    format === 'ass' ? embeddedFontContext(subtitleContent) : [];

  let effectiveStyle = style;
  const hasCJK = containsCJK(subtitleContent);
  const burnFont = resolveBurnFontName(style.fontName, hasCJK, fontContext);
  if (burnFont !== style.fontName) {
    effectiveStyle = { ...style, fontName: burnFont };
    logMessage(
      `Subtitle font "${style.fontName}" resolved to "${burnFont}"`,
      isFontAvailable(style.fontName, fontContext) ? 'info' : 'warning',
    );
  }

  const styled =
    format === 'ass'
      ? buildStyledAssDocument(subtitleContent, effectiveStyle)
      : { content: buildAssDocument(cues, effectiveStyle), translateY: 0 };
  const fallbackReport = newFontFallbackReport();
  const resolved = resolveAssFonts(
    styled.content,
    effectiveStyle.fontName,
    fontContext,
    fallbackReport,
  );
  const fontReport = summarizeFontFallbackReport(fallbackReport);
  for (const fallback of fontReport.fallbacks)
    logMessage(
      `Font "${fallback.from}" is missing some glyphs (e.g., "${fallback.sample}"); rendered with "${fallback.to}"`,
      'warning',
    );
  if (fontReport.missingGlyphs.length)
    logMessage(
      `No installed font contains these characters; they will render as boxes: ${fontReport.missingGlyphs.join('')}. Consider installing Noto Sans CJK`,
      'warning',
    );
  const embeddedFonts = new Map<
    string,
    { fontNames: string[]; id: string; data: Uint8Array }
  >();
  for (const font of fontContext) {
    const existing = embeddedFonts.get(font.id!);
    if (existing) {
      if (!existing.fontNames.includes(font.fontName))
        existing.fontNames.push(font.fontName);
    } else
      embeddedFonts.set(font.id!, {
        fontNames: [font.fontName],
        id: font.id!,
        data: new Uint8Array(font.data!),
      });
  }
  return {
    assContent: normalizeAssFontSections(resolved.content),
    translateY: styled.translateY,
    fontNames: resolved.fontNames,
    effectiveStyle,
    fontSubstituted: !isFontAvailable(style.fontName, fontContext),
    fontReport,
    embeddedFonts: Array.from(embeddedFonts.values()),
  };
}

/**
 * Get video info
 */
export async function getVideoInfo(videoPath: string): Promise<VideoInfo> {
  try {
    return await new Promise<VideoInfo>((resolve, reject) => {
      ffmpeg.ffprobe(videoPath, (err, metadata) => {
        if (err) {
          logMessage(`Failed to get video info: ${err.message}`, 'error');
          reject(err);
          return;
        }

        const videoStream = metadata.streams.find(
          (s) => s.codec_type === 'video',
        );
        if (!videoStream?.width || !videoStream.height) {
          reject(new Error('No video dimensions in media metadata'));
          return;
        }
        try {
          const stats = fs.statSync(videoPath);
          resolve({
            path: videoPath,
            fileName: path.basename(videoPath),
            duration: metadata.format.duration || 0,
            width: videoStream.width,
            height: videoStream.height,
            size: stats.size,
            hasAudio: metadata.streams.some(
              (stream) => stream.codec_type === 'audio',
            ),
          });
        } catch (error) {
          reject(error);
        }
      });
    });
  } catch {
    // Packaged installations include FFmpeg, not a system ffprobe binary.
    const info = await probeVideoInfo(videoPath);
    if (!info.width || !info.height)
      throw new Error('No video stream in selected media');
    return { path: videoPath, fileName: path.basename(videoPath), ...info };
  }
}

/**
 * Generate default output path
 */
export function generateOutputPath(
  videoPath: string,
  suffix: string = '_subtitled',
): string {
  const dir = path.dirname(videoPath);
  const ext = path.extname(videoPath);
  const baseName = path.basename(videoPath, ext);
  // Keep source container; WebM/Ogg cannot hold burned-in H.264 + dubbed AAC, so fall back to MP4 (#521)
  return path.join(dir, `${baseName}${suffix}${writableComposeExtension(ext)}`);
}

/**
 * Check subtitle file format
 */
export function getSubtitleFormat(subtitlePath: string): string {
  const ext = path.extname(subtitlePath).toLowerCase();
  const formatMap: Record<string, string> = {
    '.srt': 'srt',
    '.ass': 'ass',
    '.ssa': 'ssa',
    '.vtt': 'vtt',
  };
  return formatMap[ext] || 'unknown';
}

/**
 * Count subtitle entries
 */
export async function countSubtitles(subtitlePath: string): Promise<number> {
  try {
    const content = await fs.promises.readFile(subtitlePath, 'utf-8');
    const format = getSubtitleFormat(subtitlePath);

    if (format === 'srt') {
      // SRT format: count by numeric sequence indices
      const matches = content.match(/^\d+\s*$/gm);
      return matches ? matches.length : 0;
    } else if (format === 'ass' || format === 'ssa') {
      // ASS/SSA format: count by Dialogue lines
      const matches = content.match(/^Dialogue:/gm);
      return matches ? matches.length : 0;
    } else if (format === 'vtt') {
      // VTT format: count by timestamp lines
      const matches = content.match(/^\d{2}:\d{2}/gm);
      return matches ? matches.length : 0;
    }

    return 0;
  } catch (error) {
    logMessage(`Failed to count subtitles: ${error}`, 'error');
    return 0;
  }
}
