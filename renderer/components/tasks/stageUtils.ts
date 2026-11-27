import { isSubtitleFile } from '../../lib/utils';
import type { TaskTypeDef } from '../../lib/taskTypes';
import {
  getTaskFileStageKeys,
  TASK_STAGE_LABELS,
  type TaskStageKey,
} from '../../../types/taskStages';

export type StageKey = Exclude<TaskStageKey, 'prepareSubtitle'>;
export type StageStatus = 'pending' | 'loading' | 'done' | 'error';

export interface StageDef {
  key: StageKey;
  /** i18n key inside tasks namespace, e.g. stage.extract */
  labelKey: string;
}

/**
 * Derive the stages a file goes through from the task type and input file type.
 * formData can be a task configuration snapshot (including extra dub/compose stages), which wizard tasks expand accordingly.
 */
export function getFileStages(
  file: any,
  typeDef: TaskTypeDef,
  formData: any,
): StageDef[] {
  return getTaskFileStageKeys(file, formData, typeDef.taskType)
    .filter((key): key is StageKey => key !== 'prepareSubtitle')
    .map((key) => ({ key, labelKey: TASK_STAGE_LABELS[key] }));
}

export function getStageStatus(file: any, key: StageKey): StageStatus {
  const stage = file?.stageRuns?.[key];
  if (stage)
    return stage.status === 'succeeded'
      ? 'done'
      : stage.status === 'running'
        ? 'loading'
        : ['failed', 'interrupted'].includes(stage.status)
          ? 'error'
          : 'pending';
  const value = file?.[key];
  if (value === 'loading') return 'loading';
  if (value === 'done') return 'done';
  if (value === 'error') return 'error';
  return 'pending';
}

/** One persistent status slot for every task lifecycle state. */
export function getTaskDisplayStatus(
  file: any,
  stages: StageDef[],
  taskStatus: string,
  gate: GateDef | null,
) {
  const loading = stages.find(
    (stage) => getStageStatus(file, stage.key) === 'loading',
  );
  const failed = stages.find(
    (stage) => getStageStatus(file, stage.key) === 'error',
  );
  const done =
    stages.length > 0 &&
    stages.every((stage) => getStageStatus(file, stage.key) === 'done');
  const state = failed
    ? 'error'
    : gate
      ? 'gate'
      : loading
        ? taskStatus === 'cancelling'
          ? 'cancelling'
          : 'running'
        : done
          ? 'done'
          : file?.taskActivity?.status === 'cancelled'
            ? 'cancelled'
            : file?.taskActivity?.status === 'interrupted'
              ? 'interrupted'
              : taskStatus === 'paused'
                ? 'paused'
                : taskStatus === 'running'
                  ? 'queued'
                  : 'idle';
  return {
    state,
    stage: loading?.key ?? null,
    labelKey: loading?.labelKey ?? gate?.labelKey,
  };
}

// ── Manual checkpoints (i.e. Subtitle proofreading / Dubbing confirmation) ───────────────────────────

export type GateKey = 'subtitleGate' | 'dubbingGate';
export type GateStatus = 'pending' | 'review' | 'passed';

export interface GateDef {
  key: GateKey;
  /** i18n key inside tasks namespace */
  labelKey: string;
}

export function getGateStatus(file: any, key: GateKey): GateStatus {
  const value = file?.[key];
  if (value === 'review') return 'review';
  if (value === 'passed') return 'passed';
  return 'pending';
}

/** List of checkpoints enabled for the task (derived from the configuration snapshot). */
export function getFileGates(formData: any): GateDef[] {
  const gates: GateDef[] = [];
  if (
    formData?.gates?.subtitle === 'manual' &&
    (formData?.dub || formData?.compose)
  ) {
    gates.push({ key: 'subtitleGate', labelKey: 'gate.subtitle' });
  }
  if (formData?.dub && formData?.gates?.dubbing === 'manual') {
    gates.push({ key: 'dubbingGate', labelKey: 'gate.dubbing' });
  }
  return gates;
}

/** Rail entry: stage items and checkpoint diamonds interleaved. */
export type RailItem =
  | { kind: 'stage'; stage: StageDef }
  | { kind: 'gate'; gate: GateDef };

/**
 * Full rail for a file: the subtitle proofreading checkpoint is inserted after the subtitle stages (before dubbing/compose),
 * and the dubbing confirmation checkpoint is inserted after the dubbing stage.
 */
export function getFileRail(
  file: any,
  typeDef: TaskTypeDef,
  formData: any,
): RailItem[] {
  const stages = getFileStages(file, typeDef, formData);
  const gates = getFileGates(formData);
  const subtitleGate = gates.find((g) => g.key === 'subtitleGate');
  const dubbingGate = gates.find((g) => g.key === 'dubbingGate');
  const hasDub = stages.some((s) => s.key === 'dubbing');
  const hasCompose = stages.some((s) => s.key === 'composeVideo');
  const hasManagedTrack = Boolean(file.stageRuns?.dubbingTrack);

  const rail: RailItem[] = [];
  for (const stage of stages) {
    // Subtitle proofreading checkpoint: after subtitles (before the first extra stage)
    if (
      subtitleGate &&
      (stage.key === 'dubbing' || (stage.key === 'composeVideo' && !hasDub))
    ) {
      rail.push({ kind: 'gate', gate: subtitleGate });
    }
    // Dubbing confirmation checkpoint: after dubbing, before compose
    if (
      dubbingGate &&
      hasDub &&
      (hasManagedTrack
        ? stage.key === 'dubbingTrack'
        : stage.key === 'composeVideo')
    ) {
      rail.push({ kind: 'gate', gate: dubbingGate });
    }
    rail.push({ kind: 'stage', stage });
  }
  // Dubbing only without compose: end with the dubbing confirmation checkpoint
  if (dubbingGate && hasDub && !hasCompose && !hasManagedTrack) {
    rail.push({ kind: 'gate', gate: dubbingGate });
  }
  return rail;
}

/** The checkpoint where the file is currently parked (returns null if not parked). */
export function getDockedGate(file: any, formData: any): GateDef | null {
  for (const gate of getFileGates(formData)) {
    if (getGateStatus(file, gate.key) === 'review') return gate;
  }
  return null;
}

/** Overall file progress (0-100): split evenly across stages, with completed stages at 1 and the active stage scaled by its progress. */
export function getFilePercent(file: any, stages: StageDef[]): number {
  if (!stages.length) return 0;
  let total = 0;
  for (const stage of stages) {
    const status = getStageStatus(file, stage.key);
    if (status === 'done') {
      total += 1;
    } else if (status === 'loading' || status === 'error') {
      const progress = Number(
        file?.stageRuns?.[stage.key]?.progress ??
          file?.[`${stage.key}Progress`] ??
          0,
      );
      total += Math.min(Math.max(progress, 0), 100) / 100;
    }
  }
  return Math.round((total / stages.length) * 100);
}

export function isFileTerminal(file: any, stages: StageDef[]): boolean {
  if (!stages.length) return false;
  return stages.every((s) => {
    const status = getStageStatus(file, s.key);
    if (s.key === 'exportSubtitle' && status === 'pending') {
      return stages.some(
        (stage) => getStageStatus(file, stage.key) === 'error',
      );
    }
    return status === 'done' || status === 'error';
  });
}

export function isFileDone(file: any, stages: StageDef[]): boolean {
  if (!stages.length) return false;
  return stages.every((s) => getStageStatus(file, s.key) === 'done');
}

export function hasFileError(file: any, stages: StageDef[]): boolean {
  return stages.some((s) => getStageStatus(file, s.key) === 'error');
}

export function getFileError(file: any, stages: StageDef[]): string {
  for (const stage of stages) {
    if (getStageStatus(file, stage.key) === 'error') {
      return file?.[`${stage.key}Error`] || '';
    }
  }
  return '';
}

/** Completed stages can still carry a non-blocking warning (for example, metadata persistence failure). */
export function getFileWarning(file: any, stages: StageDef[]): string {
  for (const stage of stages) {
    if (
      getStageStatus(file, stage.key) === 'done' &&
      file?.[`${stage.key}Error`] &&
      // Older records can retain this marker after a successful retry.
      // A completed stage no longer needs the user to resume it.
      file[`${stage.key}Error`] !== 'TASK_INTERRUPTED'
    ) {
      return file[`${stage.key}Error`];
    }
  }
  return '';
}

/** Proofreading unlock condition (follows the legacy TaskList logic). */
export function isProofreadReady(
  file: any,
  typeDef: TaskTypeDef,
  formData?: any,
): boolean {
  if (
    file?.proofreadDataReady === 'loading' ||
    file?.proofreadDataReady === 'error'
  ) {
    return false;
  }
  if (file?.exportSubtitle !== undefined && file.exportSubtitle !== 'done')
    return false;
  const stages = getFileStages(file, typeDef, formData);
  if (typeDef.taskType === 'generateOnly') {
    if (file?.extractSubtitle !== 'done') return false;
    // Refinement/manuscript matching overwrites srtFile: any enabled ones in the rail must complete before proofreading reads it to avoid stale overwrites.
    for (const key of ['refineSubtitle', 'manuscriptMatch'] as const) {
      if (stages.some((stage) => stage.key === key) && file?.[key] !== 'done') {
        return false;
      }
    }
  } else if (file?.translateSubtitle === 'loading') {
    return false;
  } else if (file?.translateSubtitle !== 'done') {
    if (
      file?.proofreadDataReady !== 'done' ||
      file?.exportSubtitle !== 'done' ||
      !file?.proofreadDataFile
    ) {
      return false;
    }
  }

  // Speaker diarization stays loading until the sidecar completes; wait for done before entering proofreading.
  if (
    stages.some((s) => s.key === 'speakerDiarization') &&
    file?.speakerDiarization !== 'done'
  ) {
    return false;
  }
  return true;
}

export type ProofreadUnavailableReason = 'txt';

export function isPlainTextSubtitlePath(filePath?: string): boolean {
  return /\.txt$/i.test(filePath || '');
}

export function getTaskProofreadSourcePath(
  file: any,
  typeDef: TaskTypeDef,
): string {
  const sourcePath =
    file?.srtFile ||
    file?.tempSrtFile ||
    (isSubtitleFile(file?.filePath || '') ? file.filePath : '');

  if (typeDef.taskType === 'generateOnly') {
    return sourcePath;
  }

  return sourcePath;
}

export function getTaskProofreadTargetPath(
  file: any,
  typeDef: TaskTypeDef,
): string {
  if (typeDef.taskType === 'generateOnly') return '';
  return file?.tempTranslatedSrtFile || file?.translatedSrtFile || '';
}

export function getProofreadUnavailableReason(
  file: any,
  typeDef: TaskTypeDef,
): ProofreadUnavailableReason | null {
  if (file?.proofreadDataFile) return null;

  const sourcePath = getTaskProofreadSourcePath(file, typeDef);
  const targetPath = getTaskProofreadTargetPath(file, typeDef);
  if (
    isPlainTextSubtitlePath(sourcePath) ||
    isPlainTextSubtitlePath(targetPath)
  ) {
    return 'txt';
  }
  return null;
}

export function canProofreadFile(
  file: any,
  typeDef: TaskTypeDef,
  formData?: any,
): boolean {
  return (
    isProofreadReady(file, typeDef, formData) &&
    getProofreadUnavailableReason(file, typeDef) === null
  );
}

/** Preferred output path to reveal when opening the containing folder (final video > dubbed audio > translated subtitles > source subtitles > input file). */
export function getRevealPath(file: any): string {
  return (
    file?.finalVideoPath ||
    file?.dubbedAudioPath ||
    file?.translatedSrtFile ||
    file?.srtFile ||
    file?.filePath ||
    ''
  );
}

/** Format a byte count into a human-readable string (e.g. 1.5 MB); returns an empty string for invalid values. */
export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Format seconds as h:mm:ss or m:ss; returns an empty string for invalid values. */
export function formatMediaDuration(sec?: number): string {
  if (!sec || sec <= 0) return '';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
