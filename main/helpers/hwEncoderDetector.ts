/**
 * Runtime hardware encoder probing (for subtitle burn-in hardware acceleration)
 *
 * Probes real capability via trial encoding of a black frame with target quality args, rather than merely inspecting ffmpeg's encoder list
 * (Windows builds always list all three hardware encoders; actual usability depends on GPU + driver)
 * or sniffing platform/CPU architecture (unreliable on Intel Mac / Rosetta, etc.).
 * Results are cached per process session without persistence (avoiding stale cache after GPU or driver upgrades).
 */

import ffmpegStatic from 'ffmpeg-static';
import { execFile } from 'child_process';
import { logMessage } from './logger';
import type {
  HwAccelInfo,
  HwEncoderId,
  HwRateMode,
} from '../../types/subtitleMerge';
import { HW_QUALITY_MAPPING } from '../../types/subtitleMerge';

const ffmpegPath = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');

export const HW_ENCODER_LABELS: Record<HwEncoderId, string> = {
  h264_videotoolbox: 'VideoToolbox',
  h264_nvenc: 'NVIDIA NVENC',
  h264_qsv: 'Intel QSV',
};

/** Trial encoding normally finishes in sub-second time; timeout guards against hung drivers, etc. */
const PROBE_TIMEOUT_MS = 15000;

/** 640x360 black frame for 0.1s: avoids NVENC minimum resolution limits with negligible encoding cost */
const PROBE_INPUT_ARGS = [
  '-hide_banner',
  '-f',
  'lavfi',
  '-i',
  'color=black:s=640x360:d=0.1',
];

/** Matches production compose path: convert to 8-bit 4:2:0 after subtitle filters (aligned parameter shape only) */
const PROBE_FORMAT_ARGS = ['-vf', 'format=nv12'];

/**
 * Constant-quality trial encoding args (same shape as production compose, using the high tier;
 * probing only checks whether the flags are accepted, not the specific quality value)
 */
export function buildHwCqArgs(encoderId: HwEncoderId, cq: number): string[] {
  switch (encoderId) {
    case 'h264_nvenc':
      return [
        '-c:v',
        'h264_nvenc',
        '-rc',
        'vbr',
        '-cq',
        String(cq),
        '-b:v',
        '0',
        '-preset',
        'p5',
      ];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-global_quality', String(cq)];
    case 'h264_videotoolbox':
      return [
        '-c:v',
        'h264_videotoolbox',
        '-q:v',
        String(cq),
        '-realtime',
        '0',
      ];
  }
}

/** VT bitrate mode args (fallback path for Intel Mac when VideoToolbox does not support -q:v) */
export function buildVtBitrateArgs(
  bitrate: number,
  maxrate: number,
  bufsize: number,
): string[] {
  return [
    '-c:v',
    'h264_videotoolbox',
    '-b:v',
    String(bitrate),
    '-maxrate',
    String(maxrate),
    '-bufsize',
    String(bufsize),
    '-realtime',
    '0',
  ];
}

/** Extract the last non-empty line of stderr (for logging probe failure reasons) */
function lastStderrLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, 300);
}

function probeEncode(
  encodeArgs: string[],
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      [
        ...PROBE_INPUT_ARGS,
        ...PROBE_FORMAT_ARGS,
        ...encodeArgs,
        '-f',
        'null',
        '-',
      ],
      { timeout: PROBE_TIMEOUT_MS },
      (err, _stdout, stderr) => {
        resolve({ ok: !err, stderr: String(stderr || '') });
      },
    );
  });
}

/**
 * Probe a single encoder: try constant-quality args first, then bitrate args on VT failure (Intel Mac);
 * NVENC/QSV are considered unavailable if constant quality fails (no bitrate fallback in phase 1).
 */
async function detectEncoder(
  encoderId: HwEncoderId,
): Promise<{ rateMode: HwRateMode } | null> {
  const cqValue = HW_QUALITY_MAPPING[encoderId].cq.high;
  const cqResult = await probeEncode(buildHwCqArgs(encoderId, cqValue));
  if (cqResult.ok) {
    return { rateMode: 'cq' };
  }
  logMessage(
    `Hardware encoder trial encode failed (constant quality) ${encoderId}: ${lastStderrLine(cqResult.stderr)}`,
    'info',
  );

  if (encoderId === 'h264_videotoolbox') {
    const brResult = await probeEncode(
      buildVtBitrateArgs(2_000_000, 3_000_000, 4_000_000),
    );
    if (brResult.ok) {
      return { rateMode: 'bitrate' };
    }
    logMessage(
      `Hardware encoder trial encode failed (bitrate mode) ${encoderId}: ${lastStderrLine(brResult.stderr)}`,
      'info',
    );
  }
  return null;
}

/** Candidate encoders per platform (in priority order); Linux static ffmpeg builds lack hardware encoders and are not supported */
function platformCandidates(): HwEncoderId[] {
  if (process.platform === 'darwin') return ['h264_videotoolbox'];
  if (process.platform === 'win32') return ['h264_nvenc', 'h264_qsv'];
  return [];
}

async function runDetection(): Promise<HwAccelInfo> {
  const candidates = platformCandidates();
  if (candidates.length === 0) {
    logMessage(
      'Hardware-accelerated composition is not supported on this platform (bundled ffmpeg lacks hardware encoders)',
      'info',
    );
    return { available: false, platformSupported: false };
  }

  const started = Date.now();
  for (const encoderId of candidates) {
    const result = await detectEncoder(encoderId);
    if (result) {
      logMessage(
        `Hardware encoder probe completed (${Date.now() - started}ms): ${encoderId} / ${result.rateMode}`,
        'info',
      );
      return {
        available: true,
        encoderId,
        encoderLabel: HW_ENCODER_LABELS[encoderId],
        rateMode: result.rateMode,
        platformSupported: true,
      };
    }
  }
  logMessage(
    `Hardware encoder probe completed (${Date.now() - started}ms): no available encoder`,
    'info',
  );
  return { available: false, platformSupported: true };
}

// Promise cache: concurrent requests share a single probe and retain the result for the session
let cachedDetection: Promise<HwAccelInfo> | null = null;

/** Get hardware encoder probe result (triggers probe on first call, returns cached result thereafter) */
export function getHwAccelInfo(): Promise<HwAccelInfo> {
  if (!cachedDetection) {
    cachedDetection = runDetection().catch((err) => {
      // runDetection never rejects internally; fallback guard against unexpected exceptions without caching bad state
      logMessage(`Hardware encoder probe error: ${err}`, 'warning');
      cachedDetection = null;
      return {
        available: false,
        platformSupported: platformCandidates().length > 0,
      };
    });
  }
  return cachedDetection;
}
