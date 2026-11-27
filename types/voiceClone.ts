/**
 * Voice clone (My Voices) type definitions (shared by creation wizard / quality check pipeline / voice management).
 *
 * Pure types/constants (no electron / fs dependencies); directly importable by main, renderer, and test:dubbing.
 */

/** Clone engine: local zipvoice zero-shot / Volcengine Clone 2.0 cloud training / ElevenLabs instant voice cloning. */
export type VoiceCloneEngine = 'zipvoice' | 'volcengine' | 'elevenlabs';

/** Cloud training status (zipvoice is ready immediately upon creation and has no such status). */
export type VoiceCloneTrainStatus = 'training' | 'ready' | 'failed';

/** User-created cloned voice entity (store key `clonedVoices`). */
export interface ClonedVoice {
  /** `cv_<uuid>`, stable cross-engine identifier (workbench voiceId references it with the `clone:<id>` prefix). */
  id: string;
  name: string;
  engine: VoiceCloneEngine;
  /** Reference audio language (zipvoice bilingual model supports zh/en; Volcengine follows the training language). */
  language: 'zh' | 'en';
  /** zipvoice: processed reference audio (userData/voiceClones/<id>/ref.wav). */
  refWavPath?: string;
  /** zipvoice: exact transcript of the reference audio (mismatch with audio degrades quality significantly). */
  refText?: string;
  /** Volcengine: voice slot ID purchased in the console (starts with S_). */
  speakerId?: string;
  /** Volcengine: bound Doubao TTS provider instance ID (for synthesis/query auth). */
  providerId?: string;
  trainStatus?: VoiceCloneTrainStatus;
  /** Training failure reason (when trainStatus = 'failed'). */
  trainError?: string;
  /** Volcengine: remaining training attempts for this slot (backfilled by status query). */
  volcTrainingTimesLeft?: number;
  /** Preview sample wav (auto-synthesized after creation completes). */
  sampleWavPath?: string;
  /** Quality check snapshot taken during creation. */
  quality?: VoiceQualityReport;
  /** Original source file (for display). */
  sourceFile?: string;
  createdAt: number;
}

// ── Quality Check Report ────────────────────────────────────────────────────

export type VoiceQualityVerdict = 'good' | 'fair' | 'poor';

/**
 * Quality check issue codes (i18n message keys and fix suggestions are mapped by code in the UI layer):
 * error = blocks creation; warning = allowed with caution; info = notice of automatic processing.
 */
export type VoiceQualityIssueCode =
  | 'no-speech' // No speech detected
  | 'too-short' // Effective speech < hard minimum (unusable by either engine)
  | 'short-for-engine' // Below recommended minimum for the selected engine
  | 'low-snr' // High noise / unclear voice
  | 'clipping' // Clipping (recording overload)
  | 'low-volume' // Volume too low (auto-gained during prepare)
  | 'low-speech-ratio' // Low speech ratio (still low after auto-trim fallback)
  | 'long-silence'; // Contains long silence (auto-compressed during prepare)

export interface VoiceQualityIssue {
  code: VoiceQualityIssueCode;
  severity: 'error' | 'warning' | 'info';
  /** Numeric context (for UI message formatting): duration in ms / SNR in dB / ratio, etc., depending on code semantics. */
  value?: number;
}

/** Selection quality check report (output of analyze; re-measured once on the final artifact after prepare and archived). */
export interface VoiceQualityReport {
  /** Total selection duration. */
  durationMs: number;
  /** Effective speech duration (union of VAD segments). */
  speechMs: number;
  /** speechMs / durationMs. */
  speechRatio: number;
  /** Longest silence within the selection (ms). */
  longestSilenceMs: number;
  /** Average speech frame level (dBFS). */
  rmsDb: number;
  /** Peak level (dBFS). */
  peakDb: number;
  /** Ratio of near-full-scale samples (0..1). */
  clippingRatio: number;
  /** Estimated SNR from energy difference between speech and non-speech frames (dB; capped when no noise frames exist). */
  snrDb: number;
  verdict: VoiceQualityVerdict;
  issues: VoiceQualityIssue[];
}

/** Auto-selected segment suggestion (ms, relative to source media). */
export interface CloneSegmentSuggestion {
  startMs: number;
  endMs: number;
  /** Window score (for debugging/sorting; not shown in UI). */
  score: number;
}

// ── Engine Parameters ───────────────────────────────────────────────────────

export interface CloneTargetRange {
  /** Hard minimum (effective speech ms): creation is blocked below this value. */
  minSpeechMs: number;
  /** Recommended minimum: triggers a warning about degraded quality below this value. */
  idealMinMs: number;
  /** Recommended maximum (target window for auto-selection). */
  idealMaxMs: number;
  /** Hard maximum: truncated automatically beyond this (Volcengine server-side also truncates >30s). */
  maxMs: number;
}

/**
 * Reference audio duration ranges (by engine):
 * - zipvoice: officially recommends short references (too long slows inference and degrades quality); also a hard constraint --
 *   flow-matching memory grows quadratically with (reference + target) sequence length; in Electron,
 *   a 12.5s reference measured ~1.5GB peak and hit the PartitionAlloc single-block limit (SIGTRAP),
 *   so the upper limit is tightened to 10s (8s sweet spot);
 * - Volcengine Clone 2.0: official best practice is 10-30s; too short (<10s) degrades quality;
 * - ElevenLabs IVC: officially recommends 1-2 minutes of material, capped at 3 minutes.
 */
export const CLONE_TARGET_RANGES: Record<VoiceCloneEngine, CloneTargetRange> = {
  zipvoice: {
    minSpeechMs: 3000,
    idealMinMs: 5000,
    idealMaxMs: 8000,
    maxMs: 10000,
  },
  volcengine: {
    minSpeechMs: 5000,
    idealMinMs: 10000,
    idealMaxMs: 25000,
    maxMs: 30000,
  },
  elevenlabs: {
    minSpeechMs: 5000,
    idealMinMs: 30000,
    idealMaxMs: 120000,
    maxMs: 180000,
  },
};

/**
 * Rough detection of dominant text language (by CJK character ratio): used for wizard language auto-fill and persisting voice language.
 */
export function dominantTextLanguage(text: string): 'zh' | 'en' {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      cjk += 1;
    } else if (
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      latin += 1;
    }
  }
  // Chinese has high information density (~1 char ~ 1 word), so a small amount of CJK dominates.
  return cjk * 3 >= latin ? (cjk > 0 ? 'zh' : 'en') : 'en';
}

/** CJK character count (used for speaking-rate feedback in clone synthesis). */
export function cjkCharCount(text: string): number {
  let n = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      n += 1;
    }
  }
  return n;
}

/**
 * Chinese speaking-rate feedback thresholds for clone synthesis (cross-lingual compression correction):
 * ZipVoice predicts target duration from reference audio priors; when reference/text languages mismatch
 * (English reference + Chinese text), duration is severely under-predicted -- in testing, 43 Chinese characters
 * were compressed to 3.7s (11.6 chars/s, unintelligible), whereas the same text with a Chinese reference took
 * 8.8s (4.9 chars/s). Fixed speed compensation is unworkable (measured compensation drifts with reference length),
 * so a closed loop is used instead: synthesize at 1.0x -> if measured char rate exceeds MAX, classify as "compressed"
 * -> re-synthesize once with corrective speed = TARGET / measured (corrected duration ~ charCount / TARGET,
 * independent of reference). Natural Chinese is 3.5-5.5 chars/s.
 */
export const CLONE_ZH_RATE_MAX_CPS = 6.5;
export const CLONE_ZH_RATE_TARGET_CPS = 4.5;
/** Lower bound for corrective speed (extreme compression 4.5/11.6 ~ 0.39; prevents distortion from extreme values). */
export const CLONE_CORRECTIVE_SPEED_MIN = 0.35;

// ── Segment Selection by Subtitle Cue (Wizard Step 2, when source has subtitles) ──

export interface SubtitleCueLite {
  startMs: number;
  endMs: number;
  text: string;
}

/** Gaps exceeding this value are treated as a context break and no longer absorbed. */
export const CUE_ABSORB_MAX_GAP_MS = 2000;

/**
 * Absorb subsequent adjacent cues starting from the clicked subtitle cue to form a selection:
 * continues only while cue gap <= maxGapMs, stops if window hits the engine hard max,
 * and closes once accumulated cue duration reaches the recommended max (without being greedy).
 * Leaves 150ms padding at start and end. If the clicked cue itself exceeds the max, truncates to max.
 */
export function absorbCuesFrom(
  cues: SubtitleCueLite[],
  index: number,
  target: CloneTargetRange,
  maxGapMs = CUE_ABSORB_MAX_GAP_MS,
): { startMs: number; endMs: number } | null {
  const first = cues[index];
  if (!first) return null;
  const pad = 150;
  const startMs = Math.max(0, first.startMs - pad);
  let endMs = first.endMs;
  let speech = first.endMs - first.startMs;
  for (let i = index + 1; i < cues.length; i += 1) {
    const cue = cues[i];
    const gap = cue.startMs - endMs;
    if (gap > maxGapMs) break;
    const candidateEnd = cue.endMs + pad;
    if (candidateEnd - startMs > target.maxMs) break;
    endMs = cue.endMs;
    speech += cue.endMs - cue.startMs;
    if (speech >= target.idealMaxMs) break;
  }
  return {
    startMs,
    endMs: Math.min(startMs + target.maxMs, endMs + pad),
  };
}

/** Cloned voice prefix for workbench voiceId (`clone:<ClonedVoice.id>`). */
export const CLONE_VOICE_PREFIX = 'clone:';

export function isCloneVoiceId(voiceId: string | undefined): boolean {
  return !!voiceId && voiceId.startsWith(CLONE_VOICE_PREFIX);
}

export function cloneIdFromVoiceId(voiceId: string): string {
  return voiceId.slice(CLONE_VOICE_PREFIX.length);
}

export function voiceIdOfClone(cloneId: string): string {
  return `${CLONE_VOICE_PREFIX}${cloneId}`;
}

// ── Voice Import / Export (.svoice single-file package) ─────────────────────

export const SVOICE_FORMAT = 'video-dubbing-voice';
export const SVOICE_VERSION = 1;
export const SVOICE_EXT = 'svoice';

/** .svoice package structure: metadata + reference text/quality snapshot + wav data (base64). */
export interface SvoicePackage {
  format: typeof SVOICE_FORMAT;
  version: number;
  voice: {
    name: string;
    engine: VoiceCloneEngine;
    language: 'zh' | 'en';
    refText?: string;
    /** Volcengine: voice slot ID reusable across devices under the same account. */
    speakerId?: string;
    quality?: VoiceQualityReport;
    createdAt: number;
  };
  refWavBase64?: string;
  sampleWavBase64?: string;
}

/** Package builder (wav data is read from disk and converted to base64 by the caller). */
export function buildSvoicePackage(
  voice: ClonedVoice,
  refWavBase64?: string,
  sampleWavBase64?: string,
): SvoicePackage {
  return {
    format: SVOICE_FORMAT,
    version: SVOICE_VERSION,
    voice: {
      name: voice.name,
      engine: voice.engine,
      language: voice.language,
      refText: voice.refText,
      speakerId: voice.speakerId,
      quality: voice.quality,
      createdAt: voice.createdAt,
    },
    refWavBase64,
    sampleWavBase64,
  };
}

/** parseSvoicePackage result (single interface with optional fields -- discriminated union narrowing is unreliable under the project's non-strict tsconfig). */
export interface SvoiceParseResult {
  ok: boolean;
  pkg?: SvoicePackage;
  error?: string;
}

/** Parse and validate: structure / version / required engine fields (zipvoice requires reference pair; Volcengine requires slot ID). */
export function parseSvoicePackage(payload: unknown): SvoiceParseResult {
  const p = payload as SvoicePackage | null;
  if (!p || typeof p !== 'object' || p.format !== SVOICE_FORMAT) {
    return { ok: false, error: 'format' };
  }
  if (p.version !== SVOICE_VERSION) {
    return { ok: false, error: `version ${p.version}` };
  }
  const v = p.voice;
  if (!v || typeof v.name !== 'string' || !v.name.trim()) {
    return { ok: false, error: 'name' };
  }
  if (
    v.engine !== 'zipvoice' &&
    v.engine !== 'volcengine' &&
    v.engine !== 'elevenlabs'
  ) {
    return { ok: false, error: 'engine' };
  }
  if (v.language !== 'zh' && v.language !== 'en') {
    return { ok: false, error: 'language' };
  }
  if (v.engine === 'zipvoice' && (!p.refWavBase64 || !v.refText?.trim())) {
    return { ok: false, error: 'reference' };
  }
  // Cloud cloning (Volcengine/EL): the voice is a cloud asset, so speakerId/voice_id is required.
  if (v.engine !== 'zipvoice' && !v.speakerId?.trim()) {
    return { ok: false, error: 'speakerId' };
  }
  return { ok: true, pkg: p };
}

// ── Renderer Layer Views (data shapes for voiceClone: IPC) ──────────────────

/** Voice list/detail view (ClonedVoice passed directly from main; all fields are already serializable plain data). */
export type ClonedVoiceView = ClonedVoice;

/** voiceClone:analyze return value: full-file analysis + recommended segment. */
export interface CloneAnalysisView {
  /** Analysis copy wav (16k mono, used for media:// preview playback and waveform rendering). */
  analysisWavPath: string;
  /** Total source media duration (ms). */
  durationMs: number;
  /** List of speech segments (ms, relative to source media; used for waveform highlighting). */
  speechSegments: Array<{ startMs: number; endMs: number }>;
  /** Recommended segment (null if no usable speech is available). */
  suggestion: CloneSegmentSuggestion | null;
  /** Normalized energy envelope per 100ms (0..1, used for waveform bar rendering). */
  envelope: number[];
}

/** voiceClone:inspectRange return value: selection quality check report. */
export interface CloneRangeReportView {
  report: VoiceQualityReport;
}
