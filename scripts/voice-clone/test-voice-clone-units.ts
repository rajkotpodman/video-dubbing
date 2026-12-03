/**
 * Pure-logic unit tests for the voice cloning quality inspection pipeline (no Electron / no model / no ffmpeg dependencies).
 *
 * Covers main/helpers/voiceClone/referenceAudio.ts:
 *  - Frame analysis and slicing (RMS/peak/clipping aggregation)
 *  - Speech segment utilities (range clipping / longest silence)
 *  - SNR estimation and speech level
 *  - Quality inspection report grading (error/warning/info tiers and verdict)
 *  - Auto-selection (sliding window scoring / non-greedy on long audio / honest on short clips)
 *  - Silence compression planning and automatic gain
 *
 * Run: npm run test:voice-clone
 */
import {
  analyzeSampleFrames,
  sliceFrameAnalysis,
  energyEnvelope,
  clipSegmentsToRange,
  longestSilenceMs,
  estimateSnrDb,
  speechRmsDb,
  speechLevelReferenceDb,
  buildQualityReport,
  suggestCloneSegment,
  planSilenceCompression,
  computeGainDb,
  CLONE_MIN_SPEECH_MS,
  CLONE_SNR_WARN_DB,
  CLONE_LOW_VOLUME_DB,
  CLONE_SILENCE_COMPRESS_ABOVE_MS,
  CLONE_SILENCE_KEEP_MS,
  CLONE_EDGE_PAD_MS,
  type SpeechSegmentMs,
} from '../../main/helpers/voiceClone/referenceAudio';
import {
  CLONE_TARGET_RANGES,
  CLONE_CORRECTIVE_SPEED_MIN,
  CLONE_ZH_RATE_MAX_CPS,
  CLONE_ZH_RATE_TARGET_CPS,
  absorbCuesFrom,
  buildSvoicePackage,
  cjkCharCount,
  dominantTextLanguage,
  parseSvoicePackage,
  type ClonedVoice,
} from '../../types/voiceClone';
import {
  buildVolcCloneHeaders,
  buildVolcCloneTrainBody,
  extractVolcTrainingTimesLeft,
  parseVolcCloneStatus,
  volcResourceIdForVoice as volcCloneResourceRoute,
  isVolcCloneSpeaker,
  volcCloneErrorHint,
} from '../../main/service/tts/volcengineVoiceCloneUtils';
import { volcResourceIdForVoice } from '../../main/service/tts/volcengineTtsUtils';
import {
  buildElevenAddVoiceURL,
  buildElevenDeleteVoiceURL,
  extractElevenVoiceId,
  elevenCloneErrorHint,
  mapElevenClonedVoices,
} from '../../main/service/tts/elevenlabsVoiceCloneUtils';
import {
  joinSegmentTexts,
  pickSmallestWhisperModel,
} from '../../main/helpers/voiceClone/referenceTranscribeUtils';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function ok(cond: boolean, name: string): void {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}`);
  }
}

/** Synthetic test waveform: piecewise constant-amplitude sine wave (amplitude 0 = silence). sampleRate 16k. */
const SR = 16000;
function tone(
  parts: Array<{ ms: number; amp: number }>,
  freq = 440,
): Float32Array {
  const total = parts.reduce((a, p) => a + p.ms, 0);
  const out = new Float32Array(Math.round((total / 1000) * SR));
  let offset = 0;
  for (const p of parts) {
    const n = Math.round((p.ms / 1000) * SR);
    for (let i = 0; i < n; i += 1) {
      out[offset + i] = p.amp * Math.sin((2 * Math.PI * freq * i) / SR);
    }
    offset += n;
  }
  return out;
}

function seg(startMs: number, endMs: number): SpeechSegmentMs {
  return { startMs, endMs };
}

// ── Frame analysis ──────────────────────────────────────────────────────────────────

{
  // 1s 0.5-amplitude sine: RMS ≈ 0.354 → ≈ -9dB; peak ≈ 0.5 → ≈ -6dB; no clipping.
  const frames = analyzeSampleFrames(tone([{ ms: 1000, amp: 0.5 }]), SR);
  eq(frames.frameDb.length, 50, 'frames: 1s/20ms = 50 frame');
  ok(
    Math.abs(frames.frameDb[10] - -9.03) < 0.5,
    `frames: 0.5 frame RMS ≈ -9dB (got ${frames.frameDb[10].toFixed(2)})`,
  );
  ok(
    Math.abs(frames.peakDb - -6.02) < 0.3,
    `frames: 0.5 amplitude peak ≈ -6dB (got ${frames.peakDb.toFixed(2)})`,
  );
  eq(frames.clippingRatio, 0, 'frames: No clipping');
}

{
  // Full-scale segment triggers clipping statistics.
  const frames = analyzeSampleFrames(
    tone([
      { ms: 500, amp: 1.0 },
      { ms: 500, amp: 0.2 },
    ]),
    SR,
  );
  // Full-scale sine has |s| >= 0.985 only near peaks (approx. 11% of cycle), so first-half ratio ≈ 5.5%.
  ok(frames.clippingRatio > 0.02, 'frames: Full frame segments are included in clipping');
  // Slice to the second half (0.2 amplitude): clipping drops to zero, peak drops.
  const slice = sliceFrameAnalysis(frames, 500, 1000);
  eq(slice.frameDb.length, 25, 'sliceFrames: The number of frames is cut by interval');
  eq(slice.clippingRatio, 0, 'sliceFrames: After slicing, clipping is recalculated according to the slice.');
  ok(slice.peakDb < -10, 'sliceFrames: Slice peak recalculation');
}

{
  const frames = analyzeSampleFrames(tone([{ ms: 1000, amp: 0.5 }]), SR);
  const env = energyEnvelope(frames, 100);
  eq(env.length, 10, 'envelope: 1s/100ms = 10 grid');
  ok(
    env.every((v) => v >= 0 && v <= 1),
    'envelope: normalization 0..1',
  );
}

// ── Speech Segment Tool ──────────────────────────────────────────────────────────────

{
  const segs = [seg(1000, 3000), seg(5000, 8000)];
  eq(
    clipSegmentsToRange(segs, 2000, 6000),
    [seg(2000, 3000), seg(5000, 6000)],
    'clip: Cut cross-border segments to intervals',
  );
  eq(clipSegmentsToRange(segs, 3200, 4800), [], 'clip: No intersection is empty');
  eq(longestSilenceMs(segs, 0, 10000), 2000, 'silence: segment gap 2000 Mute for the longest time');
  eq(longestSilenceMs([], 0, 4000), 4000, 'silence: no speech segment = Mute all areas');
  eq(longestSilenceMs([seg(0, 1000)], 0, 5000), 4000, 'silence: Tail silence included');
}

// ── SNR with speech level ──────────────────────────────────────────────────────────

{
  // First 1s speech (0.5 amplitude) + last 1s noise (0.01 amplitude) → SNR ≈ 34dB.
  const frames = analyzeSampleFrames(
    tone([
      { ms: 1000, amp: 0.5 },
      { ms: 1000, amp: 0.01 },
    ]),
    SR,
  );
  const snr = estimateSnrDb(frames, [seg(0, 1000)], 0);
  ok(snr > 25, `snr: clean recording > 25dB (got ${snr.toFixed(1)})`);
  // Noise raised to 0.15 amplitude → SNR ≈ 10.5dB (warning zone).
  const noisy = analyzeSampleFrames(
    tone([
      { ms: 1000, amp: 0.5 },
      { ms: 1000, amp: 0.15 },
    ]),
    SR,
  );
  const snr2 = estimateSnrDb(noisy, [seg(0, 1000)], 0);
  ok(
    snr2 < CLONE_SNR_WARN_DB,
    `snr: noisy recording < ${CLONE_SNR_WARN_DB}dB (got ${snr2.toFixed(1)})`,
  );
  // Full speech (no noise frames) → capped at upper limit.
  eq(estimateSnrDb(frames, [seg(0, 2000)], 0), 40, 'snr: Noise-free frame upper limit');
}

{
  const frames = analyzeSampleFrames(
    tone([
      { ms: 1000, amp: 0.5 },
      { ms: 1000, amp: 0.001 },
    ]),
    SR,
  );
  const rms = speechRmsDb(frames, [seg(0, 1000)], 0);
  ok(
    Math.abs(rms - -9.03) < 0.5,
    `speechRms: Silent frames do not dilute the mean (got ${rms.toFixed(2)})`,
  );
}

// ── Quality inspection report grading ────────────────────────────────────────────────────────────

{
  // Clean 8s speech (within zipvoice recommended range) → good.
  const frames = analyzeSampleFrames(
    tone([
      { ms: 200, amp: 0.005 },
      { ms: 8000, amp: 0.4 },
      { ms: 200, amp: 0.005 },
    ]),
    SR,
  );
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 8400,
    segments: [seg(200, 8200)],
    frames,
    target: CLONE_TARGET_RANGES.zipvoice,
  });
  eq(report.verdict, 'good', 'report: Clean and up to standard materials verdict=good');
  eq(report.issues, [], 'report: No question items');
  eq(report.speechMs, 8000, 'report: Effective voice duration');
}

{
  // No speech → error no-speech.
  const frames = analyzeSampleFrames(tone([{ ms: 2000, amp: 0.005 }]), SR);
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 2000,
    segments: [],
    frames,
  });
  eq(report.verdict, 'poor', 'report: No voice verdict=poor');
  eq(report.issues[0]?.code, 'no-speech', 'report: no-speech error');
}

{
  // 2s speech < 3s hard minimum → error too-short.
  const frames = analyzeSampleFrames(tone([{ ms: 2000, amp: 0.4 }]), SR);
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 2000,
    segments: [seg(0, 2000)],
    frames,
  });
  ok(
    report.issues.some((i) => i.code === 'too-short' && i.severity === 'error'),
    `report: <${CLONE_MIN_SPEECH_MS}ms hard block`,
  );
}

{
  // 4s speech: passes zipvoice hard minimum but below Volcengine recommended minimum → warning short-for-engine.
  const frames = analyzeSampleFrames(tone([{ ms: 4000, amp: 0.4 }]), SR);
  const volc = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 4000,
    segments: [seg(0, 4000)],
    frames,
    target: CLONE_TARGET_RANGES.volcengine,
  });
  ok(
    volc.issues.some(
      (i) => i.code === 'short-for-engine' && i.severity === 'warning',
    ),
    'report: Yellow card below engine recommended minimum limit',
  );
  eq(volc.verdict, 'fair', 'report: yellow card verdict=fair');
}

{
  // Low volume: -40dB speech → info low-volume (auto-gained), does not downgrade verdict.
  const frames = analyzeSampleFrames(tone([{ ms: 6000, amp: 0.01 }]), SR);
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 6000,
    segments: [seg(0, 6000)],
    frames,
    target: CLONE_TARGET_RANGES.zipvoice,
  });
  ok(
    report.issues.some((i) => i.code === 'low-volume' && i.severity === 'info'),
    'report: low volume info item',
  );
  ok(report.rmsDb < CLONE_LOW_VOLUME_DB, 'report: rmsDb Reflects voice level');
  eq(report.verdict, 'good', 'report: pure info No downgrade verdict');
}

{
  // Long silence info + low speech ratio warning.
  const frames = analyzeSampleFrames(
    tone([
      { ms: 3500, amp: 0.4 },
      { ms: 4000, amp: 0.005 },
      { ms: 500, amp: 0.4 },
    ]),
    SR,
  );
  const report = buildQualityReport({
    rangeStartMs: 0,
    rangeEndMs: 8000,
    segments: [seg(0, 3500), seg(7500, 8000)],
    frames,
    target: CLONE_TARGET_RANGES.zipvoice,
  });
  ok(
    report.issues.some((i) => i.code === 'long-silence'),
    'report: long mute info',
  );
  ok(
    report.issues.some((i) => i.code === 'low-speech-ratio'),
    'report: Voice proportion yellow card',
  );
  eq(report.longestSilenceMs, 4000, 'report: Longest silence measurement');
}

// ── Automatic selection ────────────────────────────────────────────────────────────────

{
  eq(
    suggestCloneSegment([], 60000, CLONE_TARGET_RANGES.zipvoice),
    null,
    'suggest: No voice segment returned null',
  );
}

{
  // Single 8s speech segment (zipvoice recommended 5–10s): absorbs the whole segment and stops.
  const s = suggestCloneSegment(
    [seg(10000, 18000)],
    60000,
    CLONE_TARGET_RANGES.zipvoice,
  )!;
  eq(s.startMs, 10000 - CLONE_EDGE_PAD_MS, 'suggest: start margin');
  eq(s.endMs, 18000 + CLONE_EDGE_PAD_MS, 'suggest: end margin');
}

{
  // Two candidate windows: fragmented area (long silence) vs coherent area → selects continuous area.
  const scattered = [seg(0, 1500), seg(4000, 5500), seg(9000, 10000)];
  const continuous = [seg(20000, 27000)];
  const s = suggestCloneSegment(
    [...scattered, ...continuous],
    60000,
    CLONE_TARGET_RANGES.zipvoice,
  )!;
  ok(
    s.startMs >= 19000 && s.endMs <= 28000,
    `suggest: Select the continuous area (got ${s.startMs}–${s.endMs})`,
  );
}

{
  // Non-greedy on long audio: 60s continuous speech only takes around the recommended max, not the full hard limit.
  const s = suggestCloneSegment(
    [seg(0, 60000)],
    60000,
    CLONE_TARGET_RANGES.zipvoice,
  )!;
  ok(
    s.endMs - s.startMs <= CLONE_TARGET_RANGES.zipvoice.maxMs,
    `suggest: Long voice calls are within the upper limit (got ${s.endMs - s.startMs}ms)`,
  );
}

{
  // Honest on short clips: file with only 4s speech (below recommended minimum) still produces a suggestion.
  const s = suggestCloneSegment(
    [seg(500, 4500)],
    5000,
    CLONE_TARGET_RANGES.zipvoice,
  );
  ok(!!s, 'suggest: There are still suggestions for short materials');
}

{
  // Volcengine target: absorbs multiple segments up to 25s recommended level.
  const segs = [
    seg(0, 8000),
    seg(8600, 16000),
    seg(16500, 24000),
    seg(24500, 40000),
  ];
  const s = suggestCloneSegment(segs, 60000, CLONE_TARGET_RANGES.volcengine)!;
  ok(
    s.endMs - s.startMs >= 20000 &&
      s.endMs - s.startMs <= CLONE_TARGET_RANGES.volcengine.maxMs,
    `suggest: The volcano window reaches the recommended level (got ${s.endMs - s.startMs}ms)`,
  );
}

{
  // Energy awareness: regions flagged by VAD as speech but with weak level (breathing/far-field, pitfall from 2.4h course recording)
  // should not win -- pure ratio picks the earlier weak segment, while passing frames picks the louder segment.
  const weakThenLoud = tone([
    { ms: 9000, amp: 0.005 }, // -46dB weak "speech"
    { ms: 11000, amp: 0.001 },
    { ms: 9000, amp: 0.4 }, // -9dB clear voice
  ]);
  const frames = analyzeSampleFrames(weakThenLoud, SR);
  const segs = [seg(0, 9000), seg(20000, 29000)];
  const target = CLONE_TARGET_RANGES.zipvoice;
  const plain = suggestCloneSegment(segs, 29000, target)!;
  eq(plain.startMs < 9000, true, 'suggest: Pure ratio selects the earlier weak segment (old behavior)');
  const aware = suggestCloneSegment(segs, 29000, target, frames)!;
  ok(
    aware.startMs >= 19000,
    `suggest: Energy sensing selected loud segment (got ${aware.startMs}–${aware.endMs})`,
  );
}

{
  // speechLevelReferenceDb: 90th percentile falls near the level of the loud segment.
  const mixed = tone([
    { ms: 2000, amp: 0.01 },
    { ms: 8000, amp: 0.4 },
  ]);
  const frames = analyzeSampleFrames(mixed, SR);
  const refDb = speechLevelReferenceDb(frames, [seg(0, 10000)]);
  ok(
    Math.abs(refDb - -9) < 2,
    `suggest: Level reference ≈ sonorous section RMS (got ${refDb.toFixed(1)}dB)`,
  );
}

// ── Silent compression planning ────────────────────────────────────────────────────────────

{
  // No speech segments: keep entire range (caller already blocks no-speech at report level).
  eq(
    planSilenceCompression([], 3000),
    [{ startMs: 0, endMs: 3000 }],
    'plan: No voice segment is retained in its entirety.',
  );
}

{
  // Leading/trailing silence trimmed + internal 2s silence compressed to keep.
  const keeps = planSilenceCompression(
    [seg(1000, 4000), seg(6000, 9000)],
    10000,
  );
  eq(keeps.length, 2, 'plan: Long silence is divided into two reserved areas');
  eq(keeps[0].startMs, 1000 - CLONE_EDGE_PAD_MS, 'plan: Head converges to margin');
  eq(
    keeps[0].endMs,
    4000 + CLONE_SILENCE_KEEP_MS / 2,
    'plan: Leave half of the sound at the end keep',
  );
  eq(
    keeps[1].startMs,
    6000 - CLONE_SILENCE_KEEP_MS / 2,
    'plan: Leave half before the next part of the speech keep',
  );
  eq(keeps[1].endMs, 9000 + CLONE_EDGE_PAD_MS, 'plan: Tail converges to margin');
  // Compression amount: 2000ms silence → 300ms.
  const kept = keeps.reduce((a, k) => a + (k.endMs - k.startMs), 0);
  ok(
    kept < 10000 - (2000 - CLONE_SILENCE_KEEP_MS) + 1,
    'plan: The total duration is shortened by the amount of compression',
  );
}

{
  // Short gap (<= compressAbove) is not split.
  const keeps = planSilenceCompression(
    [seg(500, 2000), seg(2000 + CLONE_SILENCE_COMPRESS_ABOVE_MS - 100, 5000)],
    6000,
  );
  eq(keeps.length, 1, 'plan: Does not open in short gaps');
}

{
  // Boundary clamping: speech segment near 0 does not produce a negative range.
  const keeps = planSilenceCompression([seg(50, 3000)], 3000);
  eq(keeps[0].startMs, 0, 'plan: Starting point clamped to 0');
  eq(keeps[0].endMs, 3000, 'plan: The end point is clamped to the end of the interval');
}

// ── automatic gain ────────────────────────────────────────────────────────────────

{
  eq(computeGainDb(-20, -6), 0, 'gain: Level reaches standard, no gain');
  eq(computeGainDb(-38, -26), 18, 'gain: Raise to target level (sufficient peak headroom)');
  eq(computeGainDb(-40, -10), 9, 'gain: Peak protection clamp');
  eq(computeGainDb(-60, -40), 20, 'gain: Maximum gain clamp');
  eq(computeGainDb(-29.9, -12), 0, 'gain: Not moving on the threshold line');
}

// ── worker tts-config zipvoice branch (pure JS, direct require) ────────────────

// Compiled output is under node_modules/.cache, so relative paths fail; npm run executes from the repository root.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ttsConfig = require(
  require('path').join(
    process.cwd(),
    'extraResources/sherpa/worker/tts-config.js',
  ),
);

{
  const req = {
    modelType: 'zipvoice',
    encoder: '/m/encoder.int8.onnx',
    decoder: '/m/decoder.int8.onnx',
    vocoder: '/m/vocos_24khz.onnx',
    tokens: '/m/tokens.txt',
    dataDir: '/m/espeak-ng-data',
    lexicon: '/m/lexicon.txt',
    numThreads: 4,
  };
  const config = ttsConfig.buildTtsConfig(req);
  eq(
    config.model.zipvoice,
    {
      encoder: '/m/encoder.int8.onnx',
      decoder: '/m/decoder.int8.onnx',
      vocoder: '/m/vocos_24khz.onnx',
      tokens: '/m/tokens.txt',
      dataDir: '/m/espeak-ng-data',
      lexicon: '/m/lexicon.txt',
    },
    'ttsConfig: zipvoice three artifacts + tokens/dataDir/lexicon mapping',
  );
  eq(config.maxNumSentences, 1, 'ttsConfig: Generate the entire section at once');
  ok(
    !('kokoro' in config.model) && !('vits' in config.model),
    'ttsConfig: zipvoice No other model slots',
  );
  const key = ttsConfig.buildTtsCacheKey(req);
  ok(
    key.includes('/m/encoder.int8.onnx') &&
      key.includes('/m/decoder.int8.onnx') &&
      key.includes('/m/vocos_24khz.onnx'),
    'ttsConfig: cacheKey Contains zipvoice three artifacts',
  );
  const key2 = ttsConfig.buildTtsCacheKey({
    ...req,
    vocoder: '/m/other-vocoder.onnx',
  });
  ok(key !== key2, 'ttsConfig: Change vocoder Change cache key');
}

{
  let threw = false;
  try {
    ttsConfig.buildTtsConfig({ modelType: 'unknown' });
  } catch {
    threw = true;
  }
  ok(threw, 'ttsConfig: unknown modelType throw error');
}

// ── Text chunking for clone synthesis (memory safety constraint) ─────────────────────────────────────────

{
  // Chinese number normalization (zipvoice lacks ruleFsts, so Arabic numerals would be read in English).
  const { normalizeChineseCloneText } = ttsConfig;
  for (const [text, language, expected] of [
    ['90%', 'zh', '\u767e\u5206\u4e4b\u4e5d\u5341'],
    ['2026', 'zh', '\u4e8c\u5343\u96f6\u4e8c\u5341\u516d'],
    ['90%', 'en', '90%'],
    [
      'The project is 90% complete, Xiao Ming.',
      'en',
      'The project is 90% complete, Xiao Ming.',
    ],
    [
      'The project is 90% complete, Xiao Ming.',
      undefined,
      'The project is 90% complete, Xiao Ming.',
    ],
    ['price\u306f1500yen\u3067\u3059\u3002', undefined, 'price\u306f1500yen\u3067\u3059\u3002'],
    ['\u4ef7\u683c1,234.56\u5143', 'zh-CN', '\u4ef7\u683c\u4e00\u5343\u4e8c\u767e\u4e09\u5341\u56db\u70b9\u4e94\u516d\u5143'],
    ['\u603b\u989d100,000,000', 'zh', '\u603b\u989d\u4e00\u4ebf'],
    ['\u589e\u957f-3.5%', 'zh', '\u589e\u957f\u8d1f\u767e\u5206\u4e4b\u4e09\u70b9\u4e94'],
    ['\uff19\uff10\uff05', 'zh-Hant', '\u767e\u5206\u4e4b\u4e5d\u5341'],
    ['2026-09-05', 'zh', '\u4e8c\u96f6\u4e8c\u516d\u5e74\u4e5d\u6708\u4e94\u65e5'],
    ['2024/02/29', 'zh', '\u4e8c\u96f6\u4e8c\u56db\u5e74\u4e8c\u6708\u4e8c\u5341\u4e5d\u65e5'],
    ['2026/02/29', 'zh', '2026/02/29'],
    ['\u7535\u8bdd010-12345678', 'zh', '\u7535\u8bdd\u96f6\u4e00\u96f6\uff0c\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b'],
    ['No.007', 'zh', 'No.007'],
    ['Version1.2.3', 'zh', 'Version1.2.3'],
    ['v1.2.3', 'zh', 'v1.2.3'],
    ['address192.168.1.1', 'zh', 'address192.168.1.1'],
    ['https://example.com/v1/2026', 'zh', 'https://example.com/v1/2026'],
    ['Price1,00Yuan', 'zh', 'Price1,00Yuan'],
    ['03/04/2026', 'zh', '03/04/2026'],
    ['\u603b\u8ba19,007,199,254,740,992', 'zh', '\u603b\u8ba19,007,199,254,740,992'],
    ['Emailhello2026@example.com', 'zh', 'Emailhello2026@example.com'],
    ['No.A123and123B', 'zh', 'No.A123and123B'],
    ['time12:30and range10-20', 'zh', 'time12:30and range10-20'],
  ])
    eq(
      normalizeChineseCloneText(text, language),
      expected,
      `nzh: ${language || 'auto'} ${text}`,
    );
  eq(
    normalizeChineseCloneText('\u4eca\u5929\u662f2020\u5e746\u670825\u65e5'),
    '\u4eca\u5929\u662f\u4e8c\u96f6\u4e8c\u96f6\u5e74\u516d\u6708\u4e8c\u5341\u4e94\u65e5',
    'nzh: year digit by digit + Month and day by numerical value',
  );
  eq(
    normalizeChineseCloneText('\u589e\u957f\u4e863.5%'),
    '\u589e\u957f\u4e86\u767e\u5206\u4e4b\u4e09\u70b9\u4e94',
    'nzh: Percent decimal',
  );
  eq(normalizeChineseCloneText('\u536080%'), '\u5360\u767e\u5206\u4e4b\u516b\u5341', 'nzh: Percent integer');
  eq(
    normalizeChineseCloneText('\u5706\u5468\u7387\u7ea6\u7b49\u4e8e3.14'),
    '\u5706\u5468\u7387\u7ea6\u7b49\u4e8e\u4e09\u70b9\u4e00\u56db',
    'nzh: decimal',
  );
  eq(
    normalizeChineseCloneText('\u51711005\u4eba\u53c2\u52a0'),
    '\u5171\u4e00\u5343\u96f6\u4e94\u4eba\u53c2\u52a0',
    'nzh: Thousands of zero padding',
  );
  eq(
    normalizeChineseCloneText('\u7b2c12\u7ae0\u8bb2\u4e86215\u4e2a\u4f8b\u5b50'),
    '\u7b2c\u5341\u4e8c\u7ae0\u8bb2\u4e86\u4e8c\u767e\u4e00\u5341\u4e94\u4e2a\u4f8b\u5b50',
    'nzh: 10-19 Spoken English 10X + Hundreds',
  );
  eq(
    normalizeChineseCloneText('\u7535\u8bdd13800138000'),
    '\u7535\u8bdd\u4e00\u4e09\u516b\u96f6\u96f6\u4e00\u4e09\u516b\u96f6\u96f6\u96f6',
    'nzh: Very long number string digit by digit',
  );
  eq(
    normalizeChineseCloneText('It was released in 2020.'),
    'It was released in 2020.',
    'nzh: None CJK pure foreign language does not work',
  );
  eq(
    normalizeChineseCloneText('\u603b\u989d\u8fbe\u523012\u4e07\u4ebf'),
    '\u603b\u989d\u8fbe\u5230\u5341\u4e8c\u4e07\u4ebf',
    'nzh: numbers+unit word combination',
  );
}

{
  const { splitCloneText, cloneChunkLimit } = ttsConfig;
  eq(splitCloneText(''), [], 'split: empty text');
  eq(splitCloneText('OK\u3002'), ['OK\u3002'], 'split: Sentence as is');
  // Split by sentence punctuation + merge short chunks.
  eq(
    splitCloneText('The first sentence is here\u3002The second sentence follows\u3002good\u3002'),
    ['The first sentence is here\u3002The second sentence follows\u3002good\u3002'],
    'split: Sentences within the upper limit are merged into a single block',
  );
  // Exceeds upper limit (20 CJK): split by sentence punctuation.
  const two = splitCloneText(
    'This is quite a long first sentence taking up sixteen words\u3002this is a long sentence that spans sixteen characters\u3002',
  );
  eq(two.length, 2, 'split: If the upper limit is exceeded, the sentences will be read and cut into two pieces.');
  // Long lines without punctuation (common in subtitles): hard upper limit cutoff.
  const noPunctText =
    '\u6211\u5e0c\u671b\u8fd9\u80fd\u4e0e\u4f60\u542c\u5230\u7684\u5176\u4ed6\u4e8b\u60c5\u4ea7\u751f\u5171\u9e23\u6211\u4f1a\u8bd5\u7740\u5efa\u7acb\u4e00\u4e9b\u8054\u7cfb\u4ee5\u514d\u4f60\u9519\u8fc7\u5b83\u4eec';
  const noPunct = splitCloneText(noPunctText);
  ok(noPunct.length >= 2, 'split: Long lines without punctuation are hard cut');
  ok(
    noPunct.every((s) => {
      let w = 0;
      for (const ch of s) {
        const c = ch.codePointAt(0);
        if (c >= 0x4e00 && c <= 0x9fff) w += 1;
      }
      return w <= 20;
    }),
    'split: per block CJK Not exceeding the upper limit',
  );
  eq(
    noPunct.join(''),
    noPunctText,
    'split: Cut into pieces and piece them back to the original text without loss.',
  );
  // Space-separated lines are split at space breakpoints.
  const spaced = splitCloneText(
    '\u6211\u5e0c\u671b\u8fd9\u80fd\u4e0e\u4f60\u542c\u5230\u7684\u5176\u4ed6\u4e8b\u60c5\u4ea7\u751f\u5171\u9e23 \u6211\u4f1a\u8bd5\u7740\u5efa\u7acb\u4e00\u4e9b\u8054\u7cfb\u4ee5\u514d\u4f60\u9519\u8fc7\u5b83\u4eec',
  );
  ok(spaced.length >= 2, 'split: Space lines are cut by spaces');
  // English counts as 0.25 weight (80 chars ≈ 20 CJK).
  const en = splitCloneText(
    'I want to start with what I call the official dogma of all western industrial societies and the official dogma runs like this',
  );
  ok(en.length >= 2, 'split: long english cut into pieces');
  // Upper bound tightened based on reference duration.
  eq(cloneChunkLimit(8), 20, 'chunkLimit: General reference 20');
  eq(cloneChunkLimit(12.5), 10, 'chunkLimit: Super long-term stock reference halved');
}

// ── Dominant language of text (for cross-lingual clone compensation check) ─────────────────────────────────────

{
  eq(dominantTextLanguage('\u6211\u60f3\u8ddf\u4f60\u804a\u804a\u8fd9\u672c\u4e66'), 'zh', 'lang: Pure Chinese');
  eq(
    dominantTextLanguage("I'm going to talk about this book."),
    'en',
    'lang: Pure English',
  );
  eq(
    dominantTextLanguage('\u8fd9\u672c\u4e66\u53eb\u505a Paradox of Choice'),
    'zh',
    'lang: Mixed Chinese and English (Chinese dominant)',
  );
  eq(
    dominantTextLanguage('Check the README Description in for details and more'),
    'en',
    'lang: English dominates, with a small amount of Chinese still leaning towards English',
  );
  eq(dominantTextLanguage('123 456!'), 'en', 'lang: No letters, no Chinese characters fall back en');
}

// ── Cross-lingual compression correction (character rate closed loop) ───────────────────────────────────────────

{
  eq(cjkCharCount('\u6211\u60f3\u8ddf\u4f60\u804a\u804a\uff0cOK?'), 6, 'cps: CJK Counting ignores punctuation and Latin');
  // Real test case: 16 chars compressed to 1.89s → 8.5 chars/s > 6.5 threshold → corrected to 4.5 chars/s.
  const cps = 16 / 1.89;
  ok(cps > CLONE_ZH_RATE_MAX_CPS, 'cps: Compression scene exceeds threshold');
  const factor = Math.max(
    CLONE_CORRECTIVE_SPEED_MIN,
    CLONE_ZH_RATE_TARGET_CPS / cps,
  );
  ok(
    Math.abs(16 / ((1.89 / factor) * 1) - CLONE_ZH_RATE_TARGET_CPS) < 0.01,
    'cps: atempo After correction, the speed accurately returns to the target',
  );
  // Natural rate does not trigger.
  ok(16 / 3.6 < CLONE_ZH_RATE_MAX_CPS, 'cps: natural rate(4.4 chars/s) not corrected');
  // Extreme compression: lower-bound clamp.
  eq(
    Math.max(CLONE_CORRECTIVE_SPEED_MIN, CLONE_ZH_RATE_TARGET_CPS / 20),
    CLONE_CORRECTIVE_SPEED_MIN,
    'cps: Correction coefficient lower limit clamp',
  );
}

// ── Pure tool for volcano sound reproduction ──────────────────────────────────────────────────────

{
  const h = buildVolcCloneHeaders(' 123456 ', ' tok ', 'req-1');
  eq(h['X-Api-App-Key'], '123456', 'volcClone: appId trim');
  eq(h['X-Api-Access-Key'], 'tok', 'volcClone: accessToken trim');
  eq(h['X-Api-Request-Id'], 'req-1', 'volcClone: requestId pass-through');
}

{
  const body = buildVolcCloneTrainBody('S_abc', 'QkFTRTY0', 'wav', 'zh');
  eq(body.speaker_id, 'S_abc', 'volcClone: speaker_id');
  eq(
    body.audio,
    { data: 'QkFTRTY0', format: 'wav' },
    'volcClone: audio shape (live device test showed audios triggers unmapped key)',
  );
  eq(body.language, 0, 'volcClone: zh → 0');
  eq(body.model_types, [4], 'volcClone: ICL 2.0 = model_types [4]');
  ok(!('extra_params' in body), 'volcClone: The switch is fully closed and does not carry extra_params');
  const body2 = buildVolcCloneTrainBody('S_abc', 'x', 'wav', 'en', {
    denoise: true,
    mss: true,
  });
  eq(body2.language, 1, 'volcClone: en → 1');
  eq(
    body2.extra_params,
    { enable_audio_denoise: true, voice_clone_enable_mss: true },
    'volcClone: Switch on demand',
  );
}

{
  eq(
    parseVolcCloneStatus({ status: 2 }).state,
    'ready',
    'volcClone: status 2 ready',
  );
  eq(
    parseVolcCloneStatus({ status: 4 }).state,
    'ready',
    'volcClone: status 4 ready',
  );
  eq(
    parseVolcCloneStatus({ status: 1 }).state,
    'training',
    'volcClone: status 1 training',
  );
  eq(
    parseVolcCloneStatus({ status: 3 }).state,
    'failed',
    'volcClone: status 3 failed',
  );
  eq(
    parseVolcCloneStatus({ status: 0 }).state,
    'failed',
    'volcClone: status 0 notfound=failed',
  );
  // Multi-shape compatibility and fallback signal.
  eq(
    parseVolcCloneStatus({}).found,
    false,
    'volcClone: missing status → found=false (triggers V1 fallback)',
  );
  eq(
    parseVolcCloneStatus({ BaseResp: { StatusCode: 0 }, status: 2 }).state,
    'ready',
    'volcClone: V1 shape (BaseResp + top-level status)',
  );
  eq(
    parseVolcCloneStatus({ data: { status: 2 } }).state,
    'ready',
    'volcClone: data.status nested pattern',
  );
  eq(
    parseVolcCloneStatus({ speaker_status: [{ status: 4 }] }).state,
    'ready',
    'volcClone: speaker_status List form',
  );
  eq(
    parseVolcCloneStatus({ status: 'Success' }).state,
    'ready',
    'volcClone: string state Success',
  );
  eq(
    parseVolcCloneStatus({ status: 'Training' }).state,
    'training',
    'volcClone: string state Training',
  );
  eq(
    parseVolcCloneStatus({ status: '2' }).state,
    'ready',
    'volcClone: numeric string state',
  );
}

{
  // Synthesis resource routing (same behavior in TTS utils and clone utils).
  eq(
    volcResourceIdForVoice('S_abc123', 'seed-tts-2.0'),
    'seed-icl-2.0',
    'route: S_ timbre cut seed-icl-2.0',
  );
  eq(
    volcResourceIdForVoice('zh_female_vv_uranus_bigtts', 'seed-tts-2.0'),
    'seed-tts-2.0',
    'route: Ordinary sounds use the same configuration',
  );
  eq(
    volcResourceIdForVoice('S_x', undefined),
    'seed-icl-2.0',
    'route: Configuring defaults does not affect clone routes',
  );
  eq(
    volcCloneResourceRoute('S_x', 'seed-tts-1.0'),
    'seed-icl-2.0',
    'route: clone utils Same semantics',
  );
  ok(
    isVolcCloneSpeaker('S_abc') && !isVolcCloneSpeaker('zh_male_x'),
    'route: S_ Judgment',
  );
}

{
  ok(
    volcCloneErrorHint(401, null, 'unauthorized').includes('APP ID'),
    'cloneHint: 401 Point to dual credentials',
  );
  ok(
    volcCloneErrorHint(200, 1109, 'speaker not exist').includes('speaker_id'),
    'cloneHint: Slot does not exist',
  );
  ok(
    volcCloneErrorHint(200, 500, 'training count exceed limit').includes(
      'Training limit reached',
    ),
    'cloneHint: Maximum number of times',
  );
  ok(
    volcCloneErrorHint(200, 45001109, 'WERError audio mismatch').includes(
      'quality',
    ),
    'cloneHint: Audio quality rejected',
  );
  ok(
    !volcCloneErrorHint(
      400,
      45000000,
      'add unmapped key audios to params store: failed to convert',
    ).includes('Quality inspection'),
    'cloneHint: Parameter error class message Contains audio Not misjudged as quality inspection',
  );
}

// ── Extract the remaining training times of the volcano ────────────────────────────────────────────────────

{
  eq(
    extractVolcTrainingTimesLeft({ available_training_times: 14, status: 2 }),
    14,
    'timesLeft: Normal extraction',
  );
  eq(extractVolcTrainingTimesLeft({ status: 2 }), null, 'timesLeft: Default null');
  eq(
    extractVolcTrainingTimesLeft({ available_training_times: -1 }),
    null,
    'timesLeft: Negative values are invalid',
  );
  eq(
    parseVolcCloneStatus({ status: 2, available_training_times: 3 })
      .trainingTimesLeft,
    3,
    'timesLeft: Carrying with status analysis',
  );
}

// ── Absorb by subtitle line selection ────────────────────────────────────────────────────────

{
  const target = CLONE_TARGET_RANGES.zipvoice; // ideal 5–8s, max 10s
  const cues = [
    { startMs: 1000, endMs: 3000, text: 'a' }, // 2s
    { startMs: 3400, endMs: 6000, text: 'b' }, // gap 0.4s, 2.6s
    { startMs: 6500, endMs: 9500, text: 'c' }, // gap 0.5s, 3s → cumulative 7.6s ≥ ideal? 7.6<8 continue
    { startMs: 9900, endMs: 12000, text: 'd' }, // gap 0.4s → window 1000-12150 > 10s Hit the upper limit
    { startMs: 20000, endMs: 22000, text: 'e' }, // gap 8s Disconnect
  ];
  const r = absorbCuesFrom(cues, 0, target)!;
  eq(r.startMs, 850, 'absorb: start margin');
  ok(
    r.endMs >= 9500 && r.endMs - r.startMs <= target.maxMs,
    `absorb: absorbed into c and does not exceed the hard upper limit (got ${r.startMs}–${r.endMs})`,
  );
  // Selecting from cue d: gap to e is 8s, not absorbed.
  const r2 = absorbCuesFrom(cues, 3, target)!;
  ok(r2.endMs <= 12150, 'absorb: Large gap disconnected');
  eq(absorbCuesFrom(cues, 99, target), null, 'absorb: cross-border return null');
  // Stops once accumulated duration reaches recommended max: three 4s cues.
  const longCues = [
    { startMs: 0, endMs: 4000, text: 'x' },
    { startMs: 4200, endMs: 8200, text: 'y' },
    { startMs: 8400, endMs: 12400, text: 'z' },
  ];
  const r3 = absorbCuesFrom(longCues, 0, target)!;
  ok(r3.endMs <= 8400, `absorb: Reach the recommended amount and close the mouth (got ${r3.endMs})`);
}

// ── .svoice Package construction and parsing ────────────────────────────────────────────────────

{
  const voice: ClonedVoice = {
    id: 'cv_x',
    name: 'Test tone',
    engine: 'zipvoice',
    language: 'zh',
    refText: 'Reference text',
    createdAt: 123,
  };
  const pkg = buildSvoicePackage(voice, 'UkVG', 'U0FNUExF');
  eq(pkg.format, 'video-dubbing-voice', 'svoice: format');
  eq(pkg.voice.name, 'Test tone', 'svoice: meta pass-through');
  const parsed = parseSvoicePackage(JSON.parse(JSON.stringify(pkg)));
  ok(parsed.ok, 'svoice: round trip parsing via');

  ok(!parseSvoicePackage(null).ok, 'svoice: null reject');
  ok(
    !parseSvoicePackage({ format: 'other', version: 1 }).ok,
    'svoice: format Rejection for non-compliance',
  );
  ok(!parseSvoicePackage({ ...pkg, version: 99 }).ok, 'svoice: Rejection if version does not match');
  ok(
    !parseSvoicePackage({ ...pkg, refWavBase64: undefined }).ok,
    'svoice: zipvoice Missing reference audio rejected',
  );
  const volcPkg = buildSvoicePackage({
    id: 'cv_y',
    name: 'V',
    engine: 'volcengine',
    language: 'zh',
    speakerId: 'S_abc',
    createdAt: 1,
  });
  ok(parseSvoicePackage(volcPkg).ok, 'svoice: Volcengine package (no reference audio) passes');
  ok(
    !parseSvoicePackage({
      ...volcPkg,
      voice: { ...volcPkg.voice, speakerId: undefined },
    }).ok,
    'svoice: Volcano lacks slots rejection',
  );
  const elevenPkg = buildSvoicePackage({
    id: 'cv_z',
    name: 'E',
    engine: 'elevenlabs',
    language: 'en',
    speakerId: 'pNInz6obpgDQGcFmaJgB',
    createdAt: 1,
  });
  ok(parseSvoicePackage(elevenPkg).ok, 'svoice: EL package (voice_id) passes');
  ok(
    !parseSvoicePackage({
      ...elevenPkg,
      voice: { ...elevenPkg.voice, speakerId: '' },
    }).ok,
    'svoice: EL missing voice_id reject',
  );
}

// ── ElevenLabs IVC Tools ─────────────────────────────────────────────────────

{
  eq(
    buildElevenAddVoiceURL(undefined),
    'https://api.elevenlabs.io/v1/voices/add',
    'eleven: Default base Create endpoint',
  );
  eq(
    buildElevenAddVoiceURL('https://api.elevenlabs.io/v1/'),
    'https://api.elevenlabs.io/v1/voices/add',
    'eleven: Trailing slash normalization',
  );
  eq(
    buildElevenDeleteVoiceURL(undefined, ' abc123 '),
    'https://api.elevenlabs.io/v1/voices/abc123',
    'eleven: Delete endpoint containing trim',
  );
  eq(extractElevenVoiceId({ voice_id: 'xyz' }), 'xyz', 'eleven: voice_id Extract');
  eq(
    extractElevenVoiceId({ requires_verification: false }),
    null,
    'eleven: missing voice_id Return null',
  );
  eq(extractElevenVoiceId(null), null, 'eleven: null load');
  ok(
    elevenCloneErrorHint(401, 'invalid api key').includes('API Key'),
    'elevenHint: 401 Point to credentials',
  );
  ok(
    elevenCloneErrorHint(400, 'voice_limit_reached').includes('slot'),
    'elevenHint: Slot limit',
  );
  ok(
    elevenCloneErrorHint(
      400,
      'Your subscription does not include instant voice cloning. Please upgrade your plan.',
    ).includes('Free tier does not support'),
    'elevenHint: Free package does not include IVC Orientation',
  );
  ok(
    elevenCloneErrorHint(400, 'sample audio too short').includes('Reference audio failed'),
    'elevenHint: Material quality rejected',
  );
  ok(
    elevenCloneErrorHint(500, 'internal').includes('HTTP 500'),
    'elevenHint: Keep the original information',
  );
  // /v1/voices → cloned category filter (excludes premade/professional/generated).
  eq(
    mapElevenClonedVoices({
      voices: [
        { voice_id: 'v1', name: 'Rachel', category: 'premade' },
        { voice_id: 'v2', name: 'my timbre', category: 'cloned' },
        { voice_id: 'v3', name: 'PVC', category: 'professional' },
        { voice_id: 'v4', category: 'cloned' },
        { name: 'no-id', category: 'cloned' },
      ],
    }),
    [
      { id: 'v2', name: 'my timbre' },
      { id: 'v4', name: 'v4' },
    ],
    'elevenList: cloned filter + Dropped name id + missing id skip',
  );
  eq(mapElevenClonedVoices(null), [], 'elevenList: null load');
  eq(mapElevenClonedVoices({ voices: 'x' }), [], 'elevenList: Not an array');
}

// ── Reference text ASR: smallest model heuristic / segment text joining ───────────────────────────────

{
  eq(pickSmallestWhisperModel([]), null, 'pickModel: empty list');
  eq(
    pickSmallestWhisperModel(['large-v3', 'base', 'tiny']),
    'tiny',
    'pickModel: Preference tiny',
  );
  eq(
    pickSmallestWhisperModel(['medium', 'base.en', 'small']),
    'base.en',
    'pickModel: tiny Take if missing base.en',
  );
  eq(
    pickSmallestWhisperModel(['large-v3-turbo', 'small-q5_0']),
    'small-q5_0',
    'pickModel: ggml Quantization suffix alignment small',
  );
  eq(
    pickSmallestWhisperModel(['custom-foo', 'weird']),
    'custom-foo',
    'pickModel: No preference hits the first item',
  );
  eq(
    joinSegmentTexts([{ text: 'hello' }, { text: 'world' }], 'zh'),
    'hello\uFF0Cworld',
    'joinText: Chinese fullwidth comma',
  );
  eq(
    joinSegmentTexts(
      [
        [0, 1, 'hello'],
        [1, 2, 'world'],
      ],
      'en',
    ),
    'hello, world',
    'joinText: English comma + TokenTriple',
  );
  eq(
    joinSegmentTexts([{ text: '  ' }, { text: '' }], 'zh'),
    '',
    'joinText: All empty',
  );
}

// ── Summary ────────────────────────────────────────────────────────────────────

console.log(`\nvoice-clone units: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
