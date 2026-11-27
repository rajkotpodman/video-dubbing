/**
 * Word-level timeline sidecar reader/writer (openspec: add-ai-subtitle-refine D6).
 *
 * Stored at `<tempAudioFile>.words.json` in the same directory as the extracted audio
 * (unified temp directory), cleaned up alongside temp files without polluting the user output
 * directory. The filename is bound to the media via md5 so task retries can reuse it directly
 * (re-running refine without re-transcribing when the sidecar exists).
 *
 * Both reads and writes are non-fatal: failures are only logged, and the refine stage
 * automatically falls back to approximate mode for missing or corrupted sidecars.
 */

import fs from 'fs';
import path from 'node:path';
import { getTaskContext } from './taskContext';
import { logMessage } from './storeManager';
import type { RefineWord, WordTimelineSidecar } from './subtitleRefine/types';

export function wordTimelineSidecarPath(tempAudioFile: string): string {
  const directory = getTaskContext()?.stageOutputDirectory;
  return directory
    ? path.join(directory, 'audio.words.json')
    : `${tempAudioFile}.words.json`;
}

/** Write sidecar; returns path on success, or undefined on failure/empty input (caller sets file field accordingly). */
export function writeWordTimelineSidecar(
  tempAudioFile: string | undefined,
  engine: string,
  words: RefineWord[],
): string | undefined {
  if (!tempAudioFile || !Array.isArray(words) || words.length === 0) {
    return undefined;
  }
  const sidecarPath = wordTimelineSidecarPath(tempAudioFile);
  try {
    const payload: WordTimelineSidecar = { version: 1, engine, words };
    fs.writeFileSync(sidecarPath, JSON.stringify(payload));
    return sidecarPath;
  } catch (error) {
    logMessage(
      `word timeline sidecar write failed (non-fatal): ${
        error instanceof Error ? error.message : String(error)
      }`,
      'warning',
    );
    return undefined;
  }
}

/** Read and validate sidecar; returns null if missing, corrupted, or version-mismatched (caller falls back to approximate mode). */
export function readWordTimelineSidecar(
  sidecarPath: string | undefined,
): WordTimelineSidecar | null {
  if (!sidecarPath) return null;
  try {
    if (!fs.existsSync(sidecarPath)) return null;
    const parsed = JSON.parse(
      fs.readFileSync(sidecarPath, 'utf8'),
    ) as Partial<WordTimelineSidecar> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.words) ||
      parsed.words.length === 0
    ) {
      return null;
    }
    return parsed as WordTimelineSidecar;
  } catch (error) {
    logMessage(
      `word timeline sidecar read failed (non-fatal): ${
        error instanceof Error ? error.message : String(error)
      }`,
      'warning',
    );
    return null;
  }
}
