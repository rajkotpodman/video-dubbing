/**
 * Single source of truth for the longgap real-device regression harness: trilingual (zh / en / ja)
 * spoken scripts + long inter-sentence silence layout + macOS `say` voices.
 *
 * Synthesized by `gen-audio.ts` using macOS `say` + (bundled) ffmpeg into 16k mono WAV,
 * and consumed by `run.ts`.
 * Inserts 4-7s long silences between sentences via `[[slnc ms]]` (macOS `say` inline silence directive)
 * to replicate "speech - long pause - speech" scenarios and verify the built-in whisper.cpp 0-fork
 * timeline pipeline across multiple languages:
 *   (1) Inter-sentence pause restoration (gaps)  (2) Zero hallucinations during deep silence (inSilence)  (3) No ultra-short cues that flash by with normal text.
 */
export interface LongGapSentence {
  /** Spoken text (synthesized into speech by `say`). */
  text: string;
  /** Milliseconds of silence inserted after this sentence is spoken (inter-sentence long pause; trailing silence for the final sentence). */
  silenceMs: number;
}

export interface LongGapFixture {
  /** whisper language code (zh / en / ja). */
  lang: string;
  /** Human-readable language name (for logging only). */
  label: string;
  /** macOS `say` voice (`say -v '?'` lists available voices; unavailable outside macOS). */
  sayVoice: string;
  sentences: LongGapSentence[];
}

export const LONGGAP_FIXTURES: LongGapFixture[] = [
  {
    lang: 'zh',
    label: 'Chinese',
    sayVoice: 'Tingting',
    sentences: [
      { text: 'Hello everyone, welcome to the smart subtitle speech recognition test audio.', silenceMs: 4000 },
      { text: 'This recording is used to verify Chinese speech recognition.', silenceMs: 5000 },
      {
        text: 'Today is June 25, 2026, Thursday, sunny weather, and the temperature is 28 degrees.',
        silenceMs: 6000,
      },
      {
        text: 'Please record the following information: the order number is A1234567, and the phone number is 1380013800.',
        silenceMs: 5000,
      },
      {
        text: 'Artificial intelligence technology is developing rapidly; speech recognition, machine translation, and natural language processing are widely used.',
        silenceMs: 7000,
      },
      {
        text: 'The meeting will be held at 3:30 p.m. in the second conference room on the second floor. Please attend on time.',
        silenceMs: 6000,
      },
      {
        text: 'The test content ends here. Thank you for listening, wish you success in your work and a happy life, goodbye.',
        silenceMs: 1000,
      },
    ],
  },
  {
    lang: 'en',
    label: 'English',
    sayVoice: 'Samantha',
    sentences: [
      {
        text: 'Hello everyone. Welcome to the smart subtitle speech recognition test audio.',
        silenceMs: 4000,
      },
      {
        text: 'This recording is used to verify English recognition.',
        silenceMs: 5000,
      },
      {
        text: 'Today is June 25, 2026. It is Thursday and the weather is clear. The temperature is 28 degrees.',
        silenceMs: 6000,
      },
      {
        text: 'Please record the following information. The order number is A1234567. The phone number is 1380013800.',
        silenceMs: 5000,
      },
      {
        text: 'Artificial intelligence technology is developing rapidly. Speech recognition, machine translation and natural language processing are widely used.',
        silenceMs: 7000,
      },
      {
        text: 'This meeting will be held at half past three in the afternoon, in the second meeting room on the second floor. Please attend on time.',
        silenceMs: 6000,
      },
      {
        text: 'The test content ends here. Thank you for listening. I wish you good work and a happy life. Goodbye.',
        silenceMs: 1000,
      },
    ],
  },
  {
    lang: 'ja',
    label: 'Japanese',
    sayVoice: 'Kyoko',
    sentences: [
      {
        text: 'Hello everyone, welcome to the smart subtitle speech recognition test audio.',
        silenceMs: 4000,
      },
      {
        text: 'This recording is used to verify Japanese recognition.',
        silenceMs: 5000,
      },
      {
        text: 'Today is June 25, 2026, Thursday. The weather is clear and the temperature is 28 degrees.',
        silenceMs: 6000,
      },
      {
        text: 'Please record the following information. The order number is A1234567. The phone number is 1380013800.',
        silenceMs: 5000,
      },
      {
        text: 'Artificial intelligence technology is developing rapidly. Speech recognition, machine translation, and natural language processing are widely used.',
        silenceMs: 7000,
      },
      {
        text: 'The meeting will be held at 3:30 p.m. in the second conference room on the second floor. Please attend on time.',
        silenceMs: 6000,
      },
      {
        text: 'That concludes the test content. Thank you for listening.',
        silenceMs: 1000,
      },
    ],
  },
];

/** Join fixture sentences into a `say` input string, inserting `[[slnc ms]]` long silences between sentences. */
export function buildSayInput(fix: LongGapFixture): string {
  return fix.sentences
    .map((s) => `${s.text} [[slnc ${s.silenceMs}]]`)
    .join(' ');
}

/** Total designed silence duration (in seconds) for a fixture (used in logs to compare against detected VAD silence). */
export function designedSilenceSeconds(fix: LongGapFixture): number {
  return fix.sentences.reduce((a, s) => a + s.silenceMs, 0) / 1000;
}
