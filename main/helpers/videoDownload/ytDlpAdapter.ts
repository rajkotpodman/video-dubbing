import * as fs from 'fs';
import * as path from 'path';
import type {
  DownloadEntryMeta,
  DownloadQuality,
} from '../../../types/download';
import {
  claimSubtitleFileNames,
  parseYtDlpFilePathLine,
  parseYtDlpPreflightJson,
  parseYtDlpProgressLine,
  tailForError,
  YTDLP_FILEPATH_PREFIX,
  YTDLP_PROGRESS_TEMPLATE,
  YTDLP_SUBTITLES_PREFIX,
  YTDLP_SUBTITLE_LANGS,
  parseYtDlpSubtitlePaths,
} from './parsers';
import {
  ffmpegLocation,
  getProxyUrl,
  runProcess,
  type DownloadEngineAdapter,
  type DownloadJobOptions,
  type DownloadJobResult,
  type PreflightOptions,
} from './engineAdapter';

const PREFLIGHT_TIMEOUT_MS = 45_000;

/** Output template: title + site id ensures uniqueness; extension is left to the engine (may change after muxing) */
const OUTPUT_TEMPLATE = '%(title)s [%(id)s].%(ext)s';

function qualityArgs(quality: DownloadQuality): string[] {
  // -S res:N is a preference sort: steps down to the nearest available tier instead of failing
  if (quality === '1080p') return ['-S', 'res:1080'];
  if (quality === '720p') return ['-S', 'res:720'];
  return [];
}

function commonArgs(): string[] {
  const args = ['--ignore-config', '--no-warnings', '--newline'];
  const proxy = getProxyUrl();
  if (proxy) args.push('--proxy', proxy);
  return args;
}

/**
 * Restrict recognition to requested_subtitles reported after conversion/move.
 * Matching old files in the output directory are never implicitly claimed.
 */
async function claimReportedSubtitles(
  videoPaths: string[],
  reported: string[],
): Promise<string[]> {
  const claimed: string[] = [];
  for (const videoPath of videoPaths) {
    const dir = path.dirname(videoPath);
    try {
      const names = reported
        .filter((file) => path.dirname(file) === dir)
        .map((file) => path.basename(file));
      for (const name of claimSubtitleFileNames(
        path.basename(videoPath),
        names,
      )) {
        const full = path.join(dir, name);
        if (!claimed.includes(full) && (await fs.promises.stat(full)).isFile())
          claimed.push(full);
      }
    } catch {
      // Directory read failed: skip subtitle claiming for this video
    }
  }
  return claimed;
}

export const ytDlpAdapter: DownloadEngineAdapter = {
  engine: 'yt-dlp',

  async preflight(
    binaryPath: string,
    opts: PreflightOptions,
  ): Promise<DownloadEntryMeta> {
    const args = [
      ...commonArgs(),
      ...(opts.cookieFilePath ? ['--cookies', opts.cookieFilePath] : []),
      '-J',
      '--flat-playlist',
      '--',
      opts.url,
    ];
    const result = await runProcess(binaryPath, args, {
      timeoutMs: opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new Error(tailForError(result.stderr || result.stdout));
    }
    return parseYtDlpPreflightJson(result.stdout);
  },

  async download(
    binaryPath: string,
    opts: DownloadJobOptions,
  ): Promise<DownloadJobResult> {
    const args = [
      ...commonArgs(),
      ...(opts.cookieFilePath ? ['--cookies', opts.cookieFilePath] : []),
      '-c',
      '-P',
      opts.savePath,
      '-o',
      OUTPUT_TEMPLATE,
      '--ffmpeg-location',
      ffmpegLocation(),
      '--progress-template',
      `download:${YTDLP_PROGRESS_TEMPLATE}`,
      // --print implies simulate by default and must be explicitly disabled; after_move gives the final path after mux/move.
      // %(filepath)j = JSON ASCII escaping: frozen Windows yt-dlp pipes use the ANSI code page, so raw printing
      // non-ASCII filenames guarantees mojibake (see parser comment for details); ASCII escapes are code-page independent.
      '--no-simulate',
      '--print',
      `after_move:${YTDLP_FILEPATH_PREFIX}%(filepath)j`,
      '--print',
      `after_move:${YTDLP_SUBTITLES_PREFIX}%(requested_subtitles)j`,
      ...qualityArgs(opts.quality),
      // Official subtitles only: manual subtitles only (without --write-auto-subs), converted to srt
      // (relies on the injected --ffmpeg-location; yt-dlp keeps the original format if conversion fails)
      ...(opts.writeSubs
        ? [
            '--write-subs',
            '--sub-langs',
            YTDLP_SUBTITLE_LANGS,
            '--convert-subs',
            'srt',
          ]
        : []),
      opts.expandPlaylist ? '--yes-playlist' : '--no-playlist',
      '--',
      opts.url,
    ];

    const outputPaths: string[] = [];
    const reportedSubtitles: string[] = [];
    let lineBuffer = '';
    const handleStdout = (chunk: string) => {
      lineBuffer += chunk;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        reportedSubtitles.push(...parseYtDlpSubtitlePaths(line));
        const filePath = parseYtDlpFilePathLine(line);
        if (filePath) {
          outputPaths.push(filePath);
          continue;
        }
        const progress = parseYtDlpProgressLine(line);
        if (progress) opts.onProgress(progress);
      }
    };

    const result = await runProcess(binaryPath, args, {
      signal: opts.signal,
      onStdout: handleStdout,
    });
    // Flush remaining partial line (last line at process exit may lack a trailing newline)
    if (lineBuffer) handleStdout('\n');

    if (result.code !== 0) {
      throw new Error(tailForError(result.stderr || result.stdout));
    }
    if (outputPaths.length === 0) {
      throw new Error('yt-dlp finished without reporting output file');
    }
    if (!opts.writeSubs) return { outputPaths };
    const subtitlePaths = await claimReportedSubtitles(
      outputPaths,
      reportedSubtitles,
    );
    return {
      outputPaths,
      ...(subtitlePaths.length ? { subtitlePaths } : {}),
    };
  },
};
