import {
  latestTaskActivity,
  type TaskActivity,
} from '../../types/taskActivity';
import { useCallback, useEffect, useRef } from 'react';
import { IFiles } from '../../types';
import { projectRunFiles, type TaskRun } from '../../types/taskRun';
import { mergeDraftFiles } from '../lib/taskRunDraft';

export default function useIpcCommunication(
  setFiles,
  appendFiles?: (incoming: IFiles[]) => void,
  projectId?: string | null,
  preserveDraftRunId?: string,
) {
  const preserveDraftRef = useRef(preserveDraftRunId);
  preserveDraftRef.current = preserveDraftRunId;
  const projectRef = useRef(projectId);
  const latestRun = useRef<TaskRun | null>(null);
  const legacyBlocked = useRef(false);
  // Always invoke the latest appendFiles (including deduplication logic) to avoid stale closures in event subscriptions
  const appendFilesRef = useRef(appendFiles);
  appendFilesRef.current = appendFiles;

  // Loading-window event buffer: after the wizard transitions "save project -> dispatch task -> navigate to task page",
  // the main process starts running immediately. Sub-second stage events (e.g., instant loading->done for extraction
  // on an audio cache hit) may arrive before project files are loaded into state—matching by uuid would fail and drop
  // them, and the subsequent files persistence write-back would overwrite the correct state in the main-process mirror
  // (leaving progress permanently missing a segment). Here we stash unmatched events by uuid as patches and merge/replay them during hydrateFiles.
  const pendingEventsRef = useRef<Map<string, Record<string, any>>>(new Map());
  if (projectRef.current !== projectId) {
    pendingEventsRef.current.clear();
    latestRun.current = null;
    legacyBlocked.current = false;
  }
  projectRef.current = projectId;

  useEffect(() => {
    // Note: stash is called inside the setFiles updater (which needs prevFiles to check for a match);
    // patches overwrite-merge by key, so replaying the same event (e.g., StrictMode double invocation) is idempotent.
    const stashPendingEvent = (
      uuid: string | undefined,
      patch: Record<string, any>,
    ) => {
      if (!uuid) return;
      const prev = pendingEventsRef.current.get(uuid) || {};
      pendingEventsRef.current.set(uuid, { ...prev, ...patch });
    };

    const cleanupFileSelected = window?.ipc?.on(
      'file-selected',
      (res: IFiles[]) => {
        if (appendFilesRef.current) {
          appendFilesRef.current(res);
        } else {
          setFiles((prevFiles) => [...prevFiles, ...res]);
        }
      },
    );

    const handleActivityChange = (res: IFiles, activity: TaskActivity) => {
      if (legacyBlocked.current) return;
      if (res.taskProjectId && res.taskProjectId !== projectRef.current) return;
      setFiles((files) => {
        let matched = false;
        const next = files.map((file) => {
          if (file.uuid !== res.uuid) return file;
          matched = true;
          return {
            ...file,
            taskActivity: latestTaskActivity(file.taskActivity, activity),
          };
        });
        if (!matched)
          stashPendingEvent(res.uuid, {
            taskActivity: latestTaskActivity(
              pendingEventsRef.current.get(res.uuid)?.taskActivity,
              activity,
            ),
          });
        return matched ? next : files;
      });
    };

    const handleTaskStatusChange = (
      res: IFiles,
      key: string,
      status: string,
    ) => {
      if (legacyBlocked.current) return;
      if (res.taskProjectId && res.taskProjectId !== projectRef.current) return;
      setFiles((prevFiles) => {
        let matched = false;
        const updatedFiles = prevFiles.map((file) => {
          if (file.uuid !== res?.uuid) return file;
          matched = true;
          return { ...file, [key]: status };
        });
        if (!matched) {
          stashPendingEvent(res?.uuid, { [key]: status });
          return prevFiles;
        }
        return updatedFiles;
      });
    };

    const handleTaskProgressChange = (
      res: IFiles,
      key: string,
      progress: number,
    ) => {
      if (legacyBlocked.current) return;
      if (res.taskProjectId && res.taskProjectId !== projectRef.current) return;
      // Validate that the progress value is within a valid range
      const normalizedProgress = Math.min(Math.max(progress || 0, 0), 100);

      setFiles((prevFiles) => {
        const progressKey = `${key}Progress`;
        let matched = false;
        const updatedFiles = prevFiles.map((file) => {
          if (file.uuid === res?.uuid) {
            matched = true;
            const currentProgress = file[progressKey] || 0;

            // Prevent progress rollback unless restarting (progress is 0)
            if (
              normalizedProgress === 0 ||
              normalizedProgress >= currentProgress
            ) {
              return { ...file, [progressKey]: normalizedProgress };
            }

            // If progress rolls back, log a warning but still update (may be a retry)
            console.warn(
              `Progress rollback detected for ${key}: ${currentProgress} -> ${normalizedProgress}`,
            );
            return { ...file, [progressKey]: normalizedProgress };
          }
          return file;
        });
        if (!matched) {
          stashPendingEvent(res?.uuid, { [progressKey]: normalizedProgress });
          return prevFiles;
        }
        return updatedFiles;
      });
    };

    const handleTaskErrorChange = (
      res: IFiles,
      key: string,
      errorMsg: string,
    ) => {
      if (legacyBlocked.current) return;
      if (res.taskProjectId && res.taskProjectId !== projectRef.current) return;
      setFiles((prevFiles) => {
        const errorKey = `${key}Error`;
        let matched = false;
        const updatedFiles = prevFiles.map((file) => {
          if (file.uuid !== res?.uuid) return file;
          matched = true;
          return { ...file, [errorKey]: errorMsg };
        });
        if (!matched) {
          stashPendingEvent(res?.uuid, { [errorKey]: errorMsg });
          return prevFiles;
        }
        return updatedFiles;
      });
    };

    const handleFileChange = (res: IFiles) => {
      if (legacyBlocked.current) return;
      if (res.taskProjectId && res.taskProjectId !== projectRef.current) return;
      setFiles((prevFiles) => {
        let matched = false;
        const updatedFiles = prevFiles.map((file) => {
          if (file.uuid === res?.uuid) {
            matched = true;
            const updatedFile = {
              ...file,
              ...res,
              taskActivity: file.taskActivity,
            };

            // Status consistency check: if status becomes 'done', ensure progress is 100%
            Object.keys(res).forEach((key) => {
              if (key.endsWith('Subtitle') && res[key] === 'done') {
                const progressKey = `${key}Progress`;
                if (
                  !updatedFile[progressKey] ||
                  updatedFile[progressKey] < 100
                ) {
                  updatedFile[progressKey] = 100;
                }
              }

              // If status becomes 'error', keep the current progress unchanged
              if (key.endsWith('Subtitle') && res[key] === 'error') {
                const progressKey = `${key}Progress`;
                // Keep existing progress without resetting
              }

              // If status becomes 'loading', ensure initial progress is set
              if (key.endsWith('Subtitle') && res[key] === 'loading') {
                const progressKey = `${key}Progress`;
                if (!updatedFile[progressKey]) {
                  updatedFile[progressKey] = 0;
                }
              }
            });

            return updatedFile;
          }
          return file;
        });
        if (!matched) {
          const { taskActivity: _activity, ...patch } = res;
          stashPendingEvent(res?.uuid, patch);
          return prevFiles;
        }
        return updatedFiles;
      });
    };

    const cleanups = [
      window?.ipc?.on('taskRunChange', (run: TaskRun) => {
        if (run.projectId !== projectRef.current) return;
        const previous = latestRun.current;
        if (
          previous &&
          (previous.createdAt > run.createdAt ||
            (previous.runId === run.runId && previous.revision >= run.revision))
        )
          return;
        latestRun.current = run;
        legacyBlocked.current = true;
        pendingEventsRef.current.clear();
        const projected = projectRunFiles(run);
        setFiles((files) =>
          preserveDraftRef.current === run.runId
            ? mergeDraftFiles(files, projected)
            : projected,
        );
      }),
      cleanupFileSelected,
      window?.ipc?.on('taskActivityChange', handleActivityChange),
      window?.ipc?.on('taskStatusChange', handleTaskStatusChange),
      window?.ipc?.on('taskProgressChange', handleTaskProgressChange),
      window?.ipc?.on('taskErrorChange', handleTaskErrorChange),
      window?.ipc?.on('taskFileChange', handleFileChange),
    ];
    return () => {
      cleanups.forEach((cleanup) => cleanup?.());
    };
  }, []);

  /**
   * Initialize state with loaded project files and merge task event patches stashed during the loading window.
   * Returns the array actually written to state (callers can use it to mark "from load" and skip persistence write-back).
   */
  const hydrateFiles = useCallback(
    (loaded: IFiles[]): IFiles[] => {
      if (loaded.some((file) => file.taskRunId)) {
        legacyBlocked.current = true;
        pendingEventsRef.current.clear();
      }
      if (
        latestRun.current?.projectId === projectRef.current &&
        (!loaded[0]?.taskRunId ||
          latestRun.current.runId === loaded[0].taskRunId)
      ) {
        const projected = projectRunFiles(latestRun.current);
        setFiles(projected);
        return projected;
      }
      const pending = pendingEventsRef.current;
      pendingEventsRef.current = new Map();
      const merged = pending.size
        ? loaded.map((file) =>
            pending.has(file.uuid)
              ? {
                  ...file,
                  ...pending.get(file.uuid),
                  taskActivity: latestTaskActivity(
                    file.taskActivity,
                    pending.get(file.uuid)?.taskActivity,
                  ),
                }
              : file,
          )
        : loaded;
      setFiles(merged);
      return merged;
    },
    [setFiles],
  );

  return { hydrateFiles };
}
