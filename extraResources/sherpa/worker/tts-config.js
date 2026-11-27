'use strict';
// Pure functions for TTS model config: model file layout -> sherpa-onnx OfflineTtsConfig.
// Single source of truth: tts-worker.js and test:dubbing require this file directly --
// avoiding the ASR-side consistency hazard of duplicating sherpaConfig.ts and sherpa-worker.js inline.
// Zero dependencies (no fs / electron): all paths are assembled and passed in by the caller (catalog / PoC scripts).

/**
 * TTS model load request (shared model section for worker load/synthesize messages).
 * All file fields are absolute paths; omitted optional files are not passed to sherpa (empty strings skipped).
 *
 * @typedef {Object} TtsModelRequest
 * @property {'kokoro'|'vits'|'zipvoice'} modelType
 * @property {string} [model]      model onnx (kokoro/vits)
 * @property {string} tokens       tokens.txt
 * @property {string} [voices]     kokoro voices.bin
 * @property {string} [lexicon]    lexicon (kokoro multilingual supports comma-separated files)
 * @property {string} [dataDir]    espeak-ng-data directory
 * @property {string} [dictDir]    jieba dict directory (kokoro Chinese)
 * @property {string} [ruleFsts]   number/date pronunciation fst (comma-separated)
 * @property {string} [encoder]    zipvoice encoder onnx
 * @property {string} [decoder]    zipvoice decoder onnx
 * @property {string} [vocoder]    zipvoice vocoder onnx (vocos, downloaded separately)
 * @property {number} [numThreads] default 2
 * @property {string} [provider]   default 'cpu'
 */

/**
 * Build sherpa OfflineTts constructor config.
 * speed is not here -- it is a per-call parameter of generate() and does not participate in model instance caching.
 *
 * @param {TtsModelRequest} req
 * @returns {object} OfflineTtsConfig
 */
function buildTtsConfig(req) {
  const numThreads = req.numThreads > 0 ? req.numThreads : 2;
  const provider = req.provider || 'cpu';

  const model = {
    debug: 0,
    numThreads,
    provider,
  };

  if (req.modelType === 'kokoro') {
    model.kokoro = {
      model: req.model,
      voices: req.voices || '',
      tokens: req.tokens,
      dataDir: req.dataDir || '',
      dictDir: req.dictDir || '',
      lexicon: req.lexicon || '',
    };
  } else if (req.modelType === 'vits') {
    model.vits = {
      model: req.model,
      lexicon: req.lexicon || '',
      tokens: req.tokens,
      dataDir: req.dataDir || '',
      dictDir: req.dictDir || '',
    };
  } else if (req.modelType === 'zipvoice') {
    // Zero-shot cloning: model = encoder/decoder + standalone vocoder; timbre is driven by
    // generationConfig at synthesize time (reference audio + reference text), with no sid concept.
    model.zipvoice = {
      encoder: req.encoder,
      decoder: req.decoder,
      vocoder: req.vocoder,
      tokens: req.tokens,
      dataDir: req.dataDir || '',
      lexicon: req.lexicon || '',
    };
  } else {
    throw new Error(`unknown tts modelType: ${req.modelType}`);
  }

  const config = {
    model,
    // Subtitle-by-subtitle synthesis: generate the whole text segment in one call without sentence splitting (duration measured on the whole segment).
    maxNumSentences: 1,
  };
  if (req.ruleFsts) config.ruleFsts = req.ruleFsts;
  return config;
}

/**
 * Model instance cache key: reuse OfflineTts instance for identical keys (loads in seconds, rebuild only on switch).
 * @param {TtsModelRequest} req
 */
function buildTtsCacheKey(req) {
  return [
    req.modelType,
    req.model,
    req.encoder,
    req.decoder,
    req.vocoder,
    req.voices,
    req.tokens,
    req.lexicon,
    req.dataDir,
    req.dictDir,
    req.ruleFsts,
    req.numThreads,
    req.provider,
  ].join('|');
}

/**
 * speed parameter guard: sherpa models use speed = 1/lengthScale; clamp outside safe range.
 * Alignment engine hard limit is 1.5x, while per-line "accept speed change" allows up to 2.0.
 * Cross-language clone compensation can pass values <0.5 (e.g. 0.6 x 0.7), so lower bound is relaxed to 0.3.
 * @param {number|undefined} speed
 */
function clampSpeed(speed) {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(3, Math.max(0.3, s));
}

// -- Text chunking for clone synthesis (memory safety constraint) ---------------
// zipvoice uses full-sequence flow-matching: per-chunk VRAM/RAM grows quadratically with
// (reference + target) frame count. Subtitle lines often lack punctuation (so sherpa's internal
// punctuation splitting fails), and oversized chunks trigger an onnxruntime large-allocation SIGTRAP
// under Electron's PartitionAlloc (which shares the process with worker_threads and crashes the app).
// Split by "punctuation first + hard limit fallback", then synthesize and concatenate chunk by chunk in the worker.

/** Per-chunk upper bound: CJK characters / other characters (~ 8s / 6s audio @ 0.6 speed). */
const CLONE_CHUNK_MAX_CJK = 20;
const CLONE_CHUNK_MAX_LATIN = 80;
/** Minimum threshold to merge overly short chunks into the preceding chunk (avoids swallowed syllables on 1-2 char fragments). */
const CLONE_CHUNK_MIN_CHARS = 4;

function isCjkChar(ch) {
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

/** Text weight: CJK counts as 1, other non-whitespace counts as 0.25 (matching the 20 CJK ~= 80 Latin limit ratio). */
function chunkWeight(text) {
  let w = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    w += isCjkChar(ch) ? 1 : 0.25;
  }
  return w;
}

/**
 * Chunk text for clone synthesis: first split by sentence punctuation, then split over-limit segments
 * by comma/space and hard limit progressively, then merge adjacent fragments within the limit.
 * Returns non-empty segments (returns [] when source text has no meaningful characters).
 * @param {string} text
 * @param {number} [maxWeight] Per-chunk weight limit (smaller for longer reference audio)
 * @returns {string[]}
 */
function splitCloneText(text, maxWeight = CLONE_CHUNK_MAX_CJK) {
  const normalized = String(text || '').trim();
  if (!normalized) return [];
  const limit = Math.max(CLONE_CHUNK_MIN_CHARS, maxWeight);

  // Level 1: sentence-ending punctuation (kept at segment tail for natural prosody).
  const primary = normalized.match(
    /[^\u3002\uff01\uff1f!?\uff1b;.\u2026]+[\u3002\uff01\uff1f!?\uff1b;.\u2026]*/g,
  ) || [normalized];

  // Level 2: split still over-limit segments by comma / enumeration comma / whitespace.
  const secondary = [];
  for (const seg of primary) {
    if (chunkWeight(seg) <= limit) {
      secondary.push(seg);
      continue;
    }
    const parts = seg.match(/[^\uff0c,\u3001\s]+[\uff0c,\u3001\s]*/g) || [seg];
    secondary.push(...parts);
  }

  // Level 3: truncate unpunctuated long blocks at the hard limit (common in subtitle lines).
  const bounded = [];
  for (const seg of secondary) {
    if (chunkWeight(seg) <= limit) {
      bounded.push(seg);
      continue;
    }
    let piece = '';
    for (const ch of seg) {
      piece += ch;
      if (chunkWeight(piece) >= limit) {
        bounded.push(piece);
        piece = '';
      }
    }
    if (piece.trim()) bounded.push(piece);
  }

  // Merge: greedily combine adjacent chunks within the limit (to reduce chunk count).
  const merged = [];
  for (const seg of bounded) {
    const last = merged[merged.length - 1];
    if (last !== undefined && chunkWeight(last) + chunkWeight(seg) <= limit) {
      merged[merged.length - 1] = last + seg;
    } else {
      merged.push(seg);
    }
  }
  // Overly short trailing chunk (1-2 chars tend to drop syllables): merge back into previous chunk (slight overflow tolerated for tail only).
  if (
    merged.length >= 2 &&
    chunkWeight(merged[merged.length - 1]) < CLONE_CHUNK_MIN_CHARS
  ) {
    const tail = merged.pop();
    merged[merged.length - 1] += tail;
  }
  return merged.map((s) => s.trim()).filter(Boolean);
}

/**
 * Tighten per-chunk limit based on reference audio duration: longer reference leaves smaller sequence
 * budget for target text (total sequence = ref frames + target frames, quadratic memory). Halve for >10s references.
 * @param {number} refSeconds
 */
function cloneChunkLimit(refSeconds) {
  return Number.isFinite(refSeconds) && refSeconds > 10
    ? Math.round(CLONE_CHUNK_MAX_CJK / 2)
    : CLONE_CHUNK_MAX_CJK;
}

// -- Chinese number normalization (text frontend for clone synthesis) ---------
// The zipvoice model bundle lacks number/date ruleFsts like kokoro, so Arabic numerals would be
// read in English by the espeak frontend ("2020\u5e74" -> "twenty twenty \u5e74"). Convert numerals
// to Chinese spoken forms for Chinese-dominant text before passing to the engine; apply the same to
// reference text (ASR with ITN produces digits, whose phonetic mismatch with Chinese reference audio degrades cloning).

const CN_DIGITS = '\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d';
const CN_UNITS = ['', '\u5341', '\u767e', '\u5343'];
const CN_SECTIONS = ['', '\u4e07', '\u4ebf', '\u4e07\u4ebf'];

/** Digit-by-digit reading (for years, long digit strings, and fractional parts). */
function digitByDigit(numStr) {
  let out = '';
  for (const ch of numStr) {
    const d = ch.charCodeAt(0) - 48;
    out += d >= 0 && d <= 9 ? CN_DIGITS[d] : ch;
  }
  return out;
}

/** Reading within a 0-9999 section. */
function sectionToChinese(section) {
  let out = '';
  let zero = false;
  for (let unit = 3; unit >= 0; unit -= 1) {
    const d = Math.floor(section / Math.pow(10, unit)) % 10;
    if (d === 0) {
      if (out) zero = true;
    } else {
      if (zero) {
        out += '\u96f6';
        zero = false;
      }
      out += CN_DIGITS[d] + CN_UNITS[unit];
    }
  }
  return out;
}

/** Integer -> Chinese spoken form (up to trillion; 10-19 use colloquial "shi X"). */
function intToChinese(n) {
  if (!Number.isFinite(n) || n < 0) return String(n);
  if (n === 0) return '\u96f6';
  const sections = [];
  let rest = n;
  while (rest > 0) {
    sections.push(rest % 10000);
    rest = Math.floor(rest / 10000);
  }
  let out = '';
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const sec = sections[i];
    if (sec === 0) {
      if (out && !out.endsWith('\u96f6') && i > 0) out += '\u96f6';
      continue;
    }
    let text = sectionToChinese(sec);
    // Insert zero between sections: e.g. 1005 -> 1 thousand zero 5 (prepend zero when lower section < 1000).
    if (out && sec < 1000 && !out.endsWith('\u96f6')) out += '\u96f6';
    out += text + CN_SECTIONS[i];
  }
  // Colloquial convention: omit leading "yi" in "yi shi" for 10-19.
  if (out.startsWith('\u4e00\u5341')) out = out.slice(1);
  return out.replace(/\u96f6$/, '');
}

/**
 * Chinese speech input only. Explicit locale also covers numeric-only cues.
 * Without a locale, retain a conservative fallback for standalone worker clients.
 * @param {string} text
 * @param {string} [language]
 */
function normalizeChineseCloneText(text, language) {
  const raw = String(text || '');
  const locale = String(language || '')
    .toLowerCase()
    .split(/[-_]/)[0];
  if (locale && locale !== 'auto' && locale !== 'zh') return raw;
  if (!locale || locale === 'auto') {
    const han = (raw.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (raw.match(/[a-z]/gi) || []).length;
    if (!han || han * 3 < latin || /[\u3040-\u30ff\uac00-\ud7af]/.test(raw))
      return raw;
  }

  // Match protected structures first, then whole numeric tokens. A malformed
  // separator sequence must not be partially converted by a later regex.
  const tokens =
    /https?:\/\/[^\s\uff0c\u3002\uff01\uff1f]+|[\w.+-]+@[\w.-]+\.[a-z]+|[a-z][a-z\d_.+-]*\d[a-z\d_.+-]*|[+-]?[\d\uff10-\uff19]+(?:[.,\uff0c\uff0e/\uff1a:\-][\d\uff10-\uff19]+)*(?:[%\uff05])?/gi;
  return raw.replace(tokens, (token, offset) => {
    if (/[a-z@]/i.test(token)) return token;
    if (
      /[a-z_]/i.test(raw[offset - 1] || '') ||
      /^[a-z_]/i.test(raw.slice(offset + token.length))
    )
      return token;
    const value = token
      .replace(/[\uff10-\uff19]/g, (ch) => String(ch.charCodeAt(0) - 0xff10))
      .replace(/\uff0c/g, ',')
      .replace(/\uff0e/g, '.')
      .replace(/\uff05/g, '%');
    const after = raw.slice(offset + token.length);
    const before = raw.slice(Math.max(0, offset - 8), offset);
    // Versions/IP addresses, ranges, clocks and ambiguous slash dates remain intact.
    if (/(?:\u7248\u672c|version|\bv)\s*$/i.test(before)) return token;
    const date = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(value);
    if (date) {
      const year = Number(date[1]),
        month = Number(date[3]),
        day = Number(date[4]);
      const days = [
        31,
        year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
      ];
      return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
        ? `${digitByDigit(date[1])}\u5e74${intToChinese(month)}\u6708${intToChinese(day)}\u65e5`
        : token;
    }
    if (/^(?:0\d{2,3}-\d{7,8}|1[3-9]\d-\d{4}-\d{4})$/.test(value))
      return value.split('-').map(digitByDigit).join('\uff0c');
    if (/^\d{2,4}$/.test(value) && /^\u5e74/.test(after))
      return digitByDigit(value);
    const number = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%)?$/.exec(
      value,
    );
    if (!number) return token;
    const integer = number[2].replace(/,/g, '');
    const n = Number(integer);
    if (!Number.isSafeInteger(n)) return token;
    const digits =
      /^0\d/.test(integer) ||
      (integer.length >= 9 &&
        !number[2].includes(',') &&
        !number[3] &&
        !number[4]);
    const sign = number[1] === '-' ? '\u8d1f' : number[1] === '+' ? '\u6b63' : '';
    const spoken =
      (digits ? digitByDigit(integer) : intToChinese(n)) +
      (number[3] ? `\u70b9${digitByDigit(number[3])}` : '');
    return sign + (number[4] ? '\u767e\u5206\u4e4b' : '') + spoken;
  });
}

module.exports = {
  buildTtsConfig,
  buildTtsCacheKey,
  clampSpeed,
  splitCloneText,
  cloneChunkLimit,
  normalizeChineseCloneText,
  CLONE_CHUNK_MAX_CJK,
  CLONE_CHUNK_MAX_LATIN,
};
