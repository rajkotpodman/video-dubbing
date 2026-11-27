import type { AsrProvider } from '../../../types/asrProvider';

/** Word-level timestamp (seconds, original timeline). */
export interface AsrWord {
  word: string;
  start: number;
  end: number;
}

/** Segment-level timestamp (seconds, original timeline). */
export interface AsrSegment {
  start: number;
  end: number;
  text: string;
}

/** Transcription input for a single audio file (possibly a chunk). */
export interface AsrTranscribeInput {
  /** Prepared audio file (wav / compressed), uploaded directly by the cloud service. */
  audioPath: string;
  /** Model ID (e.g., whisper-1 / gpt-4o-transcribe). */
  model: string;
  /** Source language ISO-639-1 hint (e.g., en/zh); 'auto'/empty means auto-detect. */
  language?: string;
  /** Cancellation signal: passed through to the underlying HTTP request. */
  signal?: AbortSignal;
}

/** Transcription result (timeline in seconds, original timeline). */
export interface AsrTranscribeResult {
  text: string;
  language?: string;
  duration?: number;
  segments?: AsrSegment[];
  words?: AsrWord[];
  /** Whether the model/endpoint returned word-level timestamps (for cloud engine to choose word-level segmentation or chunk fallback). */
  hasWordTimestamps: boolean;
}

/** ASR service dispatch function signature: routes to a specific implementation by provider.type. */
export type AsrTranscriber = (
  provider: AsrProvider,
  input: AsrTranscribeInput,
) => Promise<AsrTranscribeResult>;
