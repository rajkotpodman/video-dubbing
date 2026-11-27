/**
 * Video to high-definition animated GIF service
 *
 * Uses a two-pass palette algorithm (PaletteGen + PaletteUse) to avoid color banding and severe noise from standard GIF conversion;
 * combines Lanczos high-quality downsampling and adaptive frame rate to produce high-quality, size-balanced GIFs.
 */

import fs from 'fs';
import { reserveToolboxOutput } from './outputPath';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import { logMessage } from '../logger';
import { formatFfmpegTime } from './videoTrimmer';
import type {
  VideoToGifConfig,
  VideoToGifResult,
} from '../../../types/toolbox';

const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');

const activeGifProcesses = new Map<string, ChildProcess>();

export function cancelVideoToGif(jobId: string): boolean {
  const proc = activeGifProcesses.get(jobId);
  if (proc) {
    try {
      proc.kill('SIGKILL');
      activeGifProcesses.delete(jobId);
      logMessage(`Terminated GIF generation process: ${jobId}`, 'info');
      return true;
    } catch (err) {
      logMessage(`Error terminating GIF generation process: ${err}`, 'warning');
    }
  }
  return false;
}

/** Cancel and clean up all active GIF generation tasks (called on app exit) */
export function cancelAllGifProcesses(): void {
  for (const [jobId, proc] of activeGifProcesses.entries()) {
    try {
      proc.kill('SIGKILL');
      logMessage(`App shutdown: cleaned up GIF generation child process ${jobId}`, 'info');
    } catch {}
  }
  activeGifProcesses.clear();
}

export function executeVideoToGif(
  config: VideoToGifConfig,
  jobId: string,
  onProgress?: (percent: number) => void,
): Promise<VideoToGifResult> {
  return new Promise((resolve, reject) => {
    const {
      videoPath,
      startSec,
      endSec,
      fps = 12,
      width = 480,
      outputPath,
    } = config;

    if (!fs.existsSync(videoPath)) {
      return resolve({
        success: false,
        outputPath: '',
        size: 0,
        error: `Source video not found: ${videoPath}`,
      });
    }

    const dir = outputPath ? path.dirname(outputPath) : path.dirname(videoPath);
    const baseName = path.basename(videoPath, path.extname(videoPath));

    const targetOutput = reserveToolboxOutput(
      outputPath || path.join(dir, `${baseName}_clip.gif`),
    );

    const duration = Math.max(0.1, endSec - startSec);
    const startStr = formatFfmpegTime(startSec);
    const durStr = formatFfmpegTime(duration);

    // Use professional two-stage palette filter: fps -> scale -> split -> palettegen -> paletteuse
    const filter = `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`;

    const args = [
      '-hide_banner',
      '-y',
      '-ss',
      startStr,
      '-t',
      durStr,
      '-i',
      videoPath,
      '-vf',
      filter,
      '-loop',
      '0',
      targetOutput,
    ];

    logMessage(
      `Executing GIF generation [${jobId}]: ${ffmpegPath} ${args.join(' ')}`,
      'info',
    );

    const proc = spawn(ffmpegPath, args);
    activeGifProcesses.set(jobId, proc);

    let stderr = '';
    proc.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      const timeMatch = /time=(\d{2,}:\d{2}:\d{2}(?:\.\d+)?)/.exec(chunk);
      if (timeMatch && onProgress) {
        const parts = timeMatch[1].split(':');
        const s =
          parseInt(parts[0], 10) * 3600 +
          parseInt(parts[1], 10) * 60 +
          parseFloat(parts[2]);
        const percent = Math.min(
          99,
          Math.max(1, Math.round((s / duration) * 100)),
        );
        onProgress(percent);
      }
    });

    proc.on('close', (code) => {
      activeGifProcesses.delete(jobId);
      if (code === 0 && fs.existsSync(targetOutput)) {
        const stats = fs.statSync(targetOutput);
        if (onProgress) onProgress(100);
        resolve({
          success: true,
          outputPath: targetOutput,
          size: stats.size,
        });
      } else {
        if (fs.existsSync(targetOutput)) {
          try {
            fs.unlinkSync(targetOutput);
          } catch {}
        }
        resolve({
          success: false,
          outputPath: targetOutput,
          size: 0,
          error: `GIF generation failed: ${stderr.slice(-300)}`,
        });
      }
    });

    proc.on('error', (err) => {
      activeGifProcesses.delete(jobId);
      try {
        fs.unlinkSync(targetOutput);
      } catch {}
      reject(err);
    });
  });
}
