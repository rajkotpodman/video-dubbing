/**
 * The "crashBreaker" section of addon.json in diagnostic bundles: which backends are disabled, why,
 * and how the previous run ended. Pure function with no electron dependency for easy unit testing.
 *
 * Only pick serializable fields useful for troubleshooting: dump summaries contain BigInt and other
 * non-JSON-serializable values that would cause the entire addon.json section collection to fail.
 */
import type { PreviousRunAssessment } from './previousRun';
import type { BreakerSnapshot } from './nativeGuard';

export interface CrashSnapshot {
  crashBreaker: {
    enabled: boolean;
    suppressions: BreakerSnapshot['suppressions'];
    strikes: BreakerSnapshot['strikes'];
  };
  previousRun: {
    status: PreviousRunAssessment['status'];
    evidence: PreviousRunAssessment['evidence'];
    inFlight: PreviousRunAssessment['inFlight'];
    newDumps: Array<{
      name: string;
      mtimeMs: number;
      exception: string | null;
      faultModule: string | null;
      kind: string | null;
    }>;
  } | null;
}

export function buildCrashSnapshot(
  breaker: BreakerSnapshot,
  previous: PreviousRunAssessment | null,
): CrashSnapshot {
  return {
    crashBreaker: {
      enabled: breaker.enabled,
      suppressions: breaker.suppressions,
      strikes: breaker.strikes,
    },
    previousRun: previous && {
      status: previous.status,
      evidence: previous.evidence,
      inFlight: previous.inFlight,
      newDumps: previous.newDumps.map((dump) => ({
        name: dump.name,
        mtimeMs: dump.mtimeMs,
        exception: dump.summary?.exception?.name ?? null,
        faultModule: dump.summary?.faultModule?.name ?? null,
        kind: dump.classification?.kind ?? null,
      })),
    },
  };
}
