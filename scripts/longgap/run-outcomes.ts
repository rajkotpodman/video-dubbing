/**
 * Subtitle outcome 3-tier real-device verification harness (builtin / whisper.cpp).
 *
 * Purpose (reproducible evidence for subtitle-outcome-presets §3b.5 / §8.2):
 * Prove that the three tiers ("Most accurate text / Balanced / Cleanest & most stable") produce
 * a sensible "fuller, finer <-> cleaner, more stable" gradient on **real audio** -- not just
 * that parameter mapping is correct at the unit-test level.
 *
 * Key design: tier -> underlying parameters go through the **real** resolveEffectiveSettings (outcomePresets.ts),
 * i.e. the system under test itself; whisper invocation and timeline pipeline share the same codepath
 * as run.ts (same parameters, same subtitleSegmentation), so observed differences come solely from the "tier" variable.
 *
 * Builtin 3 tiers (derived from resolveEffectiveSettings):
 *   accurate  Most accurate text    -> VAD off · maxContext=-1               (finest segmentation, fullest text, prone to hallucinate in silence)
 *   balanced  Balanced              -> VAD on  · maxContext=-1               (default)
 *   clean     Cleanest & most stable-> VAD on  · maxContext=0 · anti-repeat  (coarser merge, clean silence, fewer ghosts)
 *
 * Quantified gradient (on "production pipeline full cues"):
 *   - chars     : total subtitle character count (fuller <-> leaner; accurate usually highest)
 *   - dup       : number of "ghost/duplicate" cues identical to the previous line (clean should be lowest)
 *   - inSilence : cues with zero overlap with any speech segment (deep-silence hallucinations; accurate=VAD off usually highest, clean~0)
 *   - cues      : subtitle cue count (accurate finer, clean coarser)
 *   - short     : cues with text >= 2 chars but < 0.8s flash duration (D15 target 0)
 *
 * Prerequisites are the same as run.ts (addon/ggml-silero/sherpa native+worker under extraResources;
 * whisper models ggml-*.bin in LONGGAP_MODELS_DIR; first run auto-synthesizes audio via macOS say).
 *
 * Run: npm run test:longgap:outcomes
 * Tunable env: LONGGAP_LANGS=en           LONGGAP_MODELS=base-q8_0
 *              LONGGAP_VARIANTS=clean,music  LONGGAP_OUTCOMES=accurate,balanced,clean
 *              LONGGAP_MODELS_DIR=/path     LONGGAP_OUT_DIR=...
 */
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { Worker } from 'worker_threads';
import {
  tokensToTriples,
  groupTokenCues,
  clampTriplesToSpeechSegments,
  clampCuesToDominantSegments,
  dropCuesInDeepSilence,
  vadSegmentsToSpeech,
  mergeShortCues,
  enforceMinDisplayDuration,
  type TokenTriple,
} from '../../main/helpers/subtitleSegmentation';
import {
  resolveEffectiveSettings,
  type SubtitleOutcome,
} from '../../main/helpers/engines/outcomePresets';
import {
  LONGGAP_FIXTURES,
  designedSilenceSeconds,
  type LongGapFixture,
} from './fixtures';
import { ensureAudio, ensureMusicAudio, REPO_ROOT } from './gen-audio';

const EXTRA = path.join(REPO_ROOT, 'extraResources');
const ADDON = path.join(EXTRA, 'addons', 'addon.node');
const GGML_VAD = path.join(EXTRA, 'ggml-silero-v6.2.0.bin');
const SILERO_ONNX = path.join(EXTRA, 'sherpa', 'vad', 'silero_vad.onnx');
const SHERPA_LIB_DIR = path.join(EXTRA, 'sherpa', 'native', 'darwin-arm64');
const WORKER = path.join(EXTRA, 'sherpa', 'worker', 'sherpa-worker.js');

const MODELS_DIR =
  process.env.LONGGAP_MODELS_DIR ||
  '/Users/xiaodong/Downloads/translate/models';
const OUT_DIR =
  process.env.LONGGAP_OUT_DIR || path.join(REPO_ROOT, '.longgap', 'out');
// By default only runs en + base-q8_0 (fast) for quick evidence collection; enable more languages/models via env as needed.
const LANGS = (process.env.LONGGAP_LANGS || 'en')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MODELS = (process.env.LONGGAP_MODELS || 'base-q8_0')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const VARIANTS = (process.env.LONGGAP_VARIANTS || 'clean,music')
  .split(',')
  .map((s) => s.trim())
  .filter((v) => v === 'clean' || v === 'music') as Variant[];
// Only verify the 3 preset tiers (custom is not a preset and does not participate in gradient comparison, so exclude it).
const TIER_ORDER: SubtitleOutcome[] = ['accurate', 'balanced', 'clean'];
const OUTCOMES = (process.env.LONGGAP_OUTCOMES || 'accurate,balanced,clean')
  .split(',')
  .map((s) => s.trim())
  .filter((o): o is SubtitleOutcome => (TIER_ORDER as string[]).includes(o))
  .sort((a, b) => TIER_ORDER.indexOf(a) - TIER_ORDER.indexOf(b));

type Seg = { start: number; end: number };
type Variant = 'clean' | 'music';

const TIER_LABEL: Record<SubtitleOutcome, string> = {
  accurate: 'The text is the most accurate',
  balanced: 'equilibrium    ',
  clean: 'The cleanest and most stable',
  custom: 'Customize  ',
};

// ---------- whisper addon (mirrors addonLoader.tryLoadCandidate; same as run.ts) ----------
function loadWhisper(): (p: Record<string, unknown>) => Promise<any> {
  const mod: any = { exports: { whisper: null } };
  process.dlopen(mod, ADDON);
  if (typeof mod.exports.whisper !== 'function') {
    throw new Error('addon exports no whisper()');
  }
  return promisify(mod.exports.whisper);
}

// Same parameters as run.ts, plus maxContext (one of the tier differentiators). VAD sensitivity is independent of tier for builtin
// and stays at the Standard default (tier-mapped VAD sensitivity is a sherpa concern; see design D9).
function whisperParams(
  model: string,
  maxLen: number,
  vad: boolean,
  maxContext: number,
  lang: string,
  wav: string,
): Record<string, unknown> {
  return {
    language: lang,
    model: path.join(MODELS_DIR, `ggml-${model}.bin`),
    fname_inp: wav,
    use_gpu: true,
    flash_attn: false,
    no_prints: true,
    comma_in_time: false,
    translate: false,
    no_timestamps: false,
    audio_ctx: 0,
    // Native segment-aware per-token output (same as builtinEngine): token_timestamps + max_len=0.
    token_timestamps: true,
    max_len: maxLen,
    print_progress: false,
    max_context: maxContext,
    vad,
    vad_model: GGML_VAD,
    vad_threshold: 0.5,
    vad_min_speech_duration_ms: 250,
    vad_min_silence_duration_ms: 100,
    vad_max_speech_duration_s: 0,
    vad_speech_pad_ms: 200,
    vad_samples_overlap: 0.1,
  };
}

// ---------- Silero boundaries: run the real worker detectSpeech (same as run.ts) ----------
function sileroSegments(wav: string): Promise<Seg[]> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, {
      env: {
        ...process.env,
        SHERPA_ONNX_LIB_DIR: SHERPA_LIB_DIR,
        PATH: `${SHERPA_LIB_DIR}${path.delimiter}${process.env.PATH ?? ''}`,
        DYLD_LIBRARY_PATH: `${SHERPA_LIB_DIR}${path.delimiter}${
          process.env.DYLD_LIBRARY_PATH ?? ''
        }`,
        LD_LIBRARY_PATH: `${SHERPA_LIB_DIR}${path.delimiter}${
          process.env.LD_LIBRARY_PATH ?? ''
        }`,
      },
    });
    const timer = setTimeout(() => {
      w.terminate();
      reject(new Error('silero worker timeout'));
    }, 120000);
    w.on('message', (msg: any) => {
      if (msg.type === 'done') {
        clearTimeout(timer);
        w.terminate();
        resolve((msg.segments || []) as Seg[]);
      } else if (msg.type === 'error') {
        clearTimeout(timer);
        w.terminate();
        reject(new Error(msg.message));
      }
    });
    w.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    w.postMessage({
      type: 'detectSpeech',
      id: 'v1',
      audioFile: wav,
      vadModel: SILERO_ONNX,
      params: {
        vad_threshold: 0.5,
        vad_min_speech_duration_ms: 250,
        vad_min_silence_duration_ms: 100,
        vad_max_speech_duration_s: 0,
      },
    });
  });
}

// ---------- Energy boundaries (inline, same as run.ts) ----------
const FRAME_MS = 20;
const ENERGY_BRIDGE_SILENCE_SECONDS = 0.2;
const ENERGY_MIN_SPEECH_SECONDS = 0.12;
function percentile(sorted: number[], ratio: number): number {
  const i = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round((sorted.length - 1) * ratio)),
  );
  return sorted[i];
}
function thresholdDb(frameDb: number[]): number {
  const sorted = frameDb
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!sorted.length) return -50;
  return Math.max(
    Math.min(percentile(sorted, 0.15) + 12, percentile(sorted, 0.95) - 6),
    -55,
  );
}
function energySegments(wav: string): Seg[] {
  const buf = fs.readFileSync(wav);
  const sampleRate = buf.readUInt32LE(24);
  const channels = buf.readUInt16LE(22);
  const dataOffset = 44;
  const dataSize = buf.length - 44;
  const samplesPerFrame = Math.max(
    1,
    Math.round((sampleRate * FRAME_MS) / 1000),
  );
  const fd = samplesPerFrame / sampleRate;
  const bytesPerFrameSample = 2 * channels;
  const sampleFrames = Math.floor(dataSize / bytesPerFrameSample);
  const frameCount = Math.ceil(sampleFrames / samplesPerFrame);
  const frameDb: number[] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const first = frame * samplesPerFrame;
    const last = Math.min(sampleFrames, first + samplesPerFrame);
    let sum = 0;
    let n = 0;
    for (let sf = first; sf < last; sf += 1) {
      for (let c = 0; c < channels; c += 1) {
        const off = dataOffset + (sf * channels + c) * 2;
        if (off + 2 > dataOffset + dataSize) break;
        const s = buf.readInt16LE(off) / 32768;
        sum += s * s;
        n += 1;
      }
    }
    frameDb.push(
      20 * Math.log10(Math.max(Math.sqrt(sum / Math.max(n, 1)), 1e-8)),
    );
  }
  const th = thresholdDb(frameDb);
  const bridgeFrames = Math.round(ENERGY_BRIDGE_SILENCE_SECONDS / fd);
  const raw: Seg[] = [];
  let runStart = -1;
  for (let i = 0; i < frameDb.length; i += 1) {
    const speech = frameDb[i] >= th;
    if (speech && runStart < 0) runStart = i;
    else if (!speech && runStart >= 0) {
      raw.push({ start: runStart * fd, end: i * fd });
      runStart = -1;
    }
  }
  if (runStart >= 0)
    raw.push({ start: runStart * fd, end: frameDb.length * fd });
  const bridged: Seg[] = [];
  for (const seg of raw) {
    const prev = bridged[bridged.length - 1];
    if (prev && seg.start - prev.end < bridgeFrames * fd) prev.end = seg.end;
    else bridged.push({ ...seg });
  }
  return bridged.filter((s) => s.end - s.start >= ENERGY_MIN_SPEECH_SECONDS);
}

// ---------- SRT / indicator tools ----------
function parseTime(t?: string): number | null {
  if (!t) return null;
  const parts = t.trim().replace(',', '.').split(':').map(Number);
  if (parts.some((x) => Number.isNaN(x))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}
function fmt(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const p = (v: number, l = 2) => String(v).padStart(l, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(
    Math.floor(ms / 1000) % 60,
  )},${p(ms % 1000, 3)}`;
}
function toSrt(cues: TokenTriple[]): string {
  return (
    cues
      .map((c, i) => {
        const s = parseTime(c[0]) ?? 0;
        const e = parseTime(c[1]) ?? 0;
        return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\n${(c[2] || '').trim()}\n`;
      })
      .join('\n') + '\n'
  );
}
function gapCount(cues: TokenTriple[], minGap = 0.4): number {
  let g = 0;
  for (let i = 1; i < cues.length; i += 1) {
    const prevEnd = parseTime(cues[i - 1][1]) ?? 0;
    const curStart = parseTime(cues[i][0]) ?? 0;
    if (curStart - prevEnd > minGap) g += 1;
  }
  return g;
}
/** Cues with zero overlap with any speech segment (entire line falls in silence) -- suspected deep-silence hallucinations. */
function silenceCueCount(cues: TokenTriple[], segs: Seg[]): number {
  const overlaps = (s: number, e: number) =>
    segs.some((seg) => Math.min(e, seg.end) - Math.max(s, seg.start) > 0.01);
  return cues.filter((c) => {
    const s = parseTime(c[0]) ?? 0;
    const e = parseTime(c[1]) ?? 0;
    return e > s && !overlaps(s, e);
  }).length;
}
/** Too-short cues with text >= 2 chars but display duration < minDur seconds (flash by, D15 target 0). */
function shortCueCount(cues: TokenTriple[], minDur = 0.8): number {
  let n = 0;
  for (const c of cues) {
    const s = parseTime(c[0]) ?? 0;
    const e = parseTime(c[1]) ?? 0;
    const hasText = (c[2] || '').trim().length >= 2;
    if (e > s && hasText && e - s < minDur) n += 1;
  }
  return n;
}
/** Total subtitle character count (excluding whitespace): direct signal for fuller vs. leaner output. */
function totalChars(cues: TokenTriple[]): number {
  return cues.reduce((a, c) => a + (c[2] || '').replace(/\s+/g, '').length, 0);
}
/** Number of cues with identical text to the previous cue (ghost/duplicate): clean anti-duplication should minimize this. */
function dupCueCount(cues: TokenTriple[]): number {
  let n = 0;
  for (let i = 1; i < cues.length; i += 1) {
    const prev = (cues[i - 1][2] || '').trim();
    const cur = (cues[i][2] || '').trim();
    if (cur && cur === prev) n += 1;
  }
  return n;
}

interface Row {
  lang: string;
  variant: Variant;
  model: string;
  outcome: SubtitleOutcome;
  vad: boolean;
  maxContext: number;
  cues: number;
  chars: number;
  dup: number;
  inSilence: number;
  short: number;
}

function num(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

async function runGroup(
  whisper: (p: Record<string, unknown>) => Promise<any>,
  fix: LongGapFixture,
  variant: Variant,
  model: string,
  segments: Seg[],
  rows: Row[],
): Promise<void> {
  const wav = variant === 'music' ? musicWav(fix) : cleanWav(fix);
  console.log(`\n#### ${fix.lang}/${variant}/${model} ####`);
  console.log('  outcome      VAD  ctx  cues  chars  dup  inSilence  short');
  for (const outcome of OUTCOMES) {
    // Run real SUT: tier -> low-level parameters.
    const eff = resolveEffectiveSettings(
      { subtitleOutcome: outcome, transcriptionEngine: 'builtin' },
      {},
    );
    const vad = eff.useVAD !== false;
    const reduceRep = eff.reduceRepetition === true;
    // Mirrors builtinEngine: reduceRepetition on -> max_context=0, otherwise use derived maxContext.
    const maxContext = reduceRep ? 0 : num(eff.maxContext, -1);

    let triples: TokenTriple[] = [];
    let internalSpeech: Seg[] = [];
    try {
      const r = await whisper(
        whisperParams(model, 0, vad, maxContext, fix.lang, wav),
      );
      internalSpeech = vadSegmentsToSpeech(
        (r?.vadSegments || []) as Array<{ t0: number; t1: number }>,
      );
      triples = tokensToTriples(
        (r?.tokens || []) as Array<{ text: string; t0: number; t1: number }>,
      );
      if (triples.length === 0 && Array.isArray(r?.transcription)) {
        triples = r.transcription as TokenTriple[];
      }
    } catch (e) {
      console.log(`  ${TIER_LABEL[outcome]}  run failed: ${e}`);
      continue;
    }
    const groupOnly = groupTokenCues(triples);
    // Same branch as builtinEngine: VAD on -> token-level clamping back into VAD segments; VAD off (Most accurate) -> token timing
    // is fully linear; use energy segments instead for cue-level dominant-segment clamping + deep-silence drop (without splitting words).
    let refined: TokenTriple[];
    if (internalSpeech.length > 0) {
      refined = mergeShortCues(
        groupTokenCues(clampTriplesToSpeechSegments(triples, internalSpeech)),
      );
    } else {
      const energy = energySegments(wav);
      refined = energy.length
        ? dropCuesInDeepSilence(
            mergeShortCues(clampCuesToDominantSegments(groupOnly, energy)),
            energy,
          )
        : mergeShortCues(groupOnly);
    }
    const full = enforceMinDisplayDuration(refined);
    const row: Row = {
      lang: fix.lang,
      variant,
      model,
      outcome,
      vad,
      maxContext,
      cues: full.length,
      chars: totalChars(full),
      dup: dupCueCount(full),
      inSilence: silenceCueCount(full, segments),
      short: shortCueCount(full),
    };
    rows.push(row);
    console.log(
      `  ${TIER_LABEL[outcome]}  ${(vad ? 'on ' : 'off').padEnd(3)}  ${String(
        maxContext,
      ).padStart(3)}  ${String(row.cues).padStart(4)}  ${String(
        row.chars,
      ).padStart(5)}  ${String(row.dup).padStart(3)}  ${String(
        row.inSilence,
      ).padStart(9)}  ${String(row.short).padStart(5)}`,
    );
    const tag = `${fix.lang}.${variant}.${model}.tier-${outcome}`;
    fs.writeFileSync(
      path.join(OUT_DIR, `${tag}.grouponly.srt`),
      toSrt(groupOnly),
    );
    fs.writeFileSync(path.join(OUT_DIR, `${tag}.full.srt`), toSrt(full));
  }
}

function cleanWav(fix: LongGapFixture): string {
  return ensureAudio(fix);
}
function musicWav(fix: LongGapFixture): string {
  return ensureMusicAudio(fix);
}

async function boundariesFor(wav: string): Promise<Seg[]> {
  let silero: Seg[] = [];
  try {
    silero = await sileroSegments(wav);
  } catch (e) {
    console.log(`  Silero FAILED -> ${e} (fallback to energy method)`);
  }
  return silero.length ? silero : energySegments(wav);
}

// ---------- Gradient determination ----------
function verdict(rows: Row[]): void {
  console.log(
    '\n\n======== Three-tier gradient verdict (accurate should be fuller/finer, clean should be cleaner) ========',
  );
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.lang}/${r.variant}/${r.model}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  let held = 0;
  let total = 0;
  for (const [k, grp] of groups) {
    const a = grp.find((r) => r.outcome === 'accurate');
    const c = grp.find((r) => r.outcome === 'clean');
    if (!a || !c) {
      console.log(`  ${k}: missing tiers (need accurate + clean), skip`);
      continue;
    }
    total += 1;
    // Fuller: accurate char count >= clean; Finer: accurate cue count >= clean.
    const fuller = a.chars >= c.chars;
    const finer = a.cues >= c.cues;
    // Cleaner: clean silence hallucinations and duplicates <= accurate.
    const cleanerSilence = c.inSilence <= a.inSilence;
    const cleanerDup = c.dup <= a.dup;
    const ok = (fuller || finer) && cleanerSilence && cleanerDup;
    if (ok) held += 1;
    const mark = (b: boolean) => (b ? '✓' : '✗');
    console.log(
      `  ${k}: ${ok ? 'PASS' : 'WARN'}  ` +
        `More complete chars ${a.chars}→${c.chars} ${mark(fuller)} | ` +
        `finer cues ${a.cues}→${c.cues} ${mark(finer)} | ` +
        `cleaner inSilence ${a.inSilence}→${c.inSilence} ${mark(
          cleanerSilence,
        )} · dup ${a.dup}→${c.dup} ${mark(cleanerDup)}`,
    );
  }
  console.log(
    `\n  Conclusion: ${held}/${total} group(s) exhibit the expected gradient (accurate -> clean: fuller/finer vs. cleaner).`,
  );
  console.log(
    '  Note: clean (speech-only) variant usually has inSilence=0 so contrast is subtle; music variant best demonstrates "no hallucinations in silence".',
  );
  console.log(
    '  This is directional evidence on real audio (not a hard assertion); WARN means that group did not widen the gap on one metric -- inspect the SRT manually.',
  );
}

// ---------- main ----------
(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`addon: ${ADDON}`);
  console.log(`models dir: ${MODELS_DIR}`);
  console.log(
    `langs: ${LANGS.join(', ')}  models: ${MODELS.join(
      ', ',
    )}  variants: ${VARIANTS.join(', ')}  outcomes: ${OUTCOMES.join(', ')}`,
  );
  if (!fs.existsSync(ADDON)) {
    throw new Error(
      `whisper addon missing: ${ADDON} (please build locally / place in extraResources first)`,
    );
  }
  if (!OUTCOMES.length) {
    throw new Error(
      'LONGGAP_OUTCOMES did not match any tier (accurate/balanced/clean)',
    );
  }
  const whisper = loadWhisper();
  const fixtures = LONGGAP_FIXTURES.filter((f) => LANGS.includes(f.lang));
  if (!fixtures.length) {
    throw new Error(`LONGGAP_LANGS=${LANGS.join(',')} did not match any fixture`);
  }
  const rows: Row[] = [];
  for (const fix of fixtures) {
    console.log(
      `\n\n################ ${fix.label} (${fix.lang}) Silent design≈${designedSilenceSeconds(
        fix,
      ).toFixed(0)}s ################`,
    );
    for (const variant of VARIANTS) {
      const wav = variant === 'music' ? musicWav(fix) : cleanWav(fix);
      const segments = await boundariesFor(wav);
      const totalSpeech = segments.reduce(
        (acc, s) => acc + (s.end - s.start),
        0,
      );
      const audioEnd = segments.reduce((acc, s) => Math.max(acc, s.end), 0);
      console.log(
        `\n==== ${variant}: ${segments.length} speech segment, speech≈${totalSpeech.toFixed(
          1,
        )}s, silence≈${(audioEnd - totalSpeech).toFixed(1)}s ====`,
      );
      for (const model of MODELS) {
        const modelFile = path.join(MODELS_DIR, `ggml-${model}.bin`);
        if (!fs.existsSync(modelFile)) {
          console.log(`#### ${model}: SKIP (missing ${modelFile})`);
          continue;
        }
        await runGroup(whisper, fix, variant, model, segments, rows);
      }
    }
  }
  verdict(rows);
  console.log(`\nSRT (tier-*) written to ${OUT_DIR}`);
})().catch((e) => {
  console.error('longgap outcomes harness error:', e);
  process.exit(1);
});
