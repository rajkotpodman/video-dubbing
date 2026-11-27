/**
 * Phase 0 PoC (Task 2.4): audioPipeline real-sample verification suite.
 *
 * Covers: readWavInfo (WAV header duration) / atempoWav (chained tempo adjustment) / assembleTrack (slot splicing:
 * silence padding + truncation + total duration padding) / encodeMp3 / replaceAudioTrack / duckMixIntoVideo / addAudioTrack.
 * Test video is auto-generated using ffmpeg testsrc2 + sine tone; dubbing segments reuse outputs from speed-curve.mjs
 * (if missing, run `node scripts/dubbing/speed-curve.mjs` first).
 *
 * Run: npm run poc:dubbing-audio (outputs are in node_modules/.cache/dubbing-poc for manual listening and spot checks)
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import {
  readWavInfo,
  wavDurationMs,
  buildAtempoChain,
  atempoWav,
  assembleTrack,
  encodeMp3,
  replaceAudioTrack,
  duckMixIntoVideo,
  addAudioTrack,
} from '../../main/helpers/dubbing/audioPipeline';

// npm scripts run from repository root; compiled artifacts are under node_modules/.cache, so __dirname is unreliable.
const root = process.cwd();
const pocDir = path.join(root, 'node_modules', '.cache', 'dubbing-poc');
const outDir = path.join(pocDir, 'pipeline-out');
fs.mkdirSync(outDir, { recursive: true });

let failed = 0;
function check(name: string, cond: boolean, detail?: string) {
  console.log(
    `${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`,
  );
  if (!cond) failed++;
}

async function main() {
  // ── 0. Material: test video (30s testsrc2 + 440Hz sine "Original audio track") ──────────────
  const videoPath = path.join(outDir, 'sample-video.mp4');
  if (!fs.existsSync(videoPath)) {
    const r = spawnSync(
      ffmpegStatic as unknown as string,
      [
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=25:duration=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=30',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-c:a',
        'aac',
        '-y',
        videoPath,
      ],
      { stdio: 'ignore' },
    );
    if (r.status !== 0) throw new Error('failed to generate sample video');
  }

  const seg = (name: string) => {
    const p = path.join(pocDir, name);
    if (!fs.existsSync(p)) {
      throw new Error(
        `missing ${name} — Run first node scripts/dubbing/speed-curve.mjs`,
      );
    }
    return p;
  };
  const wavA = seg('zh-speed1.wav'); // ~7.6s
  const wavB = seg('zh-speed1.3.wav'); // ~5.8s
  const wavC = seg('en-speed1.wav'); // ~4.9s

  // ── 1. readWavInfo ────────────────────────────────────────────────────
  const infoA = readWavInfo(wavA);
  check(
    'readWavInfo Basic fields',
    infoA.sampleRate > 8000 &&
      infoA.channels === 1 &&
      infoA.bitsPerSample === 16,
    `${infoA.sampleRate}Hz/${infoA.channels}ch/${infoA.bitsPerSample}bit ${infoA.durationMs}ms`,
  );

  // ── 2. atempo chain decomposition + Actual shifting ───────────────────────────────────────
  check(
    'atempo chain 1.3 → [1.3]',
    JSON.stringify(buildAtempoChain(1.3)) === '[1.3]',
  );
  check(
    'atempo chain 3.0 → [2,1.5]',
    JSON.stringify(buildAtempoChain(3)) === '[2,1.5]',
  );
  check(
    'atempo chain 0.4 → [0.5,0.8]',
    JSON.stringify(buildAtempoChain(0.4)) === '[0.5,0.8]',
  );
  const fastWav = path.join(outDir, 'atempo-1.3x.wav');
  await atempoWav(wavA, fastWav, 1.3);
  const ratio = wavDurationMs(fastWav) / infoA.durationMs;
  check(
    'atempoWav 1.3x duration≈1/1.3',
    Math.abs(ratio - 1 / 1.3) < 0.03,
    `actual ratio ${ratio.toFixed(3)}`,
  );

  // ── 3. assembleTrack:three sections@1s/12s/22s,B Truncated to 3s,Total length added 30s ────────
  const track = path.join(outDir, 'assembled-track.wav');
  const asm = await assembleTrack(
    [
      { wavPath: wavA, targetStartMs: 1000 },
      { wavPath: wavB, targetStartMs: 12000, maxDurationMs: 3000 },
      { wavPath: wavC, targetStartMs: 22000 },
    ],
    track,
    { totalDurationMs: 30000 },
  );
  check(
    'assembleTrack total length=30s',
    Math.abs(asm.durationMs - 30000) <= 1,
    `${asm.durationMs}ms`,
  );
  check('assembleTrack The heads are consistent', Math.abs(wavDurationMs(track) - 30000) <= 1);

  // ── 4. Output form four-piece set ─────────────────────────────────────────────────
  const mp3 = path.join(outDir, 'track.mp3');
  await encodeMp3(track, mp3);
  check(
    'encodeMp3 product exists',
    fs.existsSync(mp3) && fs.statSync(mp3).size > 10_000,
  );

  const replaced = path.join(outDir, 'out-replace.mp4');
  await replaceAudioTrack(videoPath, track, replaced);
  check(
    'replaceAudioTrack product exists',
    fs.existsSync(replaced) && fs.statSync(replaced).size > 50_000,
  );

  const ducked = path.join(outDir, 'out-duck.mp4');
  await duckMixIntoVideo(videoPath, track, ducked);
  check(
    'duckMixIntoVideo product exists',
    fs.existsSync(ducked) && fs.statSync(ducked).size > 50_000,
  );

  const multi = path.join(outDir, 'out-multitrack.mkv');
  await addAudioTrack(videoPath, track, multi);
  check(
    'addAudioTrack product exists',
    fs.existsSync(multi) && fs.statSync(multi).size > 50_000,
  );
  {
    // mkv should contain two audio tracks: count Audio streams from ffmpeg -i stderr.
    const r = spawnSync(
      ffmpegStatic as unknown as string,
      ['-hide_banner', '-i', multi],
      {
        encoding: 'utf-8',
      },
    );
    const audioStreams = (r.stderr.match(/Stream #\d+:\d+.*Audio/g) ?? [])
      .length;
    check(
      'addAudioTrack dual audio track',
      audioStreams === 2,
      `${audioStreams} audio streams`,
    );
  }

  // ── 5. Cancellation semantics:pre abort of signal Cancel directly without leaving any product ─────────────────
  {
    const ac = new AbortController();
    ac.abort();
    const cancelledOut = path.join(outDir, 'cancelled.wav');
    let cancelled = false;
    try {
      await atempoWav(wavA, cancelledOut, 1.2, ac.signal);
    } catch (e: any) {
      cancelled =
        e?.name === 'TaskCancelledError' || /cancel/i.test(String(e?.message));
    }
    check('atempoWav Cancellation semantics', cancelled && !fs.existsSync(cancelledOut));
  }

  console.log(
    `\nProduct Catalog: ${path.relative(root, outDir)}(Manual audition out-*.mp4/mkv Random inspection)`,
  );
  if (failed > 0) {
    console.error(`\n${failed} check(s) FAILED`);
    process.exit(1);
  }
  console.log('\nall checks passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
