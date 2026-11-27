/**
 * Broadcast-standard frame rate and zero-drift conversion definitions (shared types and constants for Main and Renderer).
 *
 * Eliminates millisecond-level timeline drift on NTSC frame rates such as 23.976 fps caused by simple floating-point approximations (e.g., 24/25 = 0.96).
 * For a 1-hour 23.976 fps video, using 24/25 accumulates ~3.45 seconds of drift; using the exact 24000/1001 rational ratio produces 0 ms drift.
 */

/** NTSC 23.976 (24000 / 1001) */
export const FPS_23_976 = 24000 / 1001;

/** NTSC 29.97 (30000 / 1001) */
export const FPS_29_97 = 30000 / 1001;

/** NTSC 59.94 (60000 / 1001) */
export const FPS_59_94 = 60000 / 1001;

/** Cinema standard 24 fps */
export const FPS_24 = 24;

/** PAL television standard 25 fps */
export const FPS_25 = 25;

/** 30 fps */
export const FPS_30 = 30;

/** 60 fps */
export const FPS_60 = 60;

export interface FramerateRatioPreset {
  label: string;
  description?: string;
  ratio: number;
  fraction: { numerator: number; denominator: number };
}

/**
 * Standard frame rate scaling ratio presets (exact lossless fractions)
 * scaleRatio = targetDuration / sourceDuration = sourceFps / targetFps
 * When converting video from 23.976 to 25 fps, playback speeds up, so subtitle timestamps must be multiplied by (24000/1001) / 25 = 960 / 1001.
 */
export const FRAMERATE_RATIO_PRESETS: readonly FramerateRatioPreset[] = [
  {
    label: '23.976 → 25 fps',
    description: 'NTSC 23.976 fps to PAL 25 fps (960 / 1001)',
    ratio: 960 / 1001, // (24000 / 1001) / 25
    fraction: { numerator: 960, denominator: 1001 },
  },
  {
    label: '25 → 23.976 fps',
    description: 'PAL 25 fps to NTSC 23.976 fps (1001 / 960)',
    ratio: 1001 / 960, // 25 / (24000 / 1001)
    fraction: { numerator: 1001, denominator: 960 },
  },
  {
    label: '24 → 23.976 fps',
    description: 'Standard 24 fps to 23.976 fps (1001 / 1000)',
    ratio: 1001 / 1000,
    fraction: { numerator: 1001, denominator: 1000 },
  },
  {
    label: '23.976 → 24 fps',
    description: '23.976 fps to standard 24 fps (1000 / 1001)',
    ratio: 1000 / 1001,
    fraction: { numerator: 1000, denominator: 1001 },
  },
  {
    label: '29.97 → 25 fps',
    description: 'NTSC 29.97 fps to PAL 25 fps (1200 / 1001)',
    ratio: 1200 / 1001, // (30000 / 1001) / 25
    fraction: { numerator: 1200, denominator: 1001 },
  },
  {
    label: '59.94 → 60 fps',
    ratio: 1000 / 1001,
    fraction: { numerator: 1000, denominator: 1001 },
  },
  {
    label: 'Reset 1.0',
    description: 'Reset to original ratio',
    ratio: 1.0,
    fraction: { numerator: 1, denominator: 1 },
  },
] as const;

/** Scale each original timestamp independently; round once at the file's ms boundary. */
export function scaleTimestampMs(
  ms: number,
  fraction: { numerator: number; denominator: number },
): number {
  const { numerator, denominator } = fraction;
  if (
    !Number.isSafeInteger(ms) ||
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    throw new Error('Invalid rational timestamp or frame rate');
  }
  const product = BigInt(ms) * BigInt(numerator);
  const divisor = BigInt(denominator);
  const positive = product >= BigInt(0);
  const magnitude = positive ? product : -product;
  const rounded = (magnitude * BigInt(2) + divisor) / (divisor * BigInt(2));
  const result = Number(positive ? rounded : -rounded);
  if (!Number.isSafeInteger(result))
    throw new Error('Timestamp exceeds integer precision');
  return result;
}
