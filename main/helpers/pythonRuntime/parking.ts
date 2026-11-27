import type { PyEngineId, PyEngineVariant } from '../../../types/engine';

/**
 * Pure decision logic for parked runtimes.
 *
 * Background: cpu / cuda variants are installed into the same current directory (userData/py-engines/<engineId>).
 * If switching variants deleted the old runtime, switching back would require re-downloading the full package
 * (CPU ~210MB / GPU ~1.4GB).
 * Solution: when switching, rename and park the old runtime in a .parked/ slot so switching back only needs
 * an instant directory swap.
 *
 * Invariant: any engine has at most one parked slot (always the opposite of the currently installed variant) —
 * installing variant X always cleans up any stale parked[X], and parking only occurs when prev != X.
 *
 * This module has no electron/fs dependencies for easy unit testing; see paths.ts for path resolution.
 */

/** Parked slot directory name (relative to .parked/ root): <engineId>-<variant>, e.g. faster-whisper-cpu */
export function getParkedSlotName(
  engineId: PyEngineId,
  variant: PyEngineVariant,
): string {
  return `${engineId}-${variant}`;
}

/**
 * How to handle the old runtime backup after a successful install:
 * - Variant switch (prev != newly installed) and old runtime is intact -> park for instant switch-back;
 * - Same-variant upgrade/repair, or old runtime is corrupted -> delete (parking is pointless).
 */
export function planPreviousRuntimeDisposal(opts: {
  previousVariant: PyEngineVariant;
  installedVariant: PyEngineVariant;
  previousIntact: boolean;
}): 'park' | 'discard' {
  if (!opts.previousIntact) return 'discard';
  return opts.previousVariant === opts.installedVariant ? 'discard' : 'park';
}

/**
 * Whether the conditions for "download-free instant switch" are met: the target variant has an intact
 * parked copy, and target != currently installed variant (a download request for the same variant means
 * repair/upgrade and must perform an actual download).
 * Passing installedVariant = null means no intact runtime is currently installed (not installed/corrupted) —
 * in that case, an intact parked copy may also be activated directly to save a full download.
 */
export function canFastSwitchVariant(opts: {
  targetVariant: PyEngineVariant;
  installedVariant: PyEngineVariant | null;
  parkedTargetIntact: boolean;
}): boolean {
  return (
    opts.parkedTargetIntact && opts.installedVariant !== opts.targetVariant
  );
}
