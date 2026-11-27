/**
 * Unified compose engine - job queue.
 *
 * FIFO single execution slot (re-encoding jobs are mutually exclusive; soft-mux/stream-copy jobs
 * finish in seconds, so queuing is imperceptible).
 * Job state machine: queued -> running -> done | error | cancelled; cancelling while queued dequeues immediately.
 * Progress events are emitted uniformly through callbacks injected via setComposeEventListeners (carrying jobId/source,
 * so the renderer filters progress per panel by source); queue changes broadcast a snapshot to display queue position.
 */

import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { logMessage } from '../storeManager';
import {
  acquireTaskPowerSaveBlocker,
  releaseTaskPowerSaveBlocker,
} from '../powerSaveManager';
import { MERGE_CANCELLED } from '../subtitleMerger';
import { assertComposeOutputWritable } from '../../../types/composeContainer';
import { runComposeJob } from './composeRunner';
import {
  startProcessingHistory,
  updateProcessingHistory,
} from '../processingHistory';
import type {
  ComposeConfig,
  ComposeJobSource,
  ComposeJobStatus,
  ComposeJobView,
  MergeProgress,
} from '../../../types/subtitleMerge';

const COMPOSE_POWER_SAVE_REASON = 'compose';
/** Number of terminal-state jobs kept in the snapshot (prevents memory leaks; the UI only cares about recent jobs) */
const FINISHED_JOBS_KEEP = 20;

export interface ComposeJobResult {
  success: boolean;
  outputPath?: string;
  cancelled?: boolean;
  error?: string;
}

interface InternalJob {
  id: string;
  requestId?: string;
  config: ComposeConfig;
  source: ComposeJobSource;
  status: ComposeJobStatus;
  createdAt: number;
  error?: string;
  resultPath?: string;
  /** Cancellation hook registered by the runner to kill the current ffmpeg process (valid while running) */
  cancelRunning?: () => void;
  /** Optional job-level progress callback (consumed directly by callers such as pipeline stages) */
  onProgress?: (progress: MergeProgress) => void;
  beforePublish?: () => Promise<void>;
  settle: (result: ComposeJobResult) => void;
  done: Promise<ComposeJobResult>;
}

let jobs: InternalJob[] = [];
let runningJob: InternalJob | null = null;
let pumping = false;

let progressListener: ((progress: MergeProgress) => void) | null = null;
let queueListener: ((snapshot: ComposeJobView[]) => void) | null = null;

/** Injects event emitters (called during IPC setup to forward events to the renderer) */
export function setComposeEventListeners(listeners: {
  onProgress: (progress: MergeProgress) => void;
  onQueueChange: (snapshot: ComposeJobView[]) => void;
}): void {
  progressListener = listeners.onProgress;
  queueListener = listeners.onQueueChange;
}

function toView(job: InternalJob): ComposeJobView {
  const { subtitle, audio } = job.config;
  return {
    id: job.id,
    requestId: job.requestId,
    status: job.status,
    source: job.source,
    outputPath: job.resultPath || job.config.outputPath,
    createdAt: job.createdAt,
    error: job.error,
    videoPath: job.config.videoPath,
    subtitlePath: subtitle.mode === 'none' ? undefined : subtitle.subtitlePath,
    subtitleMode: subtitle.mode,
    ...(subtitle.mode === 'hard'
      ? {
          style: subtitle.style,
          videoQuality: subtitle.videoQuality,
          encoderMode: subtitle.encoderMode,
        }
      : {}),
    audioTrack:
      audio.mode === 'keep'
        ? undefined
        : { mode: audio.mode, trackPath: audio.trackPath },
  };
}

export function getComposeQueueSnapshot(): ComposeJobView[] {
  return jobs.map(toView);
}

function pruneFinished(): void {
  const finished = jobs.filter(
    (job) => job.status !== 'queued' && job.status !== 'running',
  );
  if (finished.length <= FINISHED_JOBS_KEEP) return;
  const dropIds = new Set(
    finished
      .slice(0, finished.length - FINISHED_JOBS_KEEP)
      .map((job) => job.id),
  );
  jobs = jobs.filter((job) => !dropIds.has(job.id));
}

function broadcastQueue(): void {
  pruneFinished();
  queueListener?.(getComposeQueueSnapshot());
  // Sync "N jobs ahead" for queued jobs (renderer shows waiting state as processing)
  const queued = jobs.filter((job) => job.status === 'queued');
  queued.forEach((job, index) => {
    progressListener?.({
      percent: 0,
      timeMark: '',
      targetSize: 0,
      status: 'processing',
      jobId: job.id,
      source: job.source,
      queuedAhead: index + (runningJob ? 1 : 0),
    });
  });
}

/** Enqueues a compose job: returns jobId immediately and a completion promise that resolves at a terminal state */
export function enqueueCompose(
  config: ComposeConfig,
  source: ComposeJobSource,
  opts?: {
    requestId?: string;
    onProgress?: (progress: MergeProgress) => void;
    beforePublish?: () => Promise<void>;
  },
): { jobId: string; done: Promise<ComposeJobResult> } {
  // WebM/Ogg cannot hold H.264/AAC: reject synchronously at entry without queuing, recording history, or creating a staging directory (#521)
  assertComposeOutputWritable(config.outputPath);
  if (opts?.requestId !== undefined) {
    if (
      typeof opts.requestId !== 'string' ||
      !opts.requestId ||
      opts.requestId.length > 128
    )
      throw new Error('Invalid compose request ID');
    const existing = jobs.find(
      (job) => job.source === source && job.requestId === opts.requestId,
    );
    if (existing) {
      if (!isDeepStrictEqual(existing.config, config))
        throw new Error('Compose request ID reused with different settings');
      return { jobId: existing.id, done: existing.done };
    }
  }
  let settle!: (result: ComposeJobResult) => void;
  const done = new Promise<ComposeJobResult>((resolve) => {
    settle = resolve;
  });
  const job: InternalJob = {
    id: randomUUID(),
    requestId: opts?.requestId,
    config,
    source,
    status: 'queued',
    createdAt: Date.now(),
    onProgress: opts?.onProgress,
    beforePublish: opts?.beforePublish,
    settle,
    done,
  };
  if (source === 'subtitleMerge') {
    startProcessingHistory({
      id: job.id,
      type: 'compose',
      inputPaths: [
        config.videoPath,
        ...(config.subtitle.mode !== 'none'
          ? [config.subtitle.subtitlePath]
          : []),
        ...(config.audio.mode !== 'keep' ? [config.audio.trackPath] : []),
      ],
      config: { ...config },
      status: 'waiting',
    });
  }
  jobs.push(job);
  logMessage(
    `Compose job enqueued: ${job.id} (source=${source}, output=${config.outputPath})`,
    'info',
  );
  broadcastQueue();
  void pump();
  return { jobId: job.id, done };
}

/**
 * Cancels a job:
 * - With jobId: cancels that job (dequeues immediately if queued; kills ffmpeg if running).
 * - Without jobId: cancels the active job for the given source (default subtitleMerge) -- the compose panel
 *   only has one active job at a time, preserving the existing parameterless-cancel IPC contract.
 */
export function cancelComposeJob(
  jobId?: string,
  source: ComposeJobSource = 'subtitleMerge',
): boolean {
  const target = jobId
    ? jobs.find((job) => job.id === jobId)
    : [...jobs]
        .reverse()
        .find(
          (job) =>
            job.source === source &&
            (job.status === 'queued' || job.status === 'running'),
        );
  if (!target) return false;

  if (target.status === 'queued') {
    target.status = 'cancelled';
    if (target.source === 'subtitleMerge')
      updateProcessingHistory(target.id, 'interrupted');
    logMessage(`Compose job removed from queue: ${target.id}`, 'warning');
    target.settle({ success: true, cancelled: true });
    // Emit idle progress when cancelling a queued job too: the renderer relies on it to reset UI state while awaiting done
    progressListener?.({
      percent: 0,
      timeMark: '',
      targetSize: 0,
      status: 'idle',
      jobId: target.id,
      source: target.source,
    });
    broadcastQueue();
    return true;
  }
  if (target.status === 'running') {
    target.cancelRunning?.();
    return true;
  }
  return false;
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const next = jobs.find((job) => job.status === 'queued');
      if (!next) break;
      runningJob = next;
      next.status = 'running';
      if (next.source === 'subtitleMerge')
        updateProcessingHistory(next.id, 'running');
      broadcastQueue();
      acquireTaskPowerSaveBlocker(COMPOSE_POWER_SAVE_REASON);
      try {
        const outputPath = await runComposeJob(next.config, {
          beforePublish: next.beforePublish,
          jobId: next.id,
          onProgress: (progress) => {
            const withSource = { ...progress, source: next.source };
            progressListener?.(withSource);
            next.onProgress?.(withSource);
          },
          setCancel: (cancel) => {
            next.cancelRunning = cancel;
          },
        });
        next.status = 'done';
        next.resultPath = outputPath;
        if (next.source === 'subtitleMerge')
          updateProcessingHistory(next.id, 'done', [outputPath]);
        next.settle({ success: true, outputPath });
      } catch (err) {
        const error = err as Error;
        if (error.message === MERGE_CANCELLED) {
          next.status = 'cancelled';
          if (next.source === 'subtitleMerge')
            updateProcessingHistory(next.id, 'interrupted');
          next.settle({ success: true, cancelled: true });
        } else {
          next.status = 'error';
          next.error = error.message;
          if (next.source === 'subtitleMerge')
            updateProcessingHistory(next.id, 'error', [], error.message);
          next.settle({ success: false, error: error.message });
        }
      } finally {
        next.cancelRunning = undefined;
        runningJob = null;
        releaseTaskPowerSaveBlocker(COMPOSE_POWER_SAVE_REASON);
        broadcastQueue();
      }
    }
  } finally {
    pumping = false;
  }
}

/** Whether any compose job is running or queued (reused for close-window prompts, etc.) */
export function isComposeBusy(): boolean {
  return jobs.some(
    (job) => job.status === 'queued' || job.status === 'running',
  );
}
