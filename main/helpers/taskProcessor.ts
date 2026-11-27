import { ipcMain } from '../automation/handlers';
import fse from 'fs-extra';
import { backgroundEvent } from '../automation/events';
import { BrowserWindow, Notification } from 'electron';
import { processFile } from './fileProcessor';
import { getPath } from './whisper';
import { logMessage, store } from './storeManager';
import path from 'path';
import { randomUUID } from 'crypto';
import { isAppleSilicon } from './utils';
import { IFiles } from '../../types';
import type {
  TaskSubmission,
  TaskSubmissionResult,
} from '../../types/taskSubmission';
import { persistTaskSubmission } from './taskSubmission';
import {
  acceptTaskRun,
  taskRunService,
  setLegacyTaskBusyResolver,
} from './taskRuns/access';
import { isRunLocked } from '../../types/taskRun';
import { executeFileRun } from './taskRuns/execution';
import { resolveProviderFallbacks } from './providerMigration';
import { applyTaskEventToProjects } from './taskManager';
import { createExtendedProvider } from './extendedProvider';
import { getWorkItemById } from './workItemStore';
import { getTaskContext, runWithTaskContext } from './taskContext';
import { killFfmpegForFiles } from './audioProcessor';
import {
  listEngineAdapters,
  getEngineAdapterForTask,
} from './engines/registry';
import { getPythonRuntimeManager } from './pythonRuntime';
import {
  acquireTaskPowerSaveBlocker,
  releaseTaskPowerSaveBlocker,
} from './powerSaveManager';

const TASK_EVENT_CHANNELS = new Set([
  'taskActivityChange',
  'taskStatusChange',
  'taskProgressChange',
  'taskErrorChange',
  'taskFileChange',
]);

/**
 * Wrap IPC event: mirror task events into the task project store in addition to sending to the renderer.
 * That way, if the user leaves the task page midway (no renderer listener), the project state will not stay stuck in loading.
 */
function wrapTaskEvent(event: any) {
  const sender = event.sender;
  return {
    ...event,
    sender: {
      id: sender.id,
      isAutomation: sender.isAutomation,
      send: (channel: string, ...args: any[]) => {
        if (TASK_EVENT_CHANNELS.has(channel)) {
          applyTaskEventToProjects(channel, ...args);
          args[0] = {
            ...args[0],
            taskProjectId:
              getTaskContext()?.projectId ?? args[0]?.taskProjectId,
          };
        }
        try {
          sender.send(channel, ...args);
        } catch (error) {
          // Sending may fail if the window is destroyed, etc., but the mirror is already persisted
          console.error('send task event failed', error);
        }
      },
    },
  };
}

interface QueueItem {
  runId?: string;
  file: IFiles;
  formData: any;
  projectId: string;
}

interface ProjectRuntime {
  /** Number of currently running files */
  active: number;
  /** UUIDs of currently running files (used to locate ffmpeg processes on cancel) */
  activeFiles: Set<string>;
  paused: boolean;
  cancelled: boolean;
  /** Cancellation signal: checked at translation batch boundaries and stage boundaries */
  controller: AbortController;
  /** Total files enqueued in this round (Dock/taskbar progress denominator) */
  total: number;
  /** Number of finished (succeeded/failed/cancelled) files (progress numerator) */
  completed: number;
}

const DEFAULT_PROJECT_ID = 'default';
const TRANSCRIPTION_POWER_SAVE_REASON = 'transcription';

let processingQueue: QueueItem[] = [];
const projectRuntimes = new Map<string, ProjectRuntime>();
let isProcessing = false;
let maxConcurrentTasks = 3;
let activeTasksCount = 0;

/** Most recent handleTask event: reused when resume triggers dispatch */
let dispatchEvent: any = null;
/** Target window for Dock/taskbar progress bar */
let progressWindow: BrowserWindow | null = null;

function hasRunnableQueuedTasks(): boolean {
  return processingQueue.some((item) => {
    const runtime = projectRuntimes.get(item.projectId);
    return !runtime?.paused && !runtime?.cancelled;
  });
}

function syncTranscriptionPowerSaveBlocker() {
  try {
    if (activeTasksCount > 0 || hasRunnableQueuedTasks()) {
      acquireTaskPowerSaveBlocker(TRANSCRIPTION_POWER_SAVE_REASON);
    } else {
      releaseTaskPowerSaveBlocker(TRANSCRIPTION_POWER_SAVE_REASON);
    }
  } catch (error) {
    logMessage(`Task power save blocker failed: ${error}`, 'warning');
  }
}

/**
 * Total running + queued transcription tasks. Used by the close-window prompt to show "Still processing N task(s)".
 */
export function getTranscriptionBusyCount(): number {
  return activeTasksCount + processingQueue.length;
}

/**
 * Whether any transcription task is running or queued. Used by upgrade/download IPCs to reject operations while running (avoiding Windows file locks).
 */
export function isTranscriptionBusy(): boolean {
  return getTranscriptionBusyCount() > 0;
}

export function isTaskProjectBusy(projectId: string): boolean {
  return (
    isRunLocked(taskRunService()?.get(projectId)) ||
    (projectRuntimes.get(projectId)?.active || 0) > 0 ||
    processingQueue.some((item) => item.projectId === projectId)
  );
}

/** Capture the accepted run's signal; it survives removal of a drained runtime. */
export function getTaskProjectSignal(
  projectId: string,
): AbortSignal | undefined {
  return projectRuntimes.get(projectId)?.controller.signal;
}

function ensureRuntime(projectId: string): ProjectRuntime {
  let runtime = projectRuntimes.get(projectId);
  if (!runtime) {
    runtime = {
      active: 0,
      activeFiles: new Set(),
      paused: false,
      cancelled: false,
      controller: new AbortController(),
      total: 0,
      completed: 0,
    };
    projectRuntimes.set(projectId, runtime);
  }
  return runtime;
}

/** Aggregate all projects at file granularity and update the macOS Dock / Windows taskbar progress bar */
function updateTaskbarProgress() {
  if (!progressWindow || progressWindow.isDestroyed()) return;
  try {
    let total = 0;
    let completed = 0;
    projectRuntimes.forEach((runtime) => {
      total += runtime.total;
      completed += runtime.completed;
    });
    if (total === 0) {
      progressWindow.setProgressBar(-1);
    } else {
      progressWindow.setProgressBar(Math.min(completed / total, 1));
    }
  } catch (error) {
    logMessage(`updateTaskbarProgress error: ${error}`, 'warning');
  }
}

function queuedCount(projectId: string): number {
  return processingQueue.filter((item) => item.projectId === projectId).length;
}

function sendTaskComplete(event: any, projectId: string, status: string) {
  try {
    event?.sender?.send('taskComplete', { projectId, status });
  } catch (error) {
    console.error('send taskComplete failed', error);
  }
}

/** Finalize when no queued or running files remain in a project: emit completion event and clean up runtime */
function finalizeProjectIfDrained(event: any, projectId: string) {
  const runtime = projectRuntimes.get(projectId);
  if (!runtime) return;
  if (runtime.active > 0 || queuedCount(projectId) > 0) return;
  const run = taskRunService()?.get(projectId);
  if (
    run &&
    ['paused', 'pausing', 'queued', 'running', 'preparing'].includes(run.status)
  )
    return;
  const status = run
    ? run.status === 'succeeded'
      ? 'completed'
      : run.status
    : runtime.cancelled
      ? 'cancelled'
      : 'completed';
  projectRuntimes.delete(projectId);
  updateTaskbarProgress();
  sendTaskComplete(event, projectId, status);
  if (status === 'completed') notifyProjectDone(event, projectId);
}

/** Shared task dispatch entry: renderer handleTask and main-process internal dispatch (gate release) share this path. */
function startTaskRun(event: any, input: TaskSubmission): TaskSubmissionResult {
  const pid = input.projectId;
  const managed = acceptTaskRun(input);
  const busyFiles = new Set([
    ...Array.from(projectRuntimes.get(pid)?.activeFiles || []),
    ...processingQueue
      .filter((item) => item.projectId === pid)
      .map((item) => item.file.uuid),
  ]);
  const {
    result,
    submission: { files, formData },
  } = managed
    ? {
        result: managed.result,
        submission: {
          files: managed.run.files.map((f) => f.projection),
          formData: managed.run.config,
        },
      }
    : persistTaskSubmission(input, busyFiles);
  if (result.duplicate) return result;
  // The durable intent and in-memory queue are published without an await gap.
  dispatchEvent = event;
  const runtime = ensureRuntime(pid);
  // Restart: clear leftover pause/cancel flags from the previous round
  runtime.paused = false;
  runtime.cancelled = false;
  if (runtime.controller.signal.aborted) {
    runtime.controller = new AbortController();
  }
  processingQueue.push(
    ...files.map((file) => ({
      file,
      formData,
      projectId: pid,
      runId: managed?.run.runId,
    })),
  );
  runtime.total += files.length;
  updateTaskbarProgress();
  syncTranscriptionPowerSaveBlocker();
  // Refresh concurrency limit per batch: when appending new batches while the pipeline is running, the user's latest setting takes effect
  const concurrency = Number(formData.maxConcurrentTasks);
  maxConcurrentTasks =
    Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 3;
  if (!isProcessing) {
    isProcessing = true;
    if (managed) void processNextTasks(event);
    else void initializeTaskRun(event, formData, files);
  }
  return result;
}

async function initializeTaskRun(event: any, formData: any, files: IFiles[]) {
  // Prewarm sidecar: move cold-start cost off the first file's critical path (faster-whisper and other runtime-based engines).
  // Call prewarm (preload model per engine) after ensureStarted succeeds, in parallel with the first file's audio extraction,
  // preventing FunASR etc. from getting stuck at 0% on the first transcribe due to initial native library/ONNX loading.
  try {
    if (
      files.every(
        (file) =>
          file.providedSubtitlePath ||
          /\.(srt|vtt|ass|ssa|txt)$/i.test(file.filePath),
      )
    ) {
      processNextTasks(event);
      return;
    }
    // Prewarm according to the engine carried by this batch (falls back to global/default if omitted).
    const batchAdapter = getEngineAdapterForTask(formData);
    if (batchAdapter.requiresRuntime && batchAdapter.pyEngineId) {
      // Python runtime engine (faster-whisper): start sidecar first, then prewarm.
      void getPythonRuntimeManager()
        .ensureStarted(batchAdapter.pyEngineId)
        .then(() => batchAdapter.prewarm?.(formData))
        .catch((e) =>
          logMessage(`engine warmup failed (non-fatal): ${e}`, 'warning'),
        );
    } else if (batchAdapter.prewarm) {
      // Non-Python engine (funasr/sherpa): preload model directly in worker thread.
      batchAdapter.prewarm(formData);
    }
  } catch (e) {
    logMessage(`engine warmup skipped: ${e}`, 'warning');
  }
  processNextTasks(event);
}

/**
 * Main-process internal dispatch entry (for resuming after gate release): synthesizes an event sender from the main window's webContents
 * and goes through the exact same queue/concurrency/snapshot path as renderer handleTask. Returns false if the window is unavailable.
 */
function queueManagedRun(
  projectId: string,
  fileIds?: string[],
  event = backgroundEvent,
) {
  const run = taskRunService()?.get(projectId);
  if (!run || !['queued', 'running', 'waiting_review'].includes(run.status))
    return;
  const runtime = ensureRuntime(projectId);
  runtime.paused = false;
  runtime.cancelled = false;
  if (runtime.controller.signal.aborted)
    runtime.controller = new AbortController();
  for (const file of run.files) {
    if (fileIds && !fileIds.includes(file.fileId)) continue;
    if (
      runtime.activeFiles.has(file.fileId) ||
      processingQueue.some(
        (item) =>
          item.projectId === projectId && item.file.uuid === file.fileId,
      )
    )
      continue;
    if (
      !Object.values(file.stages).some(
        (stage) =>
          stage.status === 'pending' &&
          stage.dependencies.every(
            (id) => file.stages[id]?.status === 'succeeded',
          ),
      )
    )
      continue;
    processingQueue.push({
      projectId,
      runId: run.runId,
      file: file.projection,
      formData: run.config,
    });
  }
  runtime.total = run.files.length;
  dispatchEvent = event;
  isProcessing = true;
  void processNextTasks(event);
}
function cancelManagedRuntime(projectId: string, event: any) {
  processingQueue = processingQueue.filter(
    (item) => item.projectId !== projectId,
  );
  const runtime = projectRuntimes.get(projectId);
  if (runtime) {
    runtime.cancelled = true;
    runtime.paused = false;
    runtime.controller.abort();
    killFfmpegForFiles([...runtime.activeFiles]);
  }
  finalizeProjectIfDrained(event, projectId);
}
export function enqueueProjectFiles(
  projectId: string,
  files: IFiles[],
  formData: any,
): boolean {
  const event = backgroundEvent;
  try {
    const run = taskRunService()?.get(projectId);
    if (run && isRunLocked(run)) {
      queueManagedRun(
        projectId,
        files.map((file) => file.uuid),
        event,
      );
      return true;
    }
    return startTaskRun(event, {
      files,
      formData,
      projectId,
      resumeLegacy: true,
      requestId: randomUUID(),
    }).success;
  } catch (error) {
    logMessage(`enqueueProjectFiles failed: ${error}`, 'error');
    return false;
  }
}

/** Durable, idempotent handoff from another main-process workflow. */
export function enqueueTaskSubmission(
  input: TaskSubmission,
): TaskSubmissionResult {
  return startTaskRun(backgroundEvent, input);
}

export function setupTaskProcessor(mainWindow: BrowserWindow) {
  setLegacyTaskBusyResolver(
    (projectId) =>
      (projectRuntimes.get(projectId)?.active || 0) > 0 ||
      processingQueue.some((item) => item.projectId === projectId),
  );
  progressWindow = mainWindow;
  ipcMain.handle('taskRuns:command', (event, input) => {
    const service = taskRunService();
    if (!service) throw new Error('TASK_RUNTIME_NOT_INITIALIZED');
    const run = service.command(input);
    if (input.command === 'pause') ensureRuntime(input.projectId).paused = true;
    if (input.command === 'resume' || input.command === 'retry')
      queueManagedRun(input.projectId, undefined, event);
    if (input.command === 'cancel')
      cancelManagedRuntime(input.projectId, event);
    return run;
  });
  ipcMain.handle(
    'submitTask',
    (event, payload: TaskSubmission): TaskSubmissionResult => {
      try {
        return startTaskRun(event, payload);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  ipcMain.on(
    'handleTask',
    async (
      event,
      payload: { files: IFiles[]; formData: any; projectId?: string },
    ) => {
      try {
        startTaskRun(event, {
          ...payload,
          projectId: payload.projectId || DEFAULT_PROJECT_ID,
          requestId: randomUUID(),
        });
      } catch (error) {
        event.sender.send(
          'message',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );

  ipcMain.on('pauseTask', (event, projectId?: string) => {
    if (projectId) {
      const run = taskRunService()?.get(projectId);
      if (run)
        taskRunService()!.command({
          projectId,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'pause',
        });
      ensureRuntime(projectId).paused = true;
      syncTranscriptionPowerSaveBlocker();
      return;
    }
    projectRuntimes.forEach((runtime, id) => {
      const run = taskRunService()?.get(id);
      if (run && isRunLocked(run))
        taskRunService()!.command({
          projectId: id,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'pause',
        });
      runtime.paused = true;
    });
    syncTranscriptionPowerSaveBlocker();
  });

  ipcMain.on('resumeTask', (event, projectId?: string) => {
    if (projectId) {
      const run = taskRunService()?.get(projectId);
      if (run) {
        taskRunService()!.command({
          projectId,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: ['failed', 'interrupted'].includes(run.status)
            ? 'retry'
            : 'resume',
        });
        queueManagedRun(projectId, undefined, event);
        return;
      }
      ensureRuntime(projectId).paused = false;
    } else {
      projectRuntimes.forEach((runtime, id) => {
        const run = taskRunService()?.get(id);
        if (run?.status === 'paused') {
          taskRunService()!.command({
            projectId: id,
            expectedRunId: run.runId,
            requestId: randomUUID(),
            command: 'resume',
          });
          queueManagedRun(id, undefined, event);
        }
        runtime.paused = false;
      });
    }
    syncTranscriptionPowerSaveBlocker();
    if (processingQueue.length > 0) {
      isProcessing = true;
      processNextTasks(dispatchEvent || event);
    }
  });

  ipcMain.on('cancelTask', (event, projectId?: string) => {
    const ids = projectId
      ? [projectId]
      : Array.from(
          new Set([
            ...Array.from(projectRuntimes.keys()),
            ...processingQueue.map((item) => item.projectId),
          ]),
        );
    for (const id of ids) {
      const run = taskRunService()?.get(id);
      if (run && isRunLocked(run))
        taskRunService()!.command({
          projectId: id,
          expectedRunId: run.runId,
          requestId: randomUUID(),
          command: 'cancel',
        });
      const beforeCount = processingQueue.length;
      processingQueue = processingQueue.filter((item) => item.projectId !== id);
      const removedCount = beforeCount - processingQueue.length;
      const runtime = projectRuntimes.get(id);
      if (runtime) {
        runtime.total = Math.max(runtime.total - removedCount, 0);
      }
      if (runtime && runtime.active > 0) {
        runtime.cancelled = true;
        runtime.paused = false;
        // Cancel precisely via each task's AbortSignal: all engine adapters listen to signal
        // (builtin/localCli/cloud abort natively; faster-whisper/sherpa notify their respective
        // runtimes to cancel by transcription id) instead of broadcasting cancelActive to all adapters—
        // under task-level concurrency, broadcasting would collateral-abort other projects' transcriptions.
        runtime.controller.abort();
        // Kill ffmpeg extraction; whisper transcription is aborted synchronously via AbortSignal
        killFfmpegForFiles(Array.from(runtime.activeFiles));
        logMessage(
          `cancel project ${id}: aborting ${runtime.active} running file(s)`,
          'warning',
        );
      } else {
        if (removedCount > 0) runtime?.controller.abort();
        projectRuntimes.delete(id);
        sendTaskComplete(event, id, 'cancelled');
      }
    }
    // For global cancellation (no projectId specified), still broadcast cancelActive as a fallback:
    // all projects are stopping anyway, so there is no risk of collateral impact.
    if (!projectId) {
      for (const adapter of listEngineAdapters()) {
        try {
          adapter.cancelActive();
        } catch (err) {
          logMessage(`cancelActive(${adapter.id}) failed: ${err}`, 'warning');
        }
      }
    }
    updateTaskbarProgress();
    syncTranscriptionPowerSaveBlocker();
  });

  // Get task status for the specified project (falls back to global semantics when projectId is omitted)
  ipcMain.handle('getTaskStatus', (event, projectId?: string) => {
    if (!projectId) {
      return activeTasksCount > 0 || processingQueue.length > 0
        ? 'running'
        : 'idle';
    }
    const runtime = projectRuntimes.get(projectId);
    const run = taskRunService()?.get(projectId);
    if (run)
      return ['succeeded', 'failed', 'interrupted', 'cancelled'].includes(
        run.status,
      )
        ? 'idle'
        : run.status;
    const queued = queuedCount(projectId);
    if (!runtime) return queued > 0 ? 'running' : 'idle';
    if (runtime.cancelled) return runtime.active > 0 ? 'cancelling' : 'idle';
    if (runtime.paused) return 'paused';
    if (runtime.active > 0 || queued > 0) return 'running';
    return 'idle';
  });

  ipcMain.handle('checkMlmodel', async (event, modelName) => {
    // If not Apple Silicon, this file is not needed; return true directly
    if (!isAppleSilicon()) {
      return true;
    }
    // Check whether `ggml-${modelName}-encoder.mlmodelc` file or directory exists under the models path
    const modelsPath = getPath('modelsPath');
    const modelPath = path.join(
      modelsPath,
      `ggml-${modelName}-encoder.mlmodelc`,
    );
    const exists = await fse.pathExists(modelPath);
    return exists;
  });
}

/** Send a system notification when a project drains while the app is in the background (indicates "Waiting for review" if files are parked) */
function notifyProjectDone(event, projectId?: string) {
  if (event.sender?.isAutomation) return;
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win?.isFocused()) return;
    if (!Notification.isSupported()) return;

    // Drained, but some files are parked at a human checkpoint: do not misreport "All tasks completed"
    let reviewCount = 0;
    if (projectId) {
      const item = getWorkItemById(projectId);
      for (const file of item?.pipelineFiles ?? []) {
        const f = file as { subtitleGate?: string; dubbingGate?: string };
        if (f?.subtitleGate === 'review' || f?.dubbingGate === 'review') {
          reviewCount += 1;
        }
      }
    }

    const notification = new Notification(
      reviewCount > 0
        ? {
            title: 'Waiting for review',
            body: `${reviewCount} file(s) are waiting for review; they continue automatically once released`,
          }
        : {
            title: 'All tasks completed',
            body: 'Your subtitle tasks are done — click to view results',
          },
    );
    notification.on('click', () => {
      win?.show();
      win?.focus();
    });
    notification.show();
  } catch (error) {
    logMessage(`notifyProjectDone error: ${error}`, 'warning');
  }
}

/** Take up to limit dispatchable items (skipping paused/cancelled projects), leaving the rest in the queue */
function takeEligibleItems(limit: number): QueueItem[] {
  const taken: QueueItem[] = [];
  const rest: QueueItem[] = [];
  for (const item of processingQueue) {
    const runtime = projectRuntimes.get(item.projectId);
    if (taken.length < limit && !runtime?.paused && !runtime?.cancelled) {
      taken.push(item);
    } else {
      rest.push(item);
    }
  }
  processingQueue = rest;
  return taken;
}

async function processNextTasks(event) {
  syncTranscriptionPowerSaveBlocker();
  // Both queue and active tasks are empty: global wrap-up
  if (processingQueue.length === 0 && activeTasksCount === 0) {
    isProcessing = false;
    return;
  }

  // Task-level concurrency uniformly follows the user-configured maxConcurrentTasks.
  // Constrained engines (faster-whisper / sherpa ASR sharing a single sidecar/worker)
  // no longer clamp the entire queue here: their "transcribe stage" is queued per executor group by transcribeGate,
  // while audio extraction / translation / cloud transcription for other files in the same batch continue in parallel (stage pipeline).
  const availableSlots = maxConcurrentTasks - activeTasksCount;

  if (availableSlots > 0) {
    const tasksToProcess = takeEligibleItems(availableSlots);
    if (tasksToProcess.length > 0) {
      const translationProviders = store.get('translationProviders');

      tasksToProcess.forEach(async (task) => {
        const runtime = ensureRuntime(task.projectId);
        const fileUuid = task.file?.uuid;
        activeTasksCount++;
        runtime.active++;
        if (fileUuid) runtime.activeFiles.add(fileUuid);
        try {
          if (task.runId) {
            const { createDesktopStageExecutor } = await import(
              './taskRuns/adapters'
            );
            const result = await executeFileRun({
              service: taskRunService()!,
              projectId: task.projectId,
              runId: task.runId,
              fileId: fileUuid,
              signal: runtime.controller.signal,
              execute: createDesktopStageExecutor(event.sender),
            });
            if (result === 'paused') {
              runtime.paused = true;
              processingQueue.push(task);
              runtime.completed--;
            }
            return;
          }
          const baseProvider = translationProviders.find(
            (p) => p.id === task.formData.translateProvider,
          );

          // Do not load extra params if the provider cannot be found (leftover '-1' or deleted);
          // whether to error is decided by the translation stage, while transcription etc. proceed normally
          const fallbackBaseProviders = resolveProviderFallbacks(
            translationProviders,
            baseProvider,
          );
          const providerCandidates = baseProvider
            ? await Promise.all(
                [baseProvider, ...fallbackBaseProviders].map((candidate) =>
                  createExtendedProvider(candidate),
                ),
              )
            : [];
          const extendedProvider = providerCandidates[0];

          await runWithTaskContext(
            {
              projectId: task.projectId,
              fileUuid,
              signal: runtime.controller.signal,
            },
            () =>
              processFile(
                wrapTaskEvent(event),
                task.file as IFiles,
                task.formData,
                extendedProvider,
                providerCandidates.slice(1),
              ),
          );
        } catch (error) {
          event.sender.send('message', error);
        } finally {
          activeTasksCount--;
          runtime.active--;
          runtime.completed++;
          if (fileUuid) runtime.activeFiles.delete(fileUuid);
          finalizeProjectIfDrained(event, task.projectId);
          syncTranscriptionPowerSaveBlocker();
          updateTaskbarProgress();
          // After finishing a task, check whether new tasks can be started
          processNextTasks(event);
        }
      });
    }
  }

  // Keep polling while tasks are running (100ms) or paused items remain in the queue (500ms),
  // so newly added items after handleTask/resumeTask are always dispatched
  if (activeTasksCount > 0) {
    setTimeout(() => processNextTasks(event), 100);
  } else if (processingQueue.length > 0) {
    setTimeout(() => processNextTasks(event), 500);
  }
}
