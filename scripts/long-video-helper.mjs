#!/usr/bin/env node
/**
 * Long-video helper for 1+ hour video translation and dubbing workflows.
 *
 * 1. `split`: Losslessly splits a long input video into fixed-duration segments
 *    (default 1200s / 20 min) into a target directory (e.g. a secondary HDD/SSD).
 * 2. `merge`: Concatenates dubbed video segments and/or merges per-part SRT
 *    subtitles with cumulative timestamp offsets into a single final output.
 *
 * Run `node scripts/long-video-helper.mjs --help` for full usage examples.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function resolveBinary(name, staticPkg) {
  const check = spawnSync(name, ['-version'], { stdio: 'ignore' });
  if (check.status === 0) return name;
  try {
    const mod = require(staticPkg);
    const binPath = typeof mod === 'string' ? mod : mod?.path;
    if (binPath && fs.existsSync(binPath)) return binPath;
  } catch {
    // Fallback to PATH name and let execution report a clear error.
  }
  return name;
}

const FFMPEG = resolveBinary('ffmpeg', 'ffmpeg-static');
const FFPROBE = resolveBinary('ffprobe', 'ffprobe-static');

function printHelp() {
  console.log(`Long Video Split & Merge Helper (ffmpeg / ffprobe)

Usage:
  node scripts/long-video-helper.mjs split --input <video> --out-dir <dir> [options]
  node scripts/long-video-helper.mjs merge --parts-dir <dir> [options]

Split Options:
  --input <path>             Input video file (required)
  --out-dir <path>           Output directory for segments (e.g. D:\\dubbing\\parts)
  --segment-seconds <sec>    Segment duration in seconds (default: 1200 / 20 min)
  --prefix <name>            Filename prefix (default: part)

Merge Options:
  --parts-dir <path>         Directory containing manifest.json or segment files
  --videos <a.mp4,b.mp4>     Explicit comma-separated dubbed video paths to concat
  --out-video <path>         Output merged video path (e.g. D:\\dubbing\\final.mp4)
  --srts <a.srt,b.srt>       Explicit comma-separated SRT paths to merge
  --srt-suffix <suffix>      Auto-discover SRTs matching <partStem><suffix> in --parts-dir
  --out-srt <path>           Output merged SRT path (e.g. D:\\dubbing\\final.en.srt)

Recommended Two-Stage Workflow for 1+ Hour Videos:
  1. Split into 20-minute parts on a secondary drive to save system SSD space:
     node scripts/long-video-helper.mjs split --input D:\\videos\\movie.mp4 --out-dir D:\\dubbing\\parts --segment-seconds 1200
  2. Stage 1 (Subtitles + Glossary): Generate & proofread subtitles per part using
     Context Glossary / Terms and conservative API pacing (concurrency 1-2, interval 1s).
  3. Stage 2 (Dubbing + Compose): Run dubbing with overflow="shift" and compact
     bottom single-line captions (fontSize: 10-12, maxSubtitleChars: 42),
     passing --timeout 10800000 when using the automation CLI.
  4. Merge dubbed parts (and/or SRTs) back into one final file:
     node scripts/long-video-helper.mjs merge --parts-dir D:\\dubbing\\parts --videos D:\\dubbing\\parts\\part_000-final.mp4,D:\\dubbing\\parts\\part_001-final.mp4 --out-video D:\\dubbing\\movie-dubbed.mp4
     node scripts/long-video-helper.mjs merge --parts-dir D:\\dubbing\\parts --srts D:\\dubbing\\parts\\part_000.en.srt,D:\\dubbing\\parts\\part_001.en.srt --out-srt D:\\dubbing\\movie.en.srt
`);
}

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : '';
  const flags = {};
  for (let i = command ? 1 : 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    const rawKey = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (key === 'help') {
      flags.help = true;
      continue;
    }
    const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[++i];
    if (val === undefined) throw new Error(`Missing value for --${rawKey}`);
    flags[key] = val;
  }
  return { command, flags };
}

function probeDurationMs(filePath) {
  const out = execFileSync(
    FFPROBE,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    { encoding: 'utf8' },
  ).trim();
  const sec = Number(out);
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`Could not probe valid duration for: ${filePath}`);
  }
  return Math.round(sec * 1000);
}

function runSplit(flags) {
  if (!flags.input) throw new Error('--input is required');
  if (!flags.outDir) throw new Error('--out-dir is required');
  const inputPath = path.resolve(flags.input);
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input file not found: ${inputPath}`);
  }
  const outDir = path.resolve(flags.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const segmentSeconds = Number(flags.segmentSeconds ?? 1200);
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) {
    throw new Error('--segment-seconds must be a positive number');
  }
  const prefix = String(flags.prefix || 'part').replace(/[^a-zA-Z0-9_-]/g, '_');
  const ext = path.extname(inputPath) || '.mp4';
  const pattern = path.join(outDir, `${prefix}_%03d${ext}`);

  console.log(`Splitting ${inputPath} into ${segmentSeconds}s segments in ${outDir}...`);
  execFileSync(
    FFMPEG,
    [
      '-y',
      '-i',
      inputPath,
      '-c',
      'copy',
      '-map',
      '0',
      '-f',
      'segment',
      '-segment_time',
      String(segmentSeconds),
      '-reset_timestamps',
      '1',
      pattern,
    ],
    { stdio: 'inherit' },
  );

  const partRegex = new RegExp(`^${prefix}_\\d{3}${ext.replace('.', '\\.')}$`);
  const parts = fs
    .readdirSync(outDir)
    .filter((f) => partRegex.test(f))
    .sort()
    .map((file) => {
      const full = path.join(outDir, file);
      return { file, durationMs: probeDurationMs(full) };
    });

  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ source: inputPath, segmentSeconds, parts }, null, 2),
    'utf8',
  );
  console.log(`Created ${parts.length} segment(s). Manifest saved to ${manifestPath}`);
}

function parseSrtTimestamp(ts) {
  const m = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(ts.trim());
  if (!m) return null;
  return (
    Number(m[1]) * 3600000 +
    Number(m[2]) * 60000 +
    Number(m[3]) * 1000 +
    Number(m[4])
  );
}

function formatSrtTimestamp(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const rem = clamped % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

function mergeSrtFiles(srtPaths, durationsMs, outSrtPath) {
  const mergedBlocks = [];
  let cueIndex = 1;
  let offsetMs = 0;

  for (let i = 0; i < srtPaths.length; i += 1) {
    const srtPath = path.resolve(srtPaths[i]);
    if (!fs.existsSync(srtPath)) {
      throw new Error(`Subtitle file not found: ${srtPath}`);
    }
    const raw = fs.readFileSync(srtPath, 'utf8').replace(/\r\n/g, '\n').trim();
    if (raw) {
      for (const block of raw.split(/\n{2,}/)) {
        const lines = block.split('\n');
        const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
        if (timeLineIdx < 0) continue;
        const [rawStart, rawEnd] = lines[timeLineIdx].split('-->').map((s) => s.trim());
        const startMs = parseSrtTimestamp(rawStart);
        const endMs = parseSrtTimestamp(rawEnd);
        if (startMs === null || endMs === null) continue;
        const textLines = lines.slice(timeLineIdx + 1);
        mergedBlocks.push(
          `${cueIndex}\n${formatSrtTimestamp(startMs + offsetMs)} --> ${formatSrtTimestamp(endMs + offsetMs)}\n${textLines.join('\n')}`,
        );
        cueIndex += 1;
      }
    }
    offsetMs += durationsMs[i] ?? 0;
  }

  fs.mkdirSync(path.dirname(path.resolve(outSrtPath)), { recursive: true });
  fs.writeFileSync(outSrtPath, `${mergedBlocks.join('\n\n')}\n`, 'utf8');
  console.log(`Merged ${srtPaths.length} SRT file(s) (${cueIndex - 1} cues) -> ${outSrtPath}`);
}

function runMerge(flags) {
  const partsDir = flags.partsDir ? path.resolve(flags.partsDir) : undefined;
  const manifestPath = partsDir ? path.join(partsDir, 'manifest.json') : undefined;
  const manifest =
    manifestPath && fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      : null;

  const videoList = flags.videos
    ? flags.videos.split(',').map((s) => path.resolve(s.trim())).filter(Boolean)
    : manifest && partsDir
      ? manifest.parts.map((p) => path.join(partsDir, p.file))
      : [];

  if (flags.outVideo) {
    if (videoList.length === 0) {
      throw new Error('No input videos found for --out-video (pass --videos or --parts-dir with manifest.json)');
    }
    for (const v of videoList) {
      if (!fs.existsSync(v)) throw new Error(`Video segment not found: ${v}`);
    }
    const outVideo = path.resolve(flags.outVideo);
    fs.mkdirSync(path.dirname(outVideo), { recursive: true });
    const concatFile = `${outVideo}.concat.txt`;
    const concatContent = videoList
      .map((v) => `file '${v.replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(concatFile, concatContent, 'utf8');
    try {
      console.log(`Merging ${videoList.length} video segment(s) -> ${outVideo}...`);
      execFileSync(
        FFMPEG,
        ['-y', '-f', 'concat', '-safe', '0', '-i', concatFile, '-c', 'copy', outVideo],
        { stdio: 'inherit' },
      );
      console.log(`Merged video saved to ${outVideo}`);
    } finally {
      if (fs.existsSync(concatFile)) fs.unlinkSync(concatFile);
    }
  }

  if (flags.outSrt) {
    const srtList = flags.srts
      ? flags.srts.split(',').map((s) => path.resolve(s.trim())).filter(Boolean)
      : manifest && partsDir && flags.srtSuffix
        ? manifest.parts.map((p) =>
            path.join(partsDir, `${path.basename(p.file, path.extname(p.file))}${flags.srtSuffix}`),
          )
        : [];
    if (srtList.length === 0) {
      throw new Error('No input SRTs found for --out-srt (pass --srts or --parts-dir + --srt-suffix)');
    }
    const durationsMs =
      videoList.length === srtList.length
        ? videoList.map((v) => probeDurationMs(v))
        : manifest?.parts?.length === srtList.length
          ? manifest.parts.map((p) => p.durationMs)
          : srtList.map(() => 0);
    mergeSrtFiles(srtList, durationsMs, path.resolve(flags.outSrt));
  }

  if (!flags.outVideo && !flags.outSrt) {
    throw new Error('Specify --out-video and/or --out-srt when running merge');
  }
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !command) {
    printHelp();
    return;
  }
  if (command === 'split') {
    runSplit(flags);
    return;
  }
  if (command === 'merge') {
    runMerge(flags);
    return;
  }
  throw new Error(`Unknown command: ${command}. Use "split" or "merge" (or --help).`);
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
