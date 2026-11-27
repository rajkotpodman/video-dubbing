import type { FunasrAddonParams } from '../engines/funasrParams';

/**
 * Pure configuration mapping: FunasrAddonParams -> sherpa-onnx VAD / OfflineRecognizer config,
 * plus segment timing and progress math. No electron / fs / native library dependencies for easy unit testing.
 *
 * Note: the worker (plain JS in extraResources, not bundled by webpack) inlines equivalent logic;
 * both must stay in sync (see loadConfigHelpers in sherpa-worker.js).
 */

const SAMPLE_RATE = 16000;
/** SmartSub convention: 0 = unlimited max speech duration; sherpa uses a sufficiently large number of seconds to represent "unlimited". */
const UNLIMITED_SPEECH_SECONDS = 100000;
/** silero-vad window size (in samples), recommended by sherpa. */
const VAD_WINDOW_SIZE = 512;

export interface VadConfig {
  sileroVad: {
    model: string;
    threshold: number;
    minSpeechDuration: number;
    minSilenceDuration: number;
    windowSize: number;
    maxSpeechDuration: number;
  };
  sampleRate: number;
  numThreads: number;
  debug: number;
}

export interface OfflineRecognizerConfig {
  featConfig: { sampleRate: number; featureDim: number };
  modelConfig: {
    senseVoice?: {
      model: string;
      language: string;
      useInverseTextNormalization: number;
    };
    paraformer?: { model: string };
    nemoCtc?: { model: string };
    /** Qwen3-ASR 4-file bundle + autoregressive decoding params (sherpa-onnx >= 1.12.34). */
    qwen3Asr?: {
      convFrontend: string;
      encoder: string;
      decoder: string;
      tokenizer: string;
      maxTotalLen: number;
      maxNewTokens: number;
      temperature: number;
      topP: number;
      seed: number;
    };
    /** FireRedASR-AED: encoder + decoder pair (tokens go in top-level tokens.txt). */
    fireRedAsr?: {
      encoder: string;
      decoder: string;
    };
    /** Generic offline transducer 3-file bundle; Parakeet TDT requires modelType=nemo_transducer. */
    transducer?: {
      encoder: string;
      decoder: string;
      joiner: string;
    };
    tokens: string;
    numThreads: number;
    provider: string;
    debug: number;
    modelType?: string;
  };
}

/** VAD fields required by buildVadConfig (structurally compatible with both funasr and qwen params). */
export interface SherpaVadParams {
  vad_threshold: number;
  vad_min_silence_duration_ms: number;
  vad_min_speech_duration_ms: number;
  vad_max_speech_duration_s: number;
}

export function buildVadConfig(
  vadModel: string,
  p: SherpaVadParams,
): VadConfig {
  return {
    sileroVad: {
      model: vadModel,
      threshold: p.vad_threshold,
      minSpeechDuration: p.vad_min_speech_duration_ms / 1000,
      minSilenceDuration: p.vad_min_silence_duration_ms / 1000,
      windowSize: VAD_WINDOW_SIZE,
      maxSpeechDuration:
        p.vad_max_speech_duration_s > 0
          ? p.vad_max_speech_duration_s
          : UNLIMITED_SPEECH_SECONDS,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    debug: 0,
  };
}

export function buildRecognizerConfig(
  modelType: 'sense_voice' | 'paraformer',
  asrModel: string,
  tokens: string,
  p: FunasrAddonParams,
): OfflineRecognizerConfig {
  const modelConfig: OfflineRecognizerConfig['modelConfig'] = {
    tokens,
    numThreads: p.num_threads,
    provider: p.provider,
    debug: 0,
  };
  if (modelType === 'paraformer') {
    modelConfig.paraformer = { model: asrModel };
  } else {
    modelConfig.senseVoice = {
      model: asrModel,
      // 'auto' -> '' lets SenseVoice auto-detect the language
      language: p.language === 'auto' ? '' : p.language,
      useInverseTextNormalization: p.use_itn ? 1 : 0,
    };
  }
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig,
  };
}

/** Qwen3-ASR decoding params (see SherpaVadParams for VAD fields). */
export interface QwenRecognizerParams {
  num_threads: number;
  provider: string;
  max_total_len: number;
  max_new_tokens: number;
  temperature: number;
  top_p: number;
  seed: number;
}

/**
 * Qwen3-ASR OfflineRecognizer config: 4-file bundle (convFrontend/encoder/decoder + tokenizer dir)
 * mapped to sherpa's `qwen3Asr` block. Qwen has no tokens.txt (uses tokenizer dir), so tokens is empty.
 *
 * ⚠️ The native binding calls `memset(0)` on this config first and then overwrites present keys,
 *    so every numeric field must be explicitly provided; otherwise maxTotalLen / maxNewTokens etc.
 *    become 0 (instead of C++ struct defaults) and cause decoding to fail.
 */
export function buildQwenRecognizerConfig(
  files: {
    convFrontend: string;
    encoder: string;
    decoder: string;
    tokenizer: string;
  },
  p: QwenRecognizerParams,
): OfflineRecognizerConfig {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      qwen3Asr: {
        convFrontend: files.convFrontend,
        encoder: files.encoder,
        decoder: files.decoder,
        tokenizer: files.tokenizer,
        maxTotalLen: p.max_total_len,
        maxNewTokens: p.max_new_tokens,
        temperature: p.temperature,
        topP: p.top_p,
        seed: p.seed,
      },
      tokens: '',
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

/** FireRedASR-AED decoding params (see SherpaVadParams for VAD fields). */
export interface FireRedRecognizerParams {
  num_threads: number;
  provider: string;
}

/**
 * FireRedASR-AED OfflineRecognizer config: encoder + decoder pair mapped to sherpa's
 * `fireRedAsr` block, with tokens.txt in **top-level `tokens`** (same as sense_voice/paraformer,
 * unlike qwen's tokenizer dir + empty tokens). AED beam search exposes no numeric decoding hyperparameters,
 * so there is no memset(0) zeroing pitfall like qwen.
 */
export function buildFireRedRecognizerConfig(
  files: {
    encoder: string;
    decoder: string;
  },
  tokens: string,
  p: FireRedRecognizerParams,
): OfflineRecognizerConfig {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      fireRedAsr: {
        encoder: files.encoder,
        decoder: files.decoder,
      },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

export interface ParakeetRecognizerParams {
  num_threads: number;
  provider: string;
}

/**
 * NVIDIA Parakeet TDT OfflineRecognizer config.
 *
 * Parakeet is a NeMo transducer: models go in the `transducer` block, tokens at top level,
 * and `modelType: 'nemo_transducer'` must be passed explicitly; otherwise sherpa parses
 * decoder output as a generic transducer and fails to load.
 */
export function buildParakeetRecognizerConfig(
  files: {
    encoder: string;
    decoder: string;
    joiner: string;
  },
  tokens: string,
  p: ParakeetRecognizerParams,
): OfflineRecognizerConfig {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: files.encoder,
        decoder: files.decoder,
        joiner: files.joiner,
      },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
      modelType: 'nemo_transducer',
    },
  };
}

export function buildParakeetCtcRecognizerConfig(
  model: string,
  tokens: string,
  p: ParakeetRecognizerParams,
): OfflineRecognizerConfig {
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      nemoCtc: { model },
      tokens,
      numThreads: p.num_threads,
      provider: p.provider,
      debug: 0,
    },
  };
}

export interface SegmentTiming {
  start: number;
  end: number;
}

/** Convert VAD segment sample range to seconds. */
export function segmentTiming(
  startSample: number,
  numSamples: number,
  sampleRate = SAMPLE_RATE,
): SegmentTiming {
  return {
    start: startSample / sampleRate,
    end: (startSample + numSamples) / sampleRate,
  };
}

/** Progress percentage (0..100, integer; total <= 0 is treated as completed). */
export function progressPercent(processed: number, total: number): number {
  if (total <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((processed / total) * 100)));
}
