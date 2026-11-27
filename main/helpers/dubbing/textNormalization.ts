import { stripSpeakerLabelPrefix } from '../speakerDiarization/alignment';

/**
 * Normalization of text actually spoken by the dubbing engine.
 *
 * Speaker labels are subtitle display metadata and should not be passed to TTS;
 * the remaining text retains the existing newline-collapsing and leading/trailing whitespace trimming behavior.
 */
export function normalizeDubbingSpeechText(text: string): string {
  const flattened = (text || '').replace(/\n+/g, ' ').trim();
  return stripSpeakerLabelPrefix(flattened).trim();
}
