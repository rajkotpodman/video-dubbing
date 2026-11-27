import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import { createHash } from 'crypto';
import { logMessage, store } from './storeManager';
import { resolveTempDir } from './storagePaths';

/**
 * Compute the MD5 hash of a string
 */
export function getMd5(str: string) {
  return createHash('md5').update(str).digest('hex');
}

/**
 * Convert an ffmpeg timemark (HH:MM:SS.xx / MM:SS / plain seconds) to seconds.
 * Used to compute progress from timemark and total duration when fluent-ffmpeg's progress.percent is unavailable.
 */
export function timemarkToSeconds(timemark: string | number): number {
  if (typeof timemark === 'number')
    return Number.isFinite(timemark) ? timemark : 0;
  if (!timemark) return 0;
  const parts = timemark.split(':').map((p) => parseFloat(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

/**
 * Get the temporary directory path.
 * Three-tier resolution (storagePaths.resolveTempDir): custom temp dir > unified storage dir/temp > system default.
 */
export function getTempDir() {
  const settings = store.get('settings');
  const resolved = resolveTempDir({
    useCustomTempDir: settings?.useCustomTempDir,
    customTempDir: settings?.customTempDir,
    storageRoot: settings?.storageRoot,
    systemTempDir: app.getPath('temp'),
  });

  // Fall back to the system default if creating a non-default directory fails (preserving existing custom temp dir failure semantics)
  if (resolved.source !== 'default' && !fs.existsSync(resolved.path)) {
    try {
      fs.mkdirSync(resolved.path, { recursive: true });
    } catch (error) {
      logMessage(
        `Failed to create temporary directory (${resolved.source}): ${error.message}, falling back to default temporary directory`,
        'error',
      );
      return path.join(app.getPath('temp'), 'whisper-subtitles');
    }
  }
  return resolved.path;
}

/**
 * Ensure the temporary directory exists
 */
export function ensureTempDir() {
  const tempDir = getTempDir();
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  return tempDir;
}

/**
 * Format SRT content
 */
export function subtitleTimeToSeconds(time?: string): number | null {
  if (!time) return null;
  const normalized = time.trim().replace(',', '.');
  const parts = normalized.split(':').map((part) => Number(part));
  if (!parts.length || parts.some((part) => Number.isNaN(part))) return null;

  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}

export function secondsToSubtitleTime(seconds: number) {
  const totalMilliseconds = Math.max(0, Math.round(seconds * 1000));
  const milliseconds = totalMilliseconds % 1000;
  const totalSeconds = Math.floor(totalMilliseconds / 1000);
  const displaySeconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(
    2,
    '0',
  )}:${String(displaySeconds).padStart(2, '0')},${String(milliseconds).padStart(
    3,
    '0',
  )}`;
}

function normalizeSrtTime(time: string) {
  return time.replace('.', ',');
}

export function formatSrtContent(subtitles: [string, string, string][]) {
  return subtitles
    .map((subtitle, index) => {
      const [startTime, endTime, text] = subtitle;
      // SRT format: sequence number + timecode + text + blank line
      return `${index + 1}\n${normalizeSrtTime(startTime)} --> ${normalizeSrtTime(endTime)}\n${text.trim()}\n`;
    })
    .join('\n');
}

/**
 * Create or clear a file
 */
export async function createOrClearFile(filePath: string): Promise<void> {
  try {
    await fs.promises.writeFile(filePath, '');
  } catch (error) {
    logMessage(`Failed to create/clear file: ${error.message}`, 'error');
    throw error;
  }
}

/**
 * Append content to a file
 */
export async function appendToFile(
  filePath: string,
  content: string,
): Promise<void> {
  try {
    await fs.promises.appendFile(filePath, content);
  } catch (error) {
    logMessage(`Failed to append to file: ${error.message}`, 'error');
    throw error;
  }
}

/**
 * Read file content and split by lines
 */
export async function readFileContent(filePath: string): Promise<string[]> {
  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    return content.split('\n');
  } catch (error) {
    logMessage(`Failed to read file: ${error.message}`, 'error');
    throw error;
  }
}

/**
 * Wrap a file object
 */
export function wrapFileObject(filePath: string) {
  let fileSize = 0;
  try {
    fileSize = fs.statSync(filePath).size;
  } catch {
    // Keep size as 0 when the file is unreadable; the renderer hides it
  }
  return {
    filePath,
    fileName: path.basename(filePath, path.extname(filePath)),
    fileNameWithoutExtension: path.basename(filePath),
    fileExtension: path.extname(filePath),
    directory: path.dirname(filePath),
    fileSize,
    uuid: Math.random().toString(36).substring(2),
  };
}
