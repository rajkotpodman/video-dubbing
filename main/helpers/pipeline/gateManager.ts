/**
 * Manual checkpoint management: system notifications on gate arrival (throttled per task x gate)
 * and release dispatch.
 */

import { BrowserWindow, Notification } from 'electron';
import { logMessage } from '../storeManager';
import { getWorkItemById } from '../workItemStore';
import { enqueueProjectFiles } from '../taskProcessor';
import {
  GATE_FIELD,
  filterReleasableFiles,
  countReviewFiles,
  type GateKind,
} from './gateLogic';
import type { IFiles } from '../../../types';
import { taskRunService, assertTaskResultsSaved } from '../taskRuns/access';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readSessionMeta } from '../dubbing/sessionStore';

/** Gate arrival notification aggregation window (merges notifications for the same task and gate within the window) */
const NOTIFY_DEBOUNCE_MS = 5000;

const pendingNotify = new Map<string, NodeJS.Timeout>();

function gateLabel(gate: GateKind): string {
  return gate === 'subtitle' ? 'subtitle review' : 'dubbing review';
}

function focusMainWindow(): void {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * Gate arrival notification: throttled and aggregated per "task x gate"; uses current review count
 * on the work item when fired. Does not disturb while the app is in the foreground (task list
 * highlights and batch action bar are sufficient).
 */
export function notifyGateReview(projectId: string, gate: GateKind): void {
  const key = `${projectId}:${gate}`;
  if (pendingNotify.has(key)) return;
  pendingNotify.set(
    key,
    setTimeout(() => {
      pendingNotify.delete(key);
      try {
        const win = BrowserWindow.getAllWindows()[0];
        if (win?.isFocused()) return;
        if (!Notification.isSupported()) return;
        const item = getWorkItemById(projectId);
        if (!item) return;
        const counts = countReviewFiles((item.pipelineFiles ?? []) as IFiles[]);
        const count = gate === 'subtitle' ? counts.subtitle : counts.dubbing;
        if (count <= 0) return;
        const name = item.name || projectId;
        const notification = new Notification({
          title: `Waiting for ${gateLabel(gate)}`,
          body: `"${name}" has ${count} file(s) waiting for ${gateLabel(gate)}; they continue automatically once released`,
        });
        notification.on('click', focusMainWindow);
        notification.show();
      } catch (error) {
        logMessage(`notifyGateReview error: ${error}`, 'warning');
      }
    }, NOTIFY_DEBOUNCE_MS),
  );
}

export interface ReleaseGateResult {
  released: number;
  dispatched: boolean;
}

/**
 * Release gate: only review -> passed (concurrency protection), persists and re-dispatches continuation
 * according to the task config snapshot.
 */
export function releaseGate(
  projectId: string,
  gate: GateKind,
  fileUuids?: string[],
): ReleaseGateResult | { error: string } {
  const item = getWorkItemById(projectId);
  if (!item || !Array.isArray(item.pipelineFiles)) {
    return { error: 'task not found' };
  }
  const snapshot = item.configSnapshot as Record<string, unknown> | undefined;
  if (!snapshot || (!snapshot.dub && !snapshot.compose)) {
    return { error: 'task has no config snapshot' };
  }

  const field = GATE_FIELD[gate];
  const targets = filterReleasableFiles(
    item.pipelineFiles as IFiles[],
    gate,
    fileUuids,
  );
  if (!targets.length) return { released: 0, dispatched: false };
  assertTaskResultsSaved(targets.map((file) => file.proofreadDataFile));

  const targetUuids = new Set(targets.map((f) => f.uuid));
  const updatedFiles = (item.pipelineFiles as IFiles[]).map((file) =>
    targetUuids.has(file.uuid) ? { ...file, [field]: 'passed' as const } : file,
  );
  const releasedFiles = updatedFiles.filter((file) =>
    targetUuids.has(file.uuid),
  );
  const service = taskRunService();
  const run = service?.get(projectId);
  if (run) {
    for (const file of releasedFiles) {
      const stageId = gate === 'subtitle' ? 'subtitleReview' : 'dubbingReview';
      const stage = run.files.find((entry) => entry.fileId === file.uuid)
        ?.stages[stageId];
      if (!stage?.approvalRevision) return { error: 'TASK_REVIEW_NOT_READY' };
      if (gate === 'dubbing' && file.dubbingSessionId)
        (file as any).manualDubbingRevision = createHash('sha256')
          .update(JSON.stringify(readSessionMeta(file.dubbingSessionId)))
          .digest('hex');
      if (file.proofreadDataFile) {
        const raw = fs.readFileSync(file.proofreadDataFile, 'utf8');
        const data = JSON.parse(raw);
        file.translationFailures = (data.cues || [])
          .filter(
            (cue) =>
              cue.translationStatus === 'failed' ||
              /^\[\u7ffb\u8bd1\u5931\u8d25:/.test(cue.target || ''),
          )
          .map((cue) => ({ subtitleId: cue.id, error: cue.translationError }));
        (file as any).approvedProofreadDigest = createHash('sha256')
          .update(raw)
          .digest('hex');
      }
      try {
        service!.releaseReview({
          projectId,
          runId: run.runId,
          fileId: file.uuid,
          stageId,
          revision: stage.approvalRevision,
          projection: file,
        });
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  const dispatched = enqueueProjectFiles(projectId, releasedFiles, snapshot);
  if (!dispatched) return { error: 'TASK_GATE_SUBMISSION_FAILED' };
  logMessage(
    `gate released: ${gate} × ${releasedFiles.length} file(s) in ${projectId} (dispatched=${dispatched})`,
    'info',
  );
  return { released: releasedFiles.length, dispatched };
}
