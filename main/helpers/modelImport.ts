import fs from 'fs';
import path from 'path';

/**
 * Pure logic for model paths and local import (depends only on fs/path, no Electron),
 * enabling unit testing under Node via test:engines.
 * Path override resolution, folder layout validation, and CT2 import constants are centralized here.
 */

/**
 * Resolve the model root directory: user override (non-empty string) takes priority;
 * otherwise fall back to the default path.
 * Empty strings, whitespace-only strings, and undefined are treated as unset.
 */
export function resolveOverridePath(
  override: string | undefined | null,
  fallback: string,
): string {
  const trimmed = typeof override === 'string' ? override.trim() : '';
  return trimmed.length > 0 ? trimmed : fallback;
}

export interface LayoutCheckResult {
  ok: boolean;
  missing: string[];
}

export interface ModelFileSizeExpectation {
  path: string;
  size: number;
}

/**
 * Validate whether the source directory contains all required files for a model.
 * requiredFiles supports nested relative paths (e.g., `tokenizer/vocab.json`). Each entry
 * must be a non-symlink regular file with size > 0 to avoid mistaking partial downloads,
 * empty placeholder files, or directories for valid models.
 */
export function validateModelLayout(
  srcDir: string,
  requiredFiles: readonly string[],
): LayoutCheckResult {
  const missing = requiredFiles.filter((rel) => {
    try {
      const stat = fs.lstatSync(path.join(srcDir, rel));
      return !stat.isFile() || stat.size <= 0;
    } catch {
      return true;
    }
  });
  return { ok: missing.length === 0, missing };
}

/**
 * Require exact byte sizes on top of general non-empty file validation.
 * Used when the same layout corresponds to multiple model variants, preventing a smaller
 * model from being imported into a larger model slot.
 */
export function validateModelLayoutWithSizes(
  srcDir: string,
  expectedFiles: readonly ModelFileSizeExpectation[],
): LayoutCheckResult {
  const missing = expectedFiles
    .filter(({ path: rel, size }) => {
      try {
        const stat = fs.lstatSync(path.join(srcDir, rel));
        return !stat.isFile() || stat.size !== size;
      } catch {
        return true;
      }
    })
    .map(({ path: rel }) => rel);
  return { ok: missing.length === 0, missing };
}

/**
 * Relative subpath for the sherpa shared VAD (silero) bundled with the app (relative to
 * the extraResources root). Shared by all local sherpa ASR engines and decoupled from each
 * engine's customizable model root directory.
 */
export const SHERPA_VAD_SUBPATH = path.join('sherpa', 'vad', 'silero_vad.onnx');

/** Build the absolute path to the bundled silero VAD from the extraResources root (pure function for unit testing). */
export function resolveBundledVadPath(extraResourcesRoot: string): string {
  return path.join(extraResourcesRoot, SHERPA_VAD_SUBPATH);
}

/** Bundled gtcrn denoising model (optional local denoising for reference audio cloning). */
export const SHERPA_DENOISE_SUBPATH = path.join(
  'sherpa',
  'denoise',
  'gtcrn_simple.onnx',
);

export function resolveBundledDenoisePath(extraResourcesRoot: string): string {
  return path.join(extraResourcesRoot, SHERPA_DENOISE_SUBPATH);
}

/**
 * Minimum required file set for CT2 (faster-whisper) model import (model weights + config).
 * Vocabulary is one of two choices (see CT2_VOCABULARY_FILES) and is not in this list.
 */
export const CT2_REQUIRED_FILES: string[] = ['model.bin', 'config.json'];

/**
 * When loading the Whisper vocabulary, CTranslate2 tries vocabulary.json then vocabulary.txt
 * in order; either one being readable suffices, and it only throws
 * "Cannot load the vocabulary from the model directory" if both fail to open.
 * Bundled models include one or the other (tiny/base/small/medium use .txt, others use .json),
 * so only one is required.
 */
export const CT2_VOCABULARY_FILES: string[] = [
  'vocabulary.json',
  'vocabulary.txt',
];

/** Config arrays directly iterated by CTranslate2 during Whisper transcription. */
export const CT2_REQUIRED_CONFIG_ARRAYS: string[] = [
  'lang_ids',
  'suppress_ids',
  'suppress_ids_begin',
];

/** Synthetic snapshot revision name where imported CT2 models are placed so resolveCt2ModelSnapshotDir matches them. */
export const CT2_IMPORT_SNAPSHOT_REV = 'imported';

export interface Ct2SnapshotValidation {
  ok: boolean;
  issues: string[];
}

export interface Ct2SnapshotInspection extends Ct2SnapshotValidation {
  snapshotDir: string | null;
  incompleteSnapshotDir: string | null;
}

/**
 * Validate the minimal loadability conditions for a faster-whisper/CT2 snapshot.
 * In addition to required files existing, files must be non-empty, config.json must be a JSON
 * object, and at least one non-empty vocabulary file (CT2_VOCABULARY_FILES) must exist,
 * preventing low-level CTranslate2 exceptions (JSON parse failures,
 * "Cannot load the vocabulary from the model directory") from surfacing during transcription.
 * Files are checked via statSync, which follows symlinks: valid links into blobs/ inside
 * the HuggingFace cache count as valid, while dangling links do not.
 */
export function validateCt2ModelSnapshot(
  snapshotDir: string,
): Ct2SnapshotValidation {
  const issues: string[] = [];

  for (const rel of CT2_REQUIRED_FILES) {
    const filePath = path.join(snapshotDir, rel);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) issues.push(`${rel} is empty`);
    } catch {
      issues.push(`${rel} is missing`);
    }
  }

  const hasVocabulary = CT2_VOCABULARY_FILES.some((rel) => {
    try {
      const stat = fs.statSync(path.join(snapshotDir, rel));
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  });
  if (!hasVocabulary) {
    issues.push(`${CT2_VOCABULARY_FILES.join(' or ')} is missing or empty`);
  }

  const configPath = path.join(snapshotDir, 'config.json');
  if (!issues.some((issue) => issue.startsWith('config.json'))) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        issues.push('config.json is invalid');
      } else {
        for (const key of CT2_REQUIRED_CONFIG_ARRAYS) {
          if (!Array.isArray((config as Record<string, unknown>)[key])) {
            issues.push(`config.json.${key} is missing or invalid`);
          }
        }
      }
    } catch {
      issues.push('config.json is invalid');
    }
  }

  return { ok: issues.length === 0, issues };
}

/** Return the first complete snapshot in a snapshots directory, preserving diagnostics for the first incomplete snapshot if none are complete. */
export function inspectCt2SnapshotRoot(
  snapshotRoot: string,
): Ct2SnapshotInspection {
  if (!fs.existsSync(snapshotRoot)) {
    return {
      ok: false,
      snapshotDir: null,
      incompleteSnapshotDir: null,
      issues: [],
    };
  }

  let firstIncomplete: Ct2SnapshotInspection | null = null;
  const revisions = fs
    .readdirSync(snapshotRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const revision of revisions) {
    const snapshotDir = path.join(snapshotRoot, revision.name);
    const validation = validateCt2ModelSnapshot(snapshotDir);
    if (validation.ok) {
      return {
        ...validation,
        snapshotDir,
        incompleteSnapshotDir: null,
      };
    }
    if (!firstIncomplete) {
      firstIncomplete = {
        ...validation,
        snapshotDir: null,
        incompleteSnapshotDir: snapshotDir,
      };
    }
  }

  return (
    firstIncomplete || {
      ok: false,
      snapshotDir: null,
      incompleteSnapshotDir: null,
      issues: [],
    }
  );
}
