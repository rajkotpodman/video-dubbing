/**
 * Pure decision logic for manual checkpoints (gates): zero dependencies, shared by
 * fileProcessor / releaseGate IPC and unit tests. State machine for docking and release:
 * '' -> review -> (release) -> passed.
 */

export type GateKind = 'subtitle' | 'dubbing';

export const GATE_FIELD: Record<GateKind, 'subtitleGate' | 'dubbingGate'> = {
  subtitle: 'subtitleGate',
  dubbing: 'dubbingGate',
};

interface GateFormData {
  gates?: { subtitle?: 'manual' | 'auto'; dubbing?: 'manual' | 'auto' };
  dub?: unknown;
  compose?: unknown;
}

interface GateFile {
  uuid?: string;
  subtitleGate?: string;
  dubbingGate?: string;
}

/**
 * Subtitle review checkpoint: manual and has a downstream cost stage (dubbing/compose) and not yet released.
 * When there is no downstream stage, review has nothing to gate, so do not dock.
 */
export function shouldDockAtSubtitleGate(
  formData: GateFormData | undefined,
  file: GateFile,
): boolean {
  return (
    formData?.gates?.subtitle === 'manual' &&
    Boolean(formData?.dub || formData?.compose) &&
    file?.subtitleGate !== 'passed'
  );
}

/** Dubbing review checkpoint: task includes dubbing, manual, and not yet released. */
export function shouldDockAtDubbingGate(
  formData: GateFormData | undefined,
  file: GateFile,
): boolean {
  return (
    Boolean(formData?.dub) &&
    formData?.gates?.dubbing === 'manual' &&
    file?.dubbingGate !== 'passed'
  );
}

/**
 * Release target filter: only files in review can be released (concurrency protection—duplicate
 * requests / already-released files are naturally excluded), optionally scoped to a subset by uuid.
 */
export function filterReleasableFiles<T extends GateFile>(
  files: T[],
  gate: GateKind,
  fileUuids?: string[],
): T[] {
  const field = GATE_FIELD[gate];
  const allow = fileUuids?.length ? new Set(fileUuids) : null;
  return files.filter(
    (file) =>
      file?.[field] === 'review' && (!allow || allow.has(file.uuid ?? '')),
  );
}

/** Count files awaiting review at each checkpoint (for batch action bar / notifications) */
export function countReviewFiles(files: GateFile[]): {
  subtitle: number;
  dubbing: number;
} {
  let subtitle = 0;
  let dubbing = 0;
  for (const file of files) {
    if (file?.subtitleGate === 'review') subtitle += 1;
    if (file?.dubbingGate === 'review') dubbing += 1;
  }
  return { subtitle, dubbing };
}
