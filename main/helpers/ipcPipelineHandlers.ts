import { ipcMain } from '../automation/handlers';
/**
 * Pipeline manual checkpoint IPC: release gate (single file / batch).
 * After releasing, broadcast file status changes via the main window's webContents
 * so open task pages refresh immediately.
 */

import { BrowserWindow } from 'electron';
import { logMessage } from './storeManager';
import { releaseGate } from './pipeline/gateManager';
import { getWorkItemById } from './workItemStore';
import type { GateKind } from './pipeline/gateLogic';
import { filterReleasableFiles } from './pipeline/gateLogic';
import { dubbingSessionOwnership } from './dubbing/sessionOwnership';
import { readConfigDraft, readCueDraft } from './dubbing/configDraftStore';
import { getDubbingSession } from './dubbing/dubbingProcessor';
import { taskRunService } from './taskRuns/access';

export function setupPipelineHandlers(mainWindow: BrowserWindow) {
  ipcMain.handle(
    'pipeline:releaseGate',
    async (
      event,
      {
        projectId,
        gate,
        fileUuids,
        leaseId,
        expectedRunId,
        approvalRevisions,
      }: {
        projectId: string;
        gate: GateKind;
        fileUuids?: string[];
        leaseId?: string;
        expectedRunId?: string;
        approvalRevisions?: Record<string, string>;
      },
    ) => {
      const run = taskRunService()?.get(projectId);
      if (expectedRunId && run?.runId !== expectedRunId) return { success: false, error: 'TASK_RUN_CONFLICT' };
      if (run && approvalRevisions) for (const [fileId, revision] of Object.entries(approvalRevisions)) {
        if (run.files.find(file => file.fileId === fileId)?.stages[gate === 'subtitle' ? 'subtitleReview' : 'dubbingReview']?.approvalRevision !== revision) return { success: false, error: 'TASK_REVIEW_CONFLICT' };
      }
      const releasedEditors: string[] = [];
      if (gate === 'dubbing') {
        const targets = filterReleasableFiles(
          getWorkItemById(projectId)?.pipelineFiles || [],
          gate,
          fileUuids,
        );
        for (const file of targets) {
          const id = file.dubbingSessionId;
          if (!id) continue;
          const owner = dubbingSessionOwnership.owner(id);
          if (
            (dubbingSessionOwnership.isBusy(id) &&
              (!owner ||
                !dubbingSessionOwnership.owns(id, event.sender.id, leaseId))) ||
            getDubbingSession(id)?.running ||
            readConfigDraft(id) !== null ||
            readCueDraft(id) !== null
          )
            return {
              success: false,
              error:
                'Dubbing project is busy or has unconfirmed edits; save or discard edits and close other editors before releasing',
            };
          if (owner) releasedEditors.push(id);
        }
      }
      releasedEditors.forEach((id) =>
        dubbingSessionOwnership.release(id, event.sender.id, leaseId),
      );
      let result: ReturnType<typeof releaseGate>;
      try {
        result = releaseGate(projectId, gate, fileUuids);
      } catch (error) {
        releasedEditors.forEach((id) =>
          dubbingSessionOwnership.acquire(id, event.sender.id, leaseId),
        );
        return { success: false, error: String(error) };
      }
      if ('error' in result) {
        releasedEditors.forEach((id) =>
          dubbingSessionOwnership.acquire(id, event.sender.id, leaseId),
        );
        return { success: false, error: result.error };
      }
      if (releasedEditors.length)
        dubbingSessionOwnership.retire(event.sender.id, leaseId);
      // Immediately push the passed status to any open task page (subsequent execution events follow naturally once dispatched)
      if (result.released > 0 && !mainWindow.isDestroyed()) {
        const item = getWorkItemById(projectId);
        const field = gate === 'subtitle' ? 'subtitleGate' : 'dubbingGate';
        for (const file of item?.pipelineFiles ?? []) {
          if ((file as any)[field] === 'passed') {
            try {
              mainWindow.webContents.send('taskFileChange', {
                ...file,
                taskProjectId: projectId,
              });
            } catch {
              /* ignore */
            }
          }
        }
      }
      return { success: true, data: result };
    },
  );

  logMessage('Pipeline checkpoint IPC handlers initialized', 'info');
}
