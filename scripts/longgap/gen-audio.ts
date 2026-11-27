/**
 * Uses macOS `say` + bundled ffmpeg (`@ffmpeg-installer/ffmpeg`) to synthesize the trilingual scripts
 * in `fixtures.ts` into 16kHz mono PCM WAV (the input format required by whisper.cpp), written to
 * gitignored `.longgap/audio/`.
 *
 * macOS only (relies on system `say`). On other platforms, provide your own WAV (`<lang>.wav`) in the audio directory.
 *
 * Standalone run (generates all languages):
 *   After tsc, run `node .../gen-audio.js`, or via `npm run longgap:gen` (see package.json).
 * Also imported as a library by `run.ts` (generates missing audio on demand).
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import {
  LONGGAP_FIXTURES,
  buildSayInput,
  designedSilenceSeconds,
  type LongGapFixture,
} from './fixtures';

/** Repository root directory: npm scripts run from root, so use cwd. */
export const REPO_ROOT = process.cwd();
/** Generated audio directory (gitignored). Can be overridden via LONGGAP_AUDIO_DIR. */
export const AUDIO_DIR =
  process.env.LONGGAP_AUDIO_DIR || path.join(REPO_ROOT, '.longgap', 'audio');

export function wavPathFor(lang: string): string {
  return path.join(AUDIO_DIR, `${lang}.wav`);
}

export function musicWavPathFor(lang: string): string {
  return path.join(AUDIO_DIR, `${lang}.music.wav`);
}

/** Background music bed volume (relative to speech; higher values stress VAD/hallucinations more). Overridable via LONGGAP_BGM_VOLUME. */
export const BGM_VOLUME = process.env.LONGGAP_BGM_VOLUME || '0.12';

/** Whether macOS `say` synthesis is available. */
export function canSynthesize(): boolean {
  return process.platform === 'darwin';
}

/**
 * Ensure the WAV for a language exists: return immediately if present; synthesize via say+ffmpeg if missing on macOS;
 * throw an error if missing outside macOS (instructing the user to provide their own audio).
 */
export function ensureAudio(fix: LongGapFixture): string {
  const wav = wavPathFor(fix.lang);
  if (fs.existsSync(wav)) return wav;
  if (!canSynthesize()) {
    throw new Error(
      `Missing audio ${wav}, and macOS say synthesis is unavailable on this platform. Please provide your own 16k mono WAV at this path.`,
    );
  }
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const aiff = path.join(AUDIO_DIR, `${fix.lang}.aiff`);
  const sayInput = buildSayInput(fix);
  // say -v <voice> -o <aiff> "<text with [[slnc ms]] silence directives>"
  execFileSync('say', ['-v', fix.sayVoice, '-o', aiff, sayInput], {
    stdio: 'inherit',
  });
  // Convert to 16k mono PCM s16le WAV
  execFileSync(
    ffmpegInstaller.path,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      aiff,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      wav,
    ],
    { stdio: 'inherit' },
  );
  fs.rmSync(aiff, { force: true });
  return wav;
}

/**
 * Overlay a "continuous background music bed" (A-major triad + slight tremolo) onto clean speech,
 * including during the long inter-sentence silences, to stress-test:
 * (1) whether Silero still classifies music-only segments as non-speech and restores inter-sentence pauses, and
 * (2) whether whisper hallucinates during pure music.
 * Only requires ffmpeg (bundled cross-platform), so music variants can also be derived outside macOS
 * as long as clean WAV files are provided.
 */
export function ensureMusicAudio(fix: LongGapFixture): string {
  const base = ensureAudio(fix);
  const out = musicWavPathFor(fix.lang);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  execFileSync(
    ffmpegInstaller.path,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      base,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=220',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=277',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330',
      '-filter_complex',
      `[1][2][3]amix=inputs=3:normalize=0[ch];` +
        `[ch]volume=${BGM_VOLUME},tremolo=f=5:d=0.4[bg];` +
        `[0][bg]amix=inputs=2:duration=first:normalize=0[out]`,
      '-map',
      '[out]',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      out,
    ],
    { stdio: 'inherit' },
  );
  return out;
}

/** Generate all languages (clean + music variants, standalone entry point). */
export function generateAll(): void {
  if (!canSynthesize()) {
    console.error('gen-audio: not on macOS, cannot synthesize with say. Please provide your own WAV files.');
    process.exit(1);
  }
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  for (const fix of LONGGAP_FIXTURES) {
    const wav = ensureAudio(fix);
    const music = ensureMusicAudio(fix);
    console.log(
      `[gen] ${fix.label.padEnd(8)} voice=${fix.sayVoice.padEnd(10)} ` +
        `designed silence~=${designedSilenceSeconds(fix).toFixed(0)}s -> ${wav} + ${path.basename(music)}`,
    );
  }
}

if (require.main === module) generateAll();
