/**
 * Managed storage location and lifecycle for proofreading sidecars.
 *
 * Newly generated sidecars are written to the host-injected managed directory
 * (app side = userData/proofread-data) instead of scattering in .smartsub-proofread/
 * next to user videos. When not injected by the host, it falls back to the legacy
 * neighbor directory so scripts and unit tests need no changes; existing sidecars
 * continue to be read and written via their recorded absolute paths without migration.
 *
 * When deleting work items, only sidecars inside the managed directory that are no
 * longer referenced by any work item are reclaimed; files in legacy neighbor
 * directories and paths outside the managed directory are never touched.
 *
 * Zero Electron dependencies: shared by the pure-Node dubbing script (speakerMetadata)
 * and unit tests.
 */

import fs from 'fs';
import path from 'path';
import type { WorkItem } from '../../types/workItem';

/** Legacy directory beside the video folder where sidecars were stored; existing files remain there and are not automatically cleaned up. */
export const LEGACY_PROOFREAD_DIR = '.smartsub-proofread';

/** Subset of path APIs used for path checks; pass path.win32 / path.posix to validate against another platform's rules. */
export type PathApi = Pick<
  typeof path,
  'resolve' | 'relative' | 'isAbsolute' | 'extname' | 'sep'
>;

let managedRoot: string | undefined;

/**
 * Inject the host-managed directory (called at app startup with userData/proofread-data).
 * Pass undefined to reset to the uninjected state for unit test isolation.
 */
export function setProofreadDataRoot(dir: string | undefined): void {
  managedRoot = dir ? path.resolve(dir) : undefined;
}

/** Current managed directory; undefined when not injected by the host, in which case sidecars fall back to the legacy directory beside the video. */
export function getProofreadDataRoot(): string | undefined {
  return managedRoot;
}

/**
 * Validate a sidecar path pending deletion; returns the normalized absolute path if valid, otherwise null.
 *
 * Only accepts .json files placed directly under the managed directory: the root
 * directory itself, files in subdirectories, paths escaping via `..`, other drive
 * letters, and relative paths are all rejected. Subdirectories are disallowed to
 * prevent escaping the managed directory via directory symlinks. Comparison uses
 * pathApi.relative, which Node handles case-insensitively on Windows.
 */
function resolveManagedPath(
  filePath: unknown,
  root: string | undefined,
  pathApi: PathApi,
): string | null {
  if (!root || typeof filePath !== 'string' || !filePath) return null;
  if (!pathApi.isAbsolute(filePath)) return null;
  if (pathApi.extname(filePath).toLowerCase() !== '.json') return null;
  const resolved = pathApi.resolve(filePath);
  const relative = pathApi.relative(pathApi.resolve(root), resolved);
  if (
    !relative ||
    relative === '..' ||
    relative.includes(pathApi.sep) ||
    pathApi.isAbsolute(relative)
  ) {
    return null;
  }
  return resolved;
}

/**
 * Whether a path is inside the managed directory and eligible for reclamation.
 * Uses the host-injected managed directory when root is omitted.
 */
export function isManagedProofreadPath(
  filePath: string,
  root: string | undefined = getProofreadDataRoot(),
  pathApi: PathApi = path,
): boolean {
  return resolveManagedPath(filePath, root, pathApi) !== null;
}

function sidecarPathsOf(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    const value = (file as { proofreadDataFile?: unknown } | null)
      ?.proofreadDataFile;
    return typeof value === 'string' && value ? [value] : [];
  });
}

/**
 * All sidecar paths still referenced by a work item: task file, proofreading batch
 * entries, task draft manuscript, and the copy recorded in the dubbing work item
 * snapshot. Missing fields or malformed shapes are treated as empty without throwing.
 */
export function collectProofreadDataFiles(item: WorkItem): string[] {
  const snapshot = item?.configSnapshot?.proofreadDataFile;
  return [
    ...(item.historicalProofreadFiles || []),
    ...sidecarPathsOf(item?.pipelineFiles),
    ...sidecarPathsOf(item?.proofreadEntries),
    ...sidecarPathsOf(item?.taskDraft?.manuscripts),
    ...(typeof snapshot === 'string' && snapshot ? [snapshot] : []),
  ];
}

/** Key used to check whether two paths refer to the same file; case-insensitive, preferring false positives (keep) over accidental deletion. */
function sameFileKey(filePath: string, pathApi: PathApi): string {
  try {
    return pathApi.resolve(filePath).toLowerCase();
  } catch {
    return filePath.toLowerCase();
  }
}

export interface ProofreadDataPathOptions {
  /** Managed directory; uses the host-injected one if omitted. */
  root?: string;
  pathApi?: PathApi;
}

/**
 * Determine which managed sidecars can be reclaimed after deleting `deleting`:
 * those referenced by them, inside the managed directory, and no longer referenced
 * by any `remaining` work item.
 */
export function planManagedDeletion(
  deleting: readonly WorkItem[],
  remaining: readonly WorkItem[],
  options: ProofreadDataPathOptions = {},
): string[] {
  const root = options.root ?? getProofreadDataRoot();
  const pathApi = options.pathApi ?? path;
  if (!root) return [];
  const stillUsed = new Set(
    remaining
      .flatMap(collectProofreadDataFiles)
      .map((file) => sameFileKey(file, pathApi)),
  );
  const planned = new Map<string, string>();
  for (const item of deleting) {
    for (const file of collectProofreadDataFiles(item)) {
      const target = resolveManagedPath(file, root, pathApi);
      if (!target) continue;
      const key = sameFileKey(target, pathApi);
      if (!stillUsed.has(key)) planned.set(key, target);
    }
  }
  return [...planned.values()];
}

export interface RemoveProofreadDataOptions extends ProofreadDataPathOptions {
  /** Callback invoked on deletion failure (reports only, never throws); this module does not depend on a logger implementation. */
  onError?: (message: string) => void;
}

/**
 * Delete sidecars and return the paths actually removed. Re-validates every path:
 * must be inside the managed directory and lstat as a regular file (symlinks and
 * directories are never touched). Already-missing files are silently skipped; other
 * failures are only reported via onError without affecting remaining files or throwing.
 */
export function removeManagedProofreadData(
  files: readonly string[],
  options: RemoveProofreadDataOptions = {},
): string[] {
  const root = options.root ?? getProofreadDataRoot();
  const pathApi = options.pathApi ?? path;
  const removed: string[] = [];
  for (const file of files) {
    const target = resolveManagedPath(file, root, pathApi);
    if (!target) continue;
    try {
      if (!fs.lstatSync(target).isFile()) continue;
      fs.unlinkSync(target);
      removed.push(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      options.onError?.(
        `proofread data: could not remove ${target}: ${String(error)}`,
      );
    }
  }
  return removed;
}
