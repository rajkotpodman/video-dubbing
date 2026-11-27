/**
 * Crash-loop circuit breaker: turns "which whisper acceleration package crashed last time" into "don't load it again this time".
 *
 * The whisper addon runs in the Electron main process, so once native code crashes (typically an illegal instruction due to missing AVX2 on the CPU),
 * the whole app exits abruptly; when the user reopens it and clicks transcribe again, it crashes the same way — without a circuit breaker, it's an infinite loop.
 *
 * Evidence is split into two tiers:
 *   Strong evidence: a native call was still in flight during the last abnormal exit (in-flight mark still present), and a new dump appeared after it started.
 *                    The crash is confirmed; suppress after 1 occurrence.
 *   Weak evidence:   only an in-flight mark with no dump (happens on force-kill, dump write failure, or OS kill).
 *                    Suppress only after 2 consecutive occurrences for the same candidate; any successful call in between resets the count.
 * When the dump summary is an illegal instruction (0xC000001D / SIGILL) and it's an x64 prebuilt acceleration package, suppress the entire prebuilt family together:
 * they share the same AVX2 baseline, so switching to vulkan or cuda will crash identically (verified on QEMU with real Linux addons).
 *
 * Suppression records carry a "fingerprint": addon file, CPU model, OS version, GPU & driver, app version — any change invalidates the record automatically,
 * so it will retry once after upgrading, switching machines, or updating drivers. Can also be reset manually in settings.
 *
 * Pure functions, no electron dependency: environment is passed in by the caller.
 */
import type { InFlightMark } from './runState';
import type { PreviousRunAssessment } from './previousRun';

export const WEAK_STRIKE_LIMIT = 2;

/**
 * A dump's mtime can be slightly earlier than the in-flight mark's start time: FAT / exFAT timestamp granularity is 2 seconds.
 * Leave this margin so a crash that happens too quickly isn't misclassified as "no dump".
 */
export const DUMP_CLOCK_SLACK_MS = 2000;

/** Suppression key for the prebuilt acceleration package family (on x64, both builtin and userData-downloaded CUDA / Vulkan belong to it). */
export const FAMILY_KEY = 'whisper-x64-prebuilt';

export type SuppressionScope = 'family' | 'candidate';
export type SuppressionReason = 'isa' | 'crash';
export type SuppressionEvidence = 'strong' | 'weak';

export interface AddonFileFingerprint {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Conditions under which a suppression record is invalidated. Omitted fields mean "not recorded, not compared";
 * gpu isn't available at startup (probing requires spawning an external command), so it is backfilled on first addon load — see adoptGpu.
 */
export interface BreakerFingerprint {
  cpuModel?: string;
  osRelease?: string;
  appVersion?: string;
  gpu?: string;
  addon?: AddonFileFingerprint;
}

export interface Suppression {
  scope: SuppressionScope;
  key: string;
  reason: SuppressionReason;
  evidence: SuppressionEvidence;
  since: number;
  fingerprint: BreakerFingerprint;
  /** Human-readable one-line summary of the crash that triggered suppression, e.g. illegal-instruction (ILLEGAL_INSTRUCTION 0xC000001D) */
  detail?: string;
}

export interface Strike {
  key: string;
  count: number;
  lastAt: number;
  fingerprint: BreakerFingerprint;
}

export interface BreakerTable {
  suppressions: Suppression[];
  strikes: Strike[];
}

export interface BreakerEnv {
  platform: string;
  arch: string;
  cpuModel?: string;
  osRelease?: string;
  appVersion?: string;
  /** GPU and driver; usually not yet known at startup */
  gpu?: string;
  /** Read file size and mtime; return null if the file does not exist */
  statFile(path: string): { size: number; mtimeMs: number } | null;
}

export function emptyBreaker(): BreakerTable {
  return { suppressions: [], strikes: [] };
}

/**
 * Stable candidate key: `source:backend[:variant]`, e.g. builtin:vulkan, userData:cuda:12.4.0, custom:custom.
 * Contains no file paths (paths may include usernames), so it is safe to include directly in diagnostic bundles and logs.
 */
export function candidateKey(
  source: string,
  backend: string,
  variant?: string | null,
): string {
  return [source, backend, variant && variant !== backend ? variant : null]
    .filter(Boolean)
    .join(':');
}

/** User-provided custom addons do not belong to the prebuilt family: their compile flags are unknown. */
export function isFamilyKey(key: string): boolean {
  return !key.startsWith('custom:');
}

/** Candidates whose fingerprint requires GPU info. */
export function usesGpu(key: string): boolean {
  return /:(vulkan|cuda)(:|$)/.test(key);
}

// ───────────────────────────── Parsing (state file may be corrupted) ─────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function parseFingerprint(value: unknown): BreakerFingerprint {
  if (!isRecord(value)) return {};
  const out: BreakerFingerprint = {};
  const cpuModel = str(value.cpuModel);
  const osRelease = str(value.osRelease);
  const appVersion = str(value.appVersion);
  const gpu = str(value.gpu);
  if (cpuModel) out.cpuModel = cpuModel;
  if (osRelease) out.osRelease = osRelease;
  if (appVersion) out.appVersion = appVersion;
  if (gpu) out.gpu = gpu;
  const addon = value.addon;
  if (
    isRecord(addon) &&
    typeof addon.path === 'string' &&
    typeof addon.size === 'number' &&
    typeof addon.mtimeMs === 'number'
  ) {
    out.addon = {
      path: addon.path,
      size: addon.size,
      mtimeMs: addon.mtimeMs,
    };
  }
  return out;
}

function parseSuppression(value: unknown): Suppression | null {
  if (!isRecord(value)) return null;
  const { scope, reason, evidence } = value;
  if (scope !== 'family' && scope !== 'candidate') return null;
  if (reason !== 'isa' && reason !== 'crash') return null;
  if (evidence !== 'strong' && evidence !== 'weak') return null;
  const key = str(value.key);
  if (!key || typeof value.since !== 'number') return null;
  const detail = str(value.detail);
  return {
    scope,
    key,
    reason,
    evidence,
    since: value.since,
    fingerprint: parseFingerprint(value.fingerprint),
    ...(detail ? { detail } : {}),
  };
}

function parseStrike(value: unknown): Strike | null {
  if (!isRecord(value)) return null;
  const key = str(value.key);
  if (!key) return null;
  if (typeof value.count !== 'number' || value.count < 1) return null;
  if (typeof value.lastAt !== 'number') return null;
  return {
    key,
    count: Math.floor(value.count),
    lastAt: value.lastAt,
    fingerprint: parseFingerprint(value.fingerprint),
  };
}

/** Lenient parsing: discard malformed entries, and treat the whole thing as an empty table if the top-level structure is invalid. */
export function parseBreaker(value: unknown): BreakerTable {
  if (!isRecord(value)) return emptyBreaker();
  const suppressions = Array.isArray(value.suppressions)
    ? value.suppressions
        .map(parseSuppression)
        .filter((s): s is Suppression => s !== null)
    : [];
  const strikes = Array.isArray(value.strikes)
    ? value.strikes.map(parseStrike).filter((s): s is Strike => s !== null)
    : [];
  return { suppressions, strikes };
}

// ───────────────────────────── Fingerprinting ─────────────────────────────

function sameOrUnrecorded<T>(stored: T | undefined, current: T | undefined) {
  return stored === undefined || stored === current;
}

/** Whether a recorded fingerprint still holds. Only compares fields present in the record; an unrecorded gpu is treated as "pending backfill", not a mismatch. */
export function fingerprintHolds(
  stored: BreakerFingerprint,
  env: BreakerEnv,
): boolean {
  if (!sameOrUnrecorded(stored.cpuModel, env.cpuModel)) return false;
  if (!sameOrUnrecorded(stored.osRelease, env.osRelease)) return false;
  if (!sameOrUnrecorded(stored.appVersion, env.appVersion)) return false;
  // gpu: if unrecorded at startup, adoptGpu fills it in; only a mismatch against a recorded value counts as a change.
  // If current gpu is still unknown (env.gpu omitted), don't invalidate — keep the record.
  if (stored.gpu !== undefined && env.gpu !== undefined) {
    if (stored.gpu !== env.gpu) return false;
  }
  if (stored.addon) {
    const stat = env.statFile(stored.addon.path);
    if (
      !stat ||
      stat.size !== stored.addon.size ||
      stat.mtimeMs !== stored.addon.mtimeMs
    ) {
      return false;
    }
  }
  return true;
}

function buildFingerprint(
  env: BreakerEnv,
  parts: {
    osRelease: boolean;
    appVersion: boolean;
    addonPath?: string;
  },
): BreakerFingerprint {
  const out: BreakerFingerprint = {};
  if (env.cpuModel) out.cpuModel = env.cpuModel;
  if (parts.osRelease && env.osRelease) out.osRelease = env.osRelease;
  if (parts.appVersion && env.appVersion) out.appVersion = env.appVersion;
  if (parts.addonPath) {
    const stat = env.statFile(parts.addonPath);
    if (stat) {
      out.addon = {
        path: parts.addonPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    }
  }
  return out;
}

export interface PruneResult {
  table: BreakerTable;
  /** Records invalidated due to fingerprint changes (for logging) */
  dropped: Array<{ kind: 'suppression' | 'strike'; key: string }>;
}

/** Remove suppressions and strike counts whose fingerprints no longer hold. */
export function pruneBreaker(
  table: BreakerTable,
  env: BreakerEnv,
): PruneResult {
  const dropped: PruneResult['dropped'] = [];
  const suppressions = table.suppressions.filter((s) => {
    const ok = fingerprintHolds(s.fingerprint, env);
    if (!ok) dropped.push({ kind: 'suppression', key: s.key });
    return ok;
  });
  const strikes = table.strikes.filter((s) => {
    const ok = fingerprintHolds(s.fingerprint, env);
    if (!ok) dropped.push({ kind: 'strike', key: s.key });
    return ok;
  });
  return { table: { suppressions, strikes }, dropped };
}

// ───────────────────────────── Query & Update ─────────────────────────────

/**
 * Whether a candidate is currently suppressed. Family-level suppression applies only to x64 prebuilt candidates.
 * Does not mutate the table; call pruneBreaker first to drop stale records.
 */
export function findSuppression(
  table: BreakerTable,
  key: string,
  env: Pick<BreakerEnv, 'arch'>,
): Suppression | null {
  if (env.arch === 'x64' && isFamilyKey(key)) {
    const family = table.suppressions.find(
      (s) => s.scope === 'family' && s.key === FAMILY_KEY,
    );
    if (family) return family;
  }
  return (
    table.suppressions.find((s) => s.scope === 'candidate' && s.key === key) ??
    null
  );
}

/** A native call succeeded: reset the weak-evidence strike count for this candidate. */
export function recordSuccess(table: BreakerTable, key: string): BreakerTable {
  if (!table.strikes.some((s) => s.key === key)) return table;
  return {
    ...table,
    strikes: table.strikes.filter((s) => s.key !== key),
  };
}

/**
 * Backfill GPU fingerprints that weren't known at startup (only fills missing ones, and only for candidates that use the GPU).
 * Returns the exact same object reference if nothing changed, so the caller can decide whether to persist to disk.
 */
export function adoptGpu(table: BreakerTable, gpu: string): BreakerTable {
  let changed = false;
  const fill = <T extends { key: string; fingerprint: BreakerFingerprint }>(
    item: T,
  ): T => {
    if (!usesGpu(item.key) || item.fingerprint.gpu !== undefined) return item;
    changed = true;
    return { ...item, fingerprint: { ...item.fingerprint, gpu } };
  };
  const next: BreakerTable = {
    suppressions: table.suppressions.map(fill),
    strikes: table.strikes.map(fill),
  };
  return changed ? next : table;
}

// ───────────────────────────── Reconciliation: previous evidence -> suppressions ─────────────────────────────

export type BreakerChange =
  | { kind: 'suppressed'; suppression: Suppression }
  | { kind: 'strike'; key: string; count: number }
  | { kind: 'dropped'; what: 'suppression' | 'strike'; key: string };

export interface ReconcileResult {
  table: BreakerTable;
  changes: BreakerChange[];
}

function upsertSuppression(
  table: BreakerTable,
  next: Suppression,
): BreakerTable {
  const rest = table.suppressions.filter(
    (s) => !(s.scope === next.scope && s.key === next.key),
  );
  return { ...table, suppressions: [...rest, next] };
}

function isWhisperMark(
  mark: InFlightMark,
): mark is InFlightMark & { candidateKey: string } {
  return mark.engine.startsWith('whisper') && !!mark.candidateKey;
}

/**
 * Merge evidence from the previous run into the suppression table at startup.
 * Only processes "abnormal exit" runs: marks left behind on a clean exit are meaningless (a native thread was simply still running at exit).
 */
export function reconcileBreaker(
  table: BreakerTable,
  assessment: Pick<PreviousRunAssessment, 'status' | 'inFlight' | 'newDumps'>,
  env: BreakerEnv,
  now: number,
): ReconcileResult {
  const pruned = pruneBreaker(table, env);
  let current = pruned.table;
  const changes: BreakerChange[] = pruned.dropped.map((d) => ({
    kind: 'dropped' as const,
    what: d.kind,
    key: d.key,
  }));
  if (assessment.status !== 'abnormal') return { table: current, changes };

  for (const mark of assessment.inFlight.filter(isWhisperMark)) {
    const key = mark.candidateKey;
    // Only dumps created after this crash count: dumps prior to the in-flight mark are from earlier events
    const dumps = assessment.newDumps.filter(
      (d) => d.mtimeMs >= mark.startedAt - DUMP_CLOCK_SLACK_MS,
    );
    const strong = dumps.length > 0;
    const isa = dumps.find((d) => d.classification?.isIsa)?.classification;
    const crashed = dumps.find(
      (d) => d.classification?.isCrash,
    )?.classification;
    const detailOf = (c: typeof isa) =>
      c
        ? `${c.kind} (${[c.label, c.code].filter(Boolean).join(' ')})`
        : undefined;

    // This candidate is already suppressed (e.g., via its family): do not record again
    if (findSuppression(current, key, env)) continue;

    if (strong) {
      const familyIsa = !!isa && env.arch === 'x64' && isFamilyKey(key);
      const suppression: Suppression = familyIsa
        ? {
            scope: 'family',
            key: FAMILY_KEY,
            reason: 'isa',
            evidence: 'strong',
            since: now,
            fingerprint: buildFingerprint(env, {
              osRelease: false,
              appVersion: true,
              addonPath: mark.candidatePath,
            }),
            detail: detailOf(isa),
          }
        : {
            scope: 'candidate',
            key,
            reason: isa ? 'isa' : 'crash',
            evidence: 'strong',
            since: now,
            fingerprint: buildFingerprint(env, {
              osRelease: true,
              appVersion: false,
              addonPath: mark.candidatePath,
            }),
            detail: detailOf(isa ?? crashed),
          };
      if (!suppression.detail) delete suppression.detail;
      current = upsertSuppression(
        { ...current, strikes: current.strikes.filter((s) => s.key !== key) },
        suppression,
      );
      changes.push({ kind: 'suppressed', suppression });
      continue;
    }

    // Weak evidence: suppress only once the same candidate reaches the strike threshold
    const fingerprint = buildFingerprint(env, {
      osRelease: true,
      appVersion: false,
      addonPath: mark.candidatePath,
    });
    const previousStrike = current.strikes.find((s) => s.key === key);
    const count = (previousStrike?.count ?? 0) + 1;
    const others = current.strikes.filter((s) => s.key !== key);
    if (count >= WEAK_STRIKE_LIMIT) {
      const suppression: Suppression = {
        scope: 'candidate',
        key,
        reason: 'crash',
        evidence: 'weak',
        since: now,
        fingerprint,
      };
      current = upsertSuppression({ ...current, strikes: others }, suppression);
      changes.push({ kind: 'suppressed', suppression });
    } else {
      current = {
        ...current,
        strikes: [...others, { key, count, lastAt: now, fingerprint }],
      };
      changes.push({ kind: 'strike', key, count });
    }
  }
  return { table: current, changes };
}

/** Format a reconciliation change as a single line for the application log. */
export function describeBreakerChange(change: BreakerChange): {
  level: 'info' | 'warning';
  message: string;
} {
  switch (change.kind) {
    case 'suppressed': {
      const { suppression: s } = change;
      const what =
        s.scope === 'family'
          ? 'all prebuilt x64 whisper addons'
          : `whisper candidate ${s.key}`;
      return {
        level: 'warning',
        message: `Crash breaker: ${what} suppressed (${s.evidence} evidence, ${s.reason})${s.detail ? `: ${s.detail}` : ''}`,
      };
    }
    case 'strike':
      return {
        level: 'info',
        message: `Crash breaker: ${change.key} was running when the previous run ended abnormally (${change.count} of ${WEAK_STRIKE_LIMIT} before it is suppressed)`,
      };
    case 'dropped':
      return {
        level: 'info',
        message: `Crash breaker: ${change.what} for ${change.key} cleared because the environment changed`,
      };
  }
}
