/**
 * Phase 0 acceptance script (Task 3.4): CLI run "srt + video → segment-by-segment synthesis → alignment → splicing → replace audio track".
 *
 * Full pipeline = tts-worker (kokoro) + alignment (estimate → pre-control → actual measurement → recheck → resynthesis/atempo)
 *               + audioPipeline (assembleTrack → replaceAudioTrack).
 * This is the CLI prototype of dubbingProcessor; manually check A/V sync of the output video.
 *
 * Usage: npm run poc:dubbing-e2e [-- <srtPath> <videoPath>]
 * Default: built-in demo SRT (contains intentionally long lines to force recheck/overlong logic) + auto-generated 30s test video.
 * Depends on: node_modules/.cache/tts-smoke/kokoro-int8-multi-lang-v1_1 (kokoro model).
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { Worker } from 'worker_threads';
import ffmpegStatic from 'ffmpeg-static';
import { parseSubtitleCues } from '../../main/helpers/subtitleFormats';
import {
  computeSlots,
  estimateDurationMs,
  createCalibration,
  updateCalibration,
  calibratedEstimate,
  decideSpeedAction,
  recheckAfterSynthesis,
  buildAlignmentPlan,
  type FinalCue,
} from '../../main/helpers/dubbing/alignment';
import {
  wavDurationMs,
  atempoWav,
  assembleTrack,
  replaceAudioTrack,
  probeMediaDurationMs,
} from '../../main/helpers/dubbing/audioPipeline';
import type { AlignmentSpeedAction } from '../../types/dubbing';

const root = process.cwd();
const pocDir = path.join(root, 'node_modules', '.cache', 'dubbing-poc');
const outDir = path.join(pocDir, 'e2e');
const segDir = path.join(outDir, 'segments');
fs.mkdirSync(segDir, { recursive: true });

const DEMO_SRT = `1
00:00:00,500 --> 00:00:05,000
Hello everyone, welcome to this episode. Today we have a special guest.

2
00:00:05,200 --> 00:00:09,500
Hello host, hello audience friends, happy to be here.

3
00:00:09,800 --> 00:00:14,500
I heard that your software also makes speech synthesis run completely locally.?

4
00:00:14,700 --> 00:00:17,200
Yes, transcribe, translate, proofread, dubbing, the entire process does not require uploading files to the cloud, no worries about privacy, and it's very fast.

5
00:00:17,900 --> 00:00:21,000
Then let's start today's official topic right away.

6
00:00:21,500 --> 00:00:24,000
SmartSub supports whisper and kokoro engines.
`;

// ── Material preparation ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const srtPath = args[0];
let videoPath = args[1];
const srtContent = srtPath ? fs.readFileSync(srtPath, 'utf-8') : DEMO_SRT;

if (!videoPath) {
  videoPath = path.join(outDir, 'sample-video.mp4');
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
}

const modelDir = path.join(
  root,
  'node_modules',
  '.cache',
  'tts-smoke',
  'kokoro-int8-multi-lang-v1_1',
);
const modelFile = ['model.int8.onnx', 'model.onnx']
  .map((f) => path.join(modelDir, f))
  .find((f) => fs.existsSync(f));
if (!modelFile) {
  console.error(`kokoro model not found under ${modelDir}`);
  process.exit(1);
}
const model = {
  modelType: 'kokoro',
  model: modelFile,
  voices: path.join(modelDir, 'voices.bin'),
  tokens: path.join(modelDir, 'tokens.txt'),
  dataDir: path.join(modelDir, 'espeak-ng-data'),
  lexicon: ['lexicon-us-en.txt', 'lexicon-zh.txt']
    .map((f) => path.join(modelDir, f))
    .join(','),
  ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
    .map((f) => path.join(modelDir, f))
    .join(','),
  numThreads: 2,
};

// ── TTS worker client(ttsRuntime script version:runtime Depend on electron Therefore it is not used directly)──
const platformKey = `${process.platform}-${process.arch}`;
const libDir = path.join(
  root,
  'extraResources',
  'sherpa',
  'native',
  platformKey,
);
const worker = new Worker(
  path.join(root, 'extraResources', 'sherpa', 'worker', 'tts-worker.js'),
  {
    env: {
      ...process.env,
      SHERPA_ONNX_LIB_DIR: libDir,
      PATH: `${libDir}${path.delimiter}${process.env.PATH ?? ''}`,
      LD_LIBRARY_PATH: `${libDir}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`,
    },
  },
);
const pending = new Map<
  string,
  { resolve: (v: any) => void; reject: (e: Error) => void }
>();
let seq = 0;
worker.on('message', (msg: any) => {
  const key = msg.type === 'ready' ? 'load' : msg.id;
  const p = pending.get(key);
  if (!p) return;
  pending.delete(key);
  if (msg.type === 'error') p.reject(new Error(msg.message));
  else p.resolve(msg);
});
worker.on('error', (e) => {
  console.error('worker error:', e);
  process.exit(1);
});
function workerCall(
  type: string,
  payload: Record<string, unknown>,
): Promise<any> {
  const id = type === 'load' ? 'load' : `s${++seq}`;
  const promise = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
  });
  worker.postMessage({ type, id, ...payload });
  return promise;
}

// ── Main process ──────────────────────────────────────────────────────────────────
async function main() {
  const cues = parseSubtitleCues(srtContent, 'srt').map((c, i) => ({
    index: i,
    startMs: c.startMs,
    endMs: c.endMs,
    text: c.text.replace(/\n/g, ' '),
  }));
  console.log(`parse ${cues.length} subtitles;Load kokoro…`);
  await workerCall('load', { model });

  const MEDIA_MS = (await probeMediaDurationMs(videoPath!)) || 30000;
  const slots = computeSlots(cues, { mediaDurationMs: MEDIA_MS });
  const slotByIndex = new Map(slots.map((s) => [s.index, s]));
  let cal = createCalibration();
  const finals: FinalCue[] = [];
  const wavByIndex = new Map<number, string>();

  for (const cue of cues) {
    const slot = slotByIndex.get(cue.index)!;
    const est = calibratedEstimate(estimateDurationMs(cue.text), cal);
    const decision = decideSpeedAction(est, slot.slotMs, 'native');
    const sid = /[a-z]/i.test(cue.text[0] ?? '') ? 0 : 10;

    let wav = path.join(segDir, `cue-${cue.index}.wav`);
    let r = await workerCall('synthesize', {
      model,
      text: cue.text,
      sid,
      speed: decision.preSpeed,
      outWavPath: wav,
    });
    cal = updateCalibration(
      cal,
      est,
      Math.round(r.durationMs * decision.preSpeed),
    );

    let appliedSpeed = decision.preSpeed;
    let action: AlignmentSpeedAction =
      decision.preSpeed > 1
        ? { type: 'preSpeed', speed: decision.preSpeed }
        : { type: 'none' };
    let overlong = false;

    // Recheck loop: resynthesize at most once, then fall back to atempo; exceeding the red line is judged as overlong.
    for (;;) {
      const recheck = recheckAfterSynthesis(
        wavDurationMs(wav),
        slot.slotMs,
        appliedSpeed,
        { canResynthesize: false },
      );
      if (recheck.type === 'fit') break;
      if (recheck.type === 'overlong') {
        overlong = true;
        console.log(
          `  OK${cue.index + 1} Over limit: needs ${recheck.requiredFactor.toFixed(2)}x > 1.15x, please handle it explicitly in the workbench`,
        );
        break;
      }
      // atempo Keep everything in mind
      const tempo = path.join(segDir, `cue-${cue.index}-atempo.wav`);
      await atempoWav(wav, tempo, recheck.factor);
      wav = tempo;
      appliedSpeed *= recheck.factor;
      action = { type: 'atempo', factor: recheck.factor };
      break;
    }

    const finalMs = wavDurationMs(wav);
    wavByIndex.set(cue.index, wav);
    finals.push({
      index: cue.index,
      startMs: cue.startMs,
      durationMs: finalMs,
      action,
      overlong,
    });
    console.log(
      `  OK${cue.index + 1} slot${(slot.slotMs / 1000).toFixed(1)}s Estimate${(est / 1000).toFixed(1)}s → speed=${appliedSpeed.toFixed(2)} Actual measurement${(finalMs / 1000).toFixed(1)}s ${action.type}${overlong ? ' ⚠too long' : ''}`,
    );
  }

  if (finals.some((cue) => cue.overlong))
    throw new Error(
      'Unresolved overlong speech: output has not been truncated.',
    );
  const plan = buildAlignmentPlan(finals, slots, { overflow: 'truncate' });
  const track = path.join(outDir, 'dub-track.wav');
  await assembleTrack(
    plan.items.map((item) => ({
      wavPath: wavByIndex.get(item.index)!,
      targetStartMs: item.targetStartMs,
      maxDurationMs: item.durationMs,
    })),
    track,
    { totalDurationMs: MEDIA_MS },
  );

  const outVideo = path.join(outDir, 'dubbed-video.mp4');
  await replaceAudioTrack(videoPath!, track, outVideo);

  const fitRate =
    plan.items.filter((i) => i.ratio <= 1.001 || i.durationMs <= i.slotMs)
      .length / plan.items.length;
  console.log(
    `\nIn-slot placement rate ${(fitRate * 100).toFixed(0)}%;Too long list [${plan.overlongIndexes.map((i) => i + 1).join(', ')}]`,
  );
  console.log(`dubbing track: ${path.relative(root, track)}`);
  console.log(`Output video: ${path.relative(root, outVideo)}(Manual sampling of audio and video synchronization)`);
  await worker.terminate();
}

main().catch(async (e) => {
  console.error(e);
  await worker.terminate();
  process.exit(1);
});
