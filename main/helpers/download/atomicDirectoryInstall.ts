import * as fs from 'fs';
import * as path from 'path';

export interface AtomicDirectoryInstallOptions {
  stagedDir: string;
  destDir: string;
  backupDir: string;
  onCleanupWarning?: (message: string) => void;
}

/**
 * Commits a verified staging directory under the same parent directory as the final model directory.
 *
 * Any existing directory is renamed to backup first; if committing the new directory fails, the old
 * directory is restored. After a successful commit, the new directory is kept even if backup cleanup
 * fails, reporting only a warning so a successful install is not misreported as a failure.
 */
export async function commitStagedDirectory(
  options: AtomicDirectoryInstallOptions,
): Promise<void> {
  const { stagedDir, destDir, backupDir, onCleanupWarning } = options;
  if (path.dirname(stagedDir) !== path.dirname(destDir)) {
    throw new Error('staged and destination directories must share a parent');
  }
  if (path.dirname(backupDir) !== path.dirname(destDir)) {
    throw new Error('backup and destination directories must share a parent');
  }

  await fs.promises.rm(backupDir, { recursive: true, force: true });
  const hadExisting = fs.existsSync(destDir);
  if (hadExisting) {
    await fs.promises.rename(destDir, backupDir);
  }

  try {
    await fs.promises.rename(stagedDir, destDir);
  } catch (error) {
    if (hadExisting && fs.existsSync(backupDir)) {
      await fs.promises.rm(destDir, { recursive: true, force: true });
      await fs.promises.rename(backupDir, destDir);
    }
    throw error;
  }

  if (hadExisting) {
    try {
      await fs.promises.rm(backupDir, { recursive: true, force: true });
    } catch (error) {
      onCleanupWarning?.(
        `failed to remove model backup ${backupDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
