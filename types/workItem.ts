import type { IFiles } from './types';
import type { ProofreadItem } from './proofread';
import type { DownloadEntry } from './download';
import type { ToolboxToolId } from './toolbox';

/** Pipeline work items (transcription / translation) */
export type PipelineWorkItemType =
  | 'generateAndTranslate'
  | 'generateOnly'
  | 'translateOnly';

/** Proofreading batch work item */
export type ProofreadWorkItemType = 'proofread';

/** Dubbing workbench work item (session-level: subtitles + optional video -> dubbed output) */
export type DubbingWorkItemType = 'dubbing';

/** Online video download batch work item (one "Start Download" = one work item) */
export type DownloadWorkItemType = 'download';

export type WorkItemType =
  | PipelineWorkItemType
  | ProofreadWorkItemType
  | DubbingWorkItemType
  | DownloadWorkItemType
  | 'compose'
  | 'toolbox';

export type WorkItemStatus =
  | 'waiting'
  | 'running'
  | 'done'
  | 'error'
  | 'interrupted'
  /** File is paused at a manual checkpoint awaiting proofreading (intermediate state, neither done nor error) */
  | 'review';

/** Pipeline file -- aligned with IFiles in P19-1, to be typed properly later */
export type PipelineFile = IFiles;

/** Proofreading entry -- aligned with ProofreadItem */
export type ProofreadEntry = ProofreadItem;

export interface WorkItemArtifact {
  kind: string;
  path: string;
}

export interface WorkItem {
  currentRunId?: string;
  runStatus?: import('./taskRun').RunStatus;
  runRevision?: number;
  historicalSessionIds?: string[];
  historicalProofreadFiles?: string[];
  id: string;
  name: string;
  type: WorkItemType;
  status: WorkItemStatus;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;

  /** generate* / translate* */
  pipelineFiles?: PipelineFile[];

  /** proofread */
  proofreadEntries?: ProofreadEntry[];
  currentProofreadIndex?: number;

  /** download (one entry per pasted URL) */
  downloadEntries?: DownloadEntry[];

  configSnapshot?: Record<string, unknown>;
  /** Editable next-run settings; never replaces an accepted execution snapshot. */
  taskDraft?: {
    config: Record<string, unknown>;
    manuscripts: IFiles[];
  };
  taskSubmissions?: Array<{
    requestId: string;
    fingerprint: string;
    acceptedAt: number;
  }>;
  artifacts?: WorkItemArtifact[];
  processing?: {
    toolId?: ToolboxToolId;
    inputPaths: string[];
    error?: string;
  };
}

export const WORK_ITEM_MIGRATION_VERSION = 1;

export const PIPELINE_WORK_ITEM_TYPES: PipelineWorkItemType[] = [
  'generateAndTranslate',
  'generateOnly',
  'translateOnly',
];

export function isPipelineWorkItem(
  item: WorkItem,
): item is WorkItem & { pipelineFiles: PipelineFile[] } {
  return PIPELINE_WORK_ITEM_TYPES.includes(item.type as PipelineWorkItemType);
}

export function isProofreadWorkItem(
  item: WorkItem,
): item is WorkItem & { proofreadEntries: ProofreadEntry[] } {
  return item.type === 'proofread';
}

export function isDownloadWorkItem(
  item: WorkItem,
): item is WorkItem & { downloadEntries: DownloadEntry[] } {
  return item.type === 'download';
}
