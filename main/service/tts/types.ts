import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';

/** Single-segment synthesis result. */
export interface TtsSynthesizeResult {
  /** Actual wav path written to disk (= requested outWavPath). */
  wavPath: string;
  /** Measured duration (ms, read from WAV header). */
  durationMs: number;
}

/** TTS service dispatch function signature: routes to the concrete implementation by provider.type. */
export type TtsSynthesizer = (
  provider: TtsProvider,
  request: TtsSegmentRequest,
) => Promise<TtsSynthesizeResult>;
