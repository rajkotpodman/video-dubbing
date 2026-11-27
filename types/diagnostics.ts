/**
 * Types for diagnostics bundle (crash troubleshooting export) passed between main and renderer processes.
 */

export interface DiagnosticsDumpPreview {
  /** Dump filename (excluding directory) */
  name: string;
  size: number;
  mtimeMs: number;
  /** Exception name from summary, e.g. ILLEGAL_INSTRUCTION; null if unreadable */
  exception: string | null;
  /** Faulting module name from summary, e.g. addon.node; null if unreadable */
  faultModule: string | null;
}

/** Shown to the user before export as "what will be included in the bundle". */
export interface DiagnosticsPreview {
  logDays: number;
  logBytes: number;
  crashEventCount: number;
  dumps: DiagnosticsDumpPreview[];
  dumpBytes: number;
  /** Whether crash dumps are being recorded (false if disabled via environment variable) */
  crashReporterEnabled: boolean;
  suggestedFileName: string;
  whisperProbe?: import('./whisperProbe').WhisperProbeOptions;
}

export interface DiagnosticsExportRequest {
  /** Whether to include raw .dmp files (may contain memory fragments from the crash; excluded by default) */
  includeRawDumps: boolean;
}

export interface DiagnosticsExported {
  ok: true;
  filePath: string;
  bytes: number;
  rawDumps: number;
  /** Notes when a specific part fails to collect; the bundle is still generated */
  warnings: string[];
}

export interface DiagnosticsExportFailed {
  ok: false;
  /** User canceled in the save dialog */
  canceled?: boolean;
  error?: string;
}

export type DiagnosticsExportResult =
  | DiagnosticsExported
  | DiagnosticsExportFailed;

/** Renderer does not enable strict mode, so boolean-literal discriminated unions do not narrow automatically; use a type guard. */
export function isDiagnosticsExported(
  result: DiagnosticsExportResult,
): result is DiagnosticsExported {
  return result.ok === true;
}

export type PreviousRunEvidenceKind = 'dump' | 'in-flight' | 'event';

/**
 * Contents of the one-time notice shown to the user when the previous run exited abnormally and crash evidence was found.
 * Merely "not completing the exit flow" is not enough to trigger a notice (force-kill, installer shutdown, and power loss all cause that).
 */
export interface PreviousRunNotice {
  /** Approximate occurrence time (ms timestamp): timestamp of the latest evidence item */
  at: number;
  evidence: PreviousRunEvidenceKind[];
  /** Category, e.g. illegal-instruction, access-violation; omitted when no classifiable exception is found */
  kind?: string;
  /** Short label, e.g. ILLEGAL_INSTRUCTION */
  label?: string;
  /** Faulting module in the dump, e.g. addon.node */
  faultModule?: string;
  /** Engine and backend running at the time of the crash (from the in-flight marker or crash event context) */
  engine?: string;
  backend?: string;
  /** Acceleration backends automatically suppressed due to this crash (omitted if none were suppressed) */
  suppressed?: PreviousRunSuppressed[];
}

export interface PreviousRunSuppressed {
  /** family: entire precompiled acceleration bundle family (CPU instruction set unsupported); candidate: single backend */
  scope: 'family' | 'candidate';
  /** isa: CPU instruction set unsupported; crash: other crash */
  reason: 'isa' | 'crash';
  /** Candidate key, e.g. builtin:vulkan (without path) */
  key: string;
}

/** "Automatically suppressed backends" shown on the settings page. */
export interface SuppressedBackendInfo {
  scope: 'family' | 'candidate';
  key: string;
  reason: 'isa' | 'crash';
  /** strong: dump proved it crashed; weak: it was in use across consecutive abnormal exits */
  evidence: 'strong' | 'weak';
  since: number;
  detail?: string;
}
