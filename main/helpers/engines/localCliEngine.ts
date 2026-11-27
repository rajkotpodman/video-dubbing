import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import type { EngineStatus } from '../../../types/engine';
import { logMessage, store } from '../storeManager';
import { getTaskContext, TaskCancelledError } from '../taskContext';
import { getWhisperLanguage } from './transcribeShared';
import type { TranscribeContext, TranscriptionEngineAdapter } from './types';
import { parseSubtitleCues } from '../subtitleFormats';
import {
  formatTime,
  resplitSubtitleCues,
  type TokenTriple,
} from '../subtitleSegmentation';
import { formatSrtContent } from '../fileUtils';
import { atomicReplaceTextFile } from '../atomicFile';

/** Set of in-flight CLI child processes: multiple tasks may run concurrently, so cancellation must target the specific process. */
const activeLocalCliChildren = new Set<ChildProcess>();

function killLocalCliChild(child: ChildProcess): void {
  if (child.pid == null) return;
  try {
    if (process.platform === 'win32') {
      // Kill the entire process tree (whisper CLI often forks child processes)
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Process may have already exited
  }
}

function cancelLocalCliTranscription(): void {
  activeLocalCliChildren.forEach((child) => killLocalCliChild(child));
  activeLocalCliChildren.clear();
}

/**
 * Generate subtitles using a local Whisper CLI tool. Kills the child process tree on cancellation.
 */
function transcribeLocalCli(ctx: TranscribeContext): Promise<string> {
  const { event, file, formData } = ctx;
  const { model, sourceLanguage } = formData as {
    model?: string;
    sourceLanguage?: string;
  };
  const whisperModel = model?.toLowerCase();
  const settings = store.get('settings');
  const whisperCommand = settings?.whisperCommand;
  const { tempAudioFile, srtFile, directory } = file;
  // The user-provided CLI contract only guarantees an SRT path. It does not
  // expose reliable VAD or word timestamps, so keep diagnostics explicit.
  ctx.onDiagnostics?.({ vadAvailable: false });

  let runShell = whisperCommand
    .replace(/\${audioFile}/g, tempAudioFile)
    .replace(/\${whisperModel}/g, whisperModel)
    .replace(/\${srtFile}/g, srtFile)
    .replace(/\${sourceLanguage}/g, getWhisperLanguage(sourceLanguage))
    .replace(/\${outputDir}/g, directory);

  runShell = runShell.replace(/("[^"]*")|(\S+)/g, (match, quoted, unquoted) => {
    if (quoted) return quoted;
    if (unquoted && (unquoted.includes('/') || unquoted.includes('\\'))) {
      return `"${unquoted}"`;
    }
    return unquoted || match;
  });

  logMessage(`run shell ${runShell}`, 'info');
  event.sender.send('taskFileChange', { ...file, extractSubtitle: 'loading' });

  return new Promise<string>((resolve, reject) => {
    const signal = ctx.signal ?? getTaskContext()?.signal;
    if (signal?.aborted) {
      reject(new TaskCancelledError());
      return;
    }

    const child = spawn(runShell, { shell: true, windowsHide: true });
    activeLocalCliChildren.add(child);
    let stderrBuf = '';
    let cancelled = false;

    const onAbort = () => {
      cancelled = true;
      // Terminate only this task's child process without affecting other concurrent tasks
      killLocalCliChild(child);
      activeLocalCliChildren.delete(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d) =>
      logMessage(`localCli stdout: ${d}`, 'info'),
    );
    child.stderr?.on('data', (d) => {
      stderrBuf += String(d);
    });

    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      activeLocalCliChildren.delete(child);
      if (cancelled || signal?.aborted) {
        reject(new TaskCancelledError());
        return;
      }
      logMessage(`generate subtitle error: ${error}`, 'error');
      reject(error);
    });

    child.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      activeLocalCliChildren.delete(child);

      if (cancelled || signal?.aborted) {
        reject(new TaskCancelledError());
        return;
      }
      if (code !== 0) {
        logMessage(
          `localCli exited code=${code} signal=${sig}: ${stderrBuf}`,
          'error',
        );
        reject(
          new Error(
            `whisper command failed (code=${code}): ${stderrBuf.slice(0, 500)}`,
          ),
        );
        return;
      }
      if (stderrBuf.trim()) {
        logMessage(`generate subtitle stderr: ${stderrBuf}`, 'warning');
      }
      try {
        const md5BaseName = path.basename(tempAudioFile, '.wav');
        const tempSrtFile = path.join(directory, `${md5BaseName}.srt`);
        if (fs.existsSync(tempSrtFile)) fs.renameSync(tempSrtFile, srtFile);
        resolve(srtFile);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export const localCliEngineAdapter: TranscriptionEngineAdapter = {
  id: 'localCli',
  displayName: 'Local Whisper CLI',
  requiresRuntime: false,

  async isAvailable(): Promise<EngineStatus> {
    const whisperCommand = store.get('settings')?.whisperCommand;
    if (!whisperCommand?.trim()) {
      return {
        state: 'not_installed',
        message: 'Whisper command is not configured',
      };
    }
    return { state: 'ready' };
  },

  async transcribe(ctx: TranscribeContext): Promise<string> {
    ctx.onActivity?.({ phase: 'requesting' });
    const output = await transcribeLocalCli(ctx);
    ctx.onActivity?.({ phase: 'organizing' });
    const signal = ctx.signal ?? getTaskContext()?.signal;
    if (signal?.aborted) throw new TaskCancelledError();
    const cues = parseSubtitleCues(
      await fs.promises.readFile(output, 'utf-8'),
      'srt',
    ).map(
      (cue): TokenTriple => [
        formatTime(cue.startMs / 1000),
        formatTime(cue.endMs / 1000),
        cue.text,
      ],
    );
    const split = resplitSubtitleCues(
      cues,
      ctx.formData as Record<string, unknown>,
    );
    ctx.onActivity?.({ phase: 'saving' });
    if (split !== cues)
      await atomicReplaceTextFile(output, formatSrtContent(split), {
        signal,
      });
    if (signal?.aborted) throw new TaskCancelledError();
    ctx.event.sender.send('taskFileChange', {
      ...ctx.file,
      extractSubtitle: 'done',
    });
    logMessage('generate subtitle done (local CLI)', 'info');
    return output;
  },

  cancelActive(): void {
    cancelLocalCliTranscription();
  },
};
