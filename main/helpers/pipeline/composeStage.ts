/**
 * Pipeline compose stage runner: derives the compose matrix from upstream artifacts
 * (dubbed track -> replace audio; burn-in prefers shifted subtitles), enqueues jobs
 * into the global compose queue (source=pipeline, single encoder slot naturally serializes
 * batches), forwards progress via job callback to composeVideo stage progress, and writes
 * the output path to file.finalVideoPath.
 */

import fs from 'fs';
import { logMessage, store } from '../storeManager';
import {
  TaskCancelledError,
  getTaskSignal,
  getTaskContext,
  throwIfTaskCancelled,
} from '../taskContext';
import { enqueueCompose, cancelComposeJob } from '../compose/composeQueue';
import {
  deriveComposeConfig,
  resolveComposeRunOptions,
} from './deriveComposeConfig';
import type { IFiles, IFormData } from '../../../types';

const STAGE_KEY = 'composeVideo';

function emitError(event: any, file: IFiles, message: string) {
  event.sender.send('taskStatusChange', file, STAGE_KEY, 'error');
  event.sender.send('taskErrorChange', file, STAGE_KEY, message);
}

const DERIVE_ERROR_MESSAGES: Record<string, string> = {
  'no-subtitle':
    'No composable subtitle file found (txt format does not support burn-in)',
  'none-without-dub':
    'Compose config excludes subtitles, but this file has no dubbed audio track; nothing to do',
  'video-input-required':
    'Final video composition requires an input with a video stream; for audio-only files, disable final video or use a video file',
};

/**
 * Run the compose stage. Populates file.finalVideoPath on success; sets stage error and throws on failure.
 */
export async function runComposeStage(
  event: any,
  file: IFiles,
  formData: IFormData,
): Promise<void> {
  const compose = formData.compose!;
  event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: 'loading' });
  event.sender.send('taskProgressChange', file, STAGE_KEY, 0);

  const signal = getTaskSignal();
  let jobId: string | null = null;
  const onAbort = () => {
    if (jobId) cancelComposeJob(jobId);
  };

  try {
    throwIfTaskCancelled();
    // Style/quality/encoder mode: task snapshot (wizard choice) takes precedence, falling back to merge preferences and default style
    const prefs = store.get('mergePreferences') as
      | {
          videoQuality?: 'original' | 'high' | 'standard';
          encoderMode?: 'cpu' | 'hardware';
        }
      | undefined;
    const runOptions = resolveComposeRunOptions(
      compose,
      prefs,
      process.platform,
    );

    const derived = deriveComposeConfig({
      file,
      compose,
      style: runOptions.style,
      videoQuality: runOptions.videoQuality,
      encoderMode: runOptions.encoderMode,
      exists: (p) => fs.existsSync(p),
    });
    if (!derived.ok) {
      const reason = (derived as { reason: string }).reason;
      throw new Error(DERIVE_ERROR_MESSAGES[reason] || reason);
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    const job = enqueueCompose(derived.config, 'pipeline', {
      beforePublish: getTaskContext()?.verifyInput,
      onProgress: (progress) => {
        if (progress.status === 'processing') {
          event.sender.send(
            'taskProgressChange',
            file,
            STAGE_KEY,
            Math.round(progress.percent),
          );
        }
      },
    });
    jobId = job.jobId;
    logMessage(
      `compose stage enqueued: ${file.fileName} → ${derived.config.outputPath}`,
      'info',
    );

    const result = await job.done;
    if (result.cancelled || signal?.aborted) {
      throw new TaskCancelledError();
    }
    if (!result.success || !result.outputPath) {
      throw new Error(result.error || 'Composition failed');
    }

    file.finalVideoPath = result.outputPath;
    event.sender.send('taskProgressChange', file, STAGE_KEY, 100);
    event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: 'done' });
    logMessage(`compose stage done: ${result.outputPath}`, 'info');
  } catch (error) {
    if (error instanceof TaskCancelledError || signal?.aborted) {
      event.sender.send('taskFileChange', { ...file, [STAGE_KEY]: '' });
      throw new TaskCancelledError();
    }
    const message = error instanceof Error ? error.message : String(error);
    logMessage(`compose stage error (${file.fileName}): ${message}`, 'error');
    emitError(event, file, message);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
