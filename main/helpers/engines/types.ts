import type { ActivityObserver } from '../../../types/taskActivity';
import type {
  TranscriptionEngine,
  EngineStatus,
  PyEngineId,
} from '../../../types/engine';
import type { IpcMainInvokeEvent } from 'electron';
import type { IFiles } from '../../../types';
import type { TranscriptionDiagnostics } from '../missedSpeechWarning';

export interface TranscribeContext {
  onActivity?: ActivityObserver;
  event: IpcMainInvokeEvent;
  file: IFiles;
  formData: Record<string, unknown>;
  /** Abort signal injected from the task context by the router; engines use it to cancel transcription. */
  signal?: AbortSignal;
  onDiagnostics?: (diagnostics: TranscriptionDiagnostics) => void;
}

export interface TranscriptionEngineAdapter {
  id: TranscriptionEngine;
  displayName: string;
  requiresRuntime: boolean;
  /** Python 3-layer architecture engine ID corresponding to the runtime engine (for warmup/sidecar switching); omit for non-Python engines. */
  pyEngineId?: PyEngineId;
  isAvailable(): Promise<EngineStatus>;
  transcribe(ctx: TranscribeContext): Promise<string>;
  /** Cancel an in-progress transcription. builtin=native signal abort (no-op), faster=sidecar cancel, localCli=kill child. */
  cancelActive(): void;
  /**
   * Optional batch prewarm (called after ensureStarted succeeds): moves cold-start costs like model loading
   * off the critical path of the first file, running in parallel with audio extraction. Must be non-fatal (log on failure, do not block tasks).
   */
  prewarm?(formData: Record<string, unknown>): void;
}
