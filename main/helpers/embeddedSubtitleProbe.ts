import { spawn, type ChildProcess } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import { logMessage } from './logger';
import {
  parseSubtitleStreams,
  type EmbeddedSubtitleStream,
} from './embeddedSubtitleParser';

// In packaged builds, ffmpeg resides in app.asar.unpacked (consistent with audioProcessor)
const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');

/**
 * Probe embedded subtitle streams in a video: spawns bundled ffmpeg `-i` and parses stderr; never rejects.
 * ffmpeg exiting non-zero due to having no output file is normal; stderr is still parsed. Includes timeout guard.
 *
 * When `signal` aborts, immediately kills the child process and resolves to an empty array (no warning logged):
 * pre-task batch probing aborts remaining probes once one hits, and uses it to bound the overall time budget.
 * An already-aborted signal will not spawn. Console windows are hidden so batch spawning on Windows does not flash.
 */
export function probeEmbeddedSubtitles(
  videoPath: string,
  timeoutMs = 15000,
  signal?: AbortSignal,
): Promise<EmbeddedSubtitleStream[]> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve([]);
      return;
    }
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    const kill = () => {
      try {
        child?.kill('SIGKILL');
      } catch {}
    };
    const onAbort = () => {
      kill();
      done([]);
    };
    const done = (result: EmbeddedSubtitleStream[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    try {
      child = spawn(ffmpegPath, ['-hide_banner', '-i', videoPath], {
        // Read stderr only; stdin / stdout are unused so skip piping them
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      logMessage(`probe embedded subtitle spawn failed: ${err}`, 'warning');
      resolve([]);
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      kill();
      logMessage(`probe embedded subtitle timeout: ${videoPath}`, 'warning');
      done([]);
    }, timeoutMs);
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      logMessage(`probe embedded subtitle error: ${err}`, 'warning');
      done([]);
    });
    child.on('close', () => {
      try {
        done(parseSubtitleStreams(stderr));
      } catch (err) {
        logMessage(`parse subtitle streams failed: ${err}`, 'warning');
        done([]);
      }
    });
  });
}
