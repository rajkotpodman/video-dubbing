import { useEffect, useRef, useState } from 'react';
import { CircleStop, Loader2, Pause, Play } from 'lucide-react';
import { Button } from './ui/button';
import { toast } from 'sonner';
import { cn, isSubtitleFile } from 'lib/utils';
import { useTranslation } from 'next-i18next';
import type { TaskTypeDef } from 'lib/taskTypes';
import { getFileStages, isFileDone } from './tasks/stageUtils';
import { useHotkeys } from 'hooks/useHotkeys';
import { useTaskSubmission } from 'hooks/useTaskSubmission';
import { buildTaskSnapshotFromConfig } from 'hooks/useUnifiedTaskConfig';
import { getRefineValidationErrorMessage } from 'lib/subtitleRefineValidation';
import { validateSummaryProvider } from '../../types/summaryProvider';
import type { TaskRun } from '../../types/taskRun';

interface TaskControlsProps {
  files: any[];
  formData: any;
  typeDef: TaskTypeDef;
  projectId: string | null;
  className?: string;
  /** Optional: when blocked by invalid refinement config, open the refinement config modal and scroll/focus to it */
  onOpenRefine?: () => void;
  /** Optional: when blocked by an unavailable summary service, open the "Generate Summary" modal and scroll/focus to it */
  onOpenSummary?: () => void;
  /** Optional: propagate status changes upward (used by the Tasks page to coordinate the retry button / completion banner) */
  onStatusChange?: (status: string) => void;
  /** Return the current config when the task is successfully dispatched; tasks requiring a fixed snapshot can immediately switch to read-only display. */
  onTaskDispatched?: (snapshot: any) => void;
  autoStart?: boolean;
  ready?: boolean;
  allowRetry?: boolean;
  beforeStart?: () => Promise<boolean>;
  /**
   * Whether to allow prompting "use embedded subtitles or speech recognition" before starting.
   * Tasks with fixed configuration (read-only snapshot pages) reuse the saved snapshot on every start,
   * and the main process will not accept a new choice, so there is nothing to ask.
   */
  promptEmbeddedSubtitles?: boolean;
}

type TaskCompletePayload = { projectId?: string; status?: string } | string;

const TaskControls = ({
  files,
  formData,
  typeDef,
  projectId,
  className,
  onOpenRefine,
  onOpenSummary,
  onStatusChange,
  onTaskDispatched,
  autoStart,
  ready = true,
  allowRetry = true,
  beforeStart,
  promptEmbeddedSubtitles = true,
}: TaskControlsProps) => {
  const [taskStatus, setTaskStatusState] = useState('idle');
  const submission = useTaskSubmission();
  const { starting } = submission;
  // Whether initial status sync has completed: autostart must wait for it, otherwise a late 'idle' will overwrite optimistic 'running'
  const [statusSynced, setStatusSynced] = useState(false);
  const currentRunRef = useRef<TaskRun | null>(null);
  const { t } = useTranslation(['home', 'common', 'tasks']);

  const setTaskStatus = (status: string) => {
    setTaskStatusState(status);
    onStatusChange?.(status);
  };

  useEffect(() => {
    setStatusSynced(false);
    if (!projectId) return;
    let disposed = false;
    // Fetch the current project's task status
    const getCurrentTaskStatus = async () => {
      const status = await window?.ipc?.invoke('getTaskStatus', projectId);
      if (!disposed && status) setTaskStatus(status);
      if (!disposed) setStatusSynced(true);
    };
    getCurrentTaskStatus();

    // Listen for task completion events for this project
    const cleanup = window?.ipc?.on(
      'taskComplete',
      (payload: TaskCompletePayload) => {
        const status = typeof payload === 'string' ? payload : payload?.status;
        const pid =
          typeof payload === 'string' ? undefined : payload?.projectId;
        if (pid && pid !== projectId) return;
        if (status) setTaskStatus(status);
      },
    );
    void window.ipc
      .invoke('taskRuns:get', { projectId })
      .then((run) => {
        if (!disposed) {
          currentRunRef.current = run;
          if (run) setTaskStatus(run.status);
        }
      })
      .catch(() => {});
    const cleanupRun = window.ipc.on('taskRunChange', (run: TaskRun) => {
      if (run.projectId !== projectId) return;
      const previous = currentRunRef.current;
      if (
        previous &&
        (previous.createdAt > run.createdAt ||
          (previous.runId === run.runId && previous.revision >= run.revision))
      )
        return;
      currentRunRef.current = run;
      setTaskStatus(run.status);
    });

    return () => {
      disposed = true;
      cleanup?.();
      cleanupRun?.();
    };
  }, [projectId]);

  const handleTask = async () => {
    if (starting || !ready) return;
    try {
      if (beforeStart && !(await beforeStart())) return;
      if (!files?.length) {
        toast(t('common:notification'), {
          description: t('home:noTask'),
        });
        return;
      }
      if (
        typeDef.accepts === 'subtitle' &&
        files.some((file) => !isSubtitleFile(file?.filePath?.toLowerCase()))
      ) {
        toast.error(t('tasks:subtitleFilesRequired'));
        return;
      }
      // A new submission reevaluates every file and reuses eligible stage results.
      const pendingFiles = files;
      if (!pendingFiles.length) {
        toast(t('common:notification'), {
          description: t('home:allFilesProcessed'),
        });
        return;
      }
      if (
        !currentRunRef.current &&
        typeDef.hasTranslate &&
        formData?.generateSummary === true
      ) {
        const summaryProviders =
          (await window?.ipc?.invoke('getTranslationProviders')) || [];
        const summaryBlock = validateSummaryProvider(
          formData,
          summaryProviders,
        );
        if (summaryBlock) {
          toast.error(
            t(
              summaryBlock === 'follow'
                ? 'tasks:wizard.blockSummaryFollow'
                : 'tasks:wizard.blockSummaryProviderInvalid',
            ),
            {
              action: onOpenSummary
                ? {
                    label: t('tasks:wizard.summaryActionAdjust'),
                    onClick: onOpenSummary,
                  }
                : undefined,
            },
          );
          onOpenSummary?.();
          return;
        }
      }
      const snapshot = buildTaskSnapshotFromConfig(formData);
      const outcome = await submission.submit(
        {
          projectId,
          files: pendingFiles,
          typeDef,
          formData: { ...snapshot, taskType: typeDef.taskType },
        },
        { promptEmbeddedSubtitles },
      );
      if (outcome.status === 'invalid') {
        const { readiness } = outcome;
        if (!readiness.refine.valid) {
          const msg = getRefineValidationErrorMessage(
            readiness.refine,
            (key: string, opts?: any) => String(t(`tasks:${key}` as any, opts)),
            (key: string, opts?: any) =>
              String(t(`common:${key}` as any, opts)),
          );
          toast.error(msg, {
            action: onOpenRefine
              ? {
                  label: t('tasks:wizard.refineActionAdjust'),
                  onClick: onOpenRefine,
                }
              : undefined,
          });
          onOpenRefine?.();
        } else {
          toast.error(t(`tasks:readiness.${readiness.errors[0]}` as any));
        }
        return;
      }
      if (outcome.status !== 'accepted') return;
      rememberSelection(snapshot);
      onTaskDispatched?.(outcome.snapshot);
      const status = await window.ipc.invoke('getTaskStatus', projectId);
      setTaskStatus(status || 'idle');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  // Record the "last used" (engine, model[, cloud instance]) and dispatch the task.
  const rememberSelection = (snapshot: Record<string, any>) => {
    if (typeDef.needsModel && snapshot.transcriptionEngine && snapshot.model) {
      void window?.ipc
        ?.invoke('setSettings', {
          lastUsedTranscription: {
            engine: snapshot.transcriptionEngine,
            model: snapshot.model,
            ...(snapshot.transcriptionEngine === 'cloud'
              ? { asrProviderId: snapshot.asrProviderId }
              : {}),
          },
        })
        .catch((error) =>
          console.error('Failed to remember transcription selection:', error),
        );
    }
  };

  // Auto-start once when entering the page with ?autostart=1 (idle state only; ref prevents duplicate triggers under StrictMode/re-renders)
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!statusSynced || !ready) return;
    if (!autoStart || autoStartedRef.current) return;
    if (!files?.length) return;
    if (taskStatus !== 'idle') return;
    autoStartedRef.current = true;
    handleTask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, files, taskStatus, statusSynced, ready]);

  const commandRun = async (
    command: 'pause' | 'resume' | 'cancel' | 'retry',
  ) => {
    if (command === 'retry' && (!ready || !allowRetry)) return false;
    const run = currentRunRef.current;
    if (!run) return false;
    try {
      const result = await window.ipc.invoke('taskRuns:command', {
        projectId,
        expectedRunId: run.runId,
        requestId: crypto.randomUUID(),
        command,
      });
      if (
        !currentRunRef.current ||
        currentRunRef.current.runId !== result.runId ||
        currentRunRef.current.revision <= result.revision
      ) {
        currentRunRef.current = result;
        setTaskStatus(result.status);
      }
    } catch (error) {
      toast.error(String(error));
    }
    return true;
  };
  const handlePause = async () => {
    if (await commandRun('pause')) return;
    window?.ipc?.send('pauseTask', projectId);
    setTaskStatus('paused');
  };

  const handleResume = async () => {
    if (await commandRun('resume')) return;
    window?.ipc?.send('resumeTask', projectId);
    setTaskStatus('running');
  };

  const handleCancel = async () => {
    if (await commandRun('cancel')) return;
    window?.ipc?.send('cancelTask', projectId);
    setTaskStatus('cancelling');
  };

  const showStart =
    taskStatus === 'idle' ||
    taskStatus === 'completed' ||
    taskStatus === 'succeeded' ||
    taskStatus === 'failed' ||
    taskStatus === 'interrupted' ||
    taskStatus === 'cancelled';

  // Cmd/Ctrl+Enter is equivalent to clicking "Start Task" (active only when startable)
  useHotkeys([
    {
      combo: 'mod+enter',
      allowInInput: true,
      handler: () => {
        if (showStart && files.length) handleTask();
      },
    },
  ]);

  return (
    <div className={cn('flex items-center gap-2 ml-auto', className)}>
      {taskStatus === 'paused' && (
        <span className="text-xs text-muted-foreground">
          {t('home:pausedHint')}
        </span>
      )}
      {taskStatus === 'cancelling' && (
        <span className="text-xs text-muted-foreground">
          {t('home:cancellingHint')}
        </span>
      )}
      {showStart && (
        <Button
          className="gap-1.5"
          onClick={handleTask}
          disabled={!files.length || starting || !ready}
        >
          <Play className="h-4 w-4" />
          {currentRunRef.current
            ? t('tasks:processing.processAgain')
            : taskStatus === 'cancelled'
              ? t('home:restartTask')
              : t('home:startTask')}
        </Button>
      )}
      {['queued', 'running', 'preparing'].includes(taskStatus) && (
        <>
          <Button
            className="gap-1.5"
            onClick={handlePause}
            title={t('home:pauseTip')}
          >
            <Pause className="h-4 w-4" />
            {t('home:pauseTask')}
          </Button>
          <Button className="gap-1.5" onClick={handleCancel}>
            <CircleStop className="h-4 w-4" />
            {t('home:cancelTask')}
          </Button>
        </>
      )}
      {taskStatus === 'paused' && (
        <>
          <Button className="gap-1.5" onClick={handleResume}>
            <Play className="h-4 w-4" />
            {t('home:resumeTask')}
          </Button>
          <Button className="gap-1.5" onClick={handleCancel}>
            <CircleStop className="h-4 w-4" />
            {t('home:cancelTask')}
          </Button>
        </>
      )}
      {['pausing', 'waiting_review'].includes(taskStatus) && (
        <>
          <span className="text-xs text-muted-foreground">
            {t(`tasks:runs.status.${taskStatus}`)}
          </span>
          <Button onClick={handleCancel}>{t('home:cancelTask')}</Button>
        </>
      )}
      {allowRetry &&
        ['failed', 'interrupted'].includes(taskStatus) &&
        currentRunRef.current &&
        !currentRunRef.current.legacy && (
          <Button
            variant="outline"
            disabled={!ready}
            onClick={() => commandRun('retry')}
          >
            {t('tasks:runs.retry')}
          </Button>
        )}
      {taskStatus === 'cancelling' && (
        <Button className="gap-1.5" disabled>
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('home:cancelling')}
        </Button>
      )}

      {submission.dialog}
    </div>
  );
};

export default TaskControls;
