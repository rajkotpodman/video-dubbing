/**
 * Dubbing stage text source resolution: pure translation preferred; never feed bilingual subtitles to TTS.
 *
 * Priority:
 *  1. Pure translated intermediate artifact (tempTranslatedSrtFile, temporary pure-translation srt always generated during translation)
 *  2. Rebuild from proofread sidecar target column (fallback when tempTranslatedSrtFile is purged from temp dir;
 *     after proofread save, sidecar holds the latest translation and naturally incorporates manual edits)
 *  3. Pure translated deliverable (translateContent==='onlyTranslate' and non-txt)
 *  4. Non-translation tasks: source subtitle (srtFile; original file for subtitle-input tasks)
 *
 * Resolution logic is a pure function (fs injected) for unit-test coverage.
 */

import type { IFiles, IFormData } from '../../../types';
import { normalizeTtsLanguage } from '../../../types/ttsLanguage';

export function pipelineDubLanguage(formData: {
  taskType?: string;
  translateProvider?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
}): string | undefined {
  return normalizeTtsLanguage(
    taskHasTranslation(formData)
      ? formData.targetLanguage
      : formData.sourceLanguage,
  );
}

/** Cue shape of the proofread sidecar (compatible with proofreadData.ProofreadDataCue;
 * declared locally here to keep this module free of main-process dependencies and runnable under pure Node unit tests) */
export interface SidecarCue {
  id: string;
  startMs: number;
  endMs: number;
  source: string;
  target: string;
}

/** Subtitle cue shape (compatible with subtitleFormats.SubtitleCue) */
export interface DubSubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export type DubTextSource =
  | { type: 'ready'; path: string }
  | { type: 'sidecar'; sidecarPath: string; content?: 'source' }
  | { type: 'error'; reason: 'missing-subtitle' | 'bilingual-unresolvable' };

function isPlainText(p?: string): boolean {
  return /\.txt$/i.test(p || '');
}

/** Whether the task includes a translation segment (same logic as shouldTranslateSubtitle in fileProcessor) */
export function taskHasTranslation(formData: {
  taskType?: string;
  translateProvider?: string;
}): boolean {
  const shouldTranslate =
    formData?.taskType === 'generateAndTranslate' ||
    formData?.taskType === 'translateOnly';
  return shouldTranslate && formData?.translateProvider !== '-1';
}

/** Select dubbing text source (pure function, exists injected) */
export function pickDubTextSource(
  file: Pick<
    IFiles,
    | 'srtFile'
    | 'tempSrtFile'
    | 'tempTranslatedSrtFile'
    | 'translatedSrtFile'
    | 'proofreadDataFile'
    | 'filePath'
  >,
  formData: Pick<
    IFormData,
    'taskType' | 'translateContent' | 'subtitleOutputFormat'
  > & { translateProvider?: string; subtitleLayout?: string },
  exists: (p: string) => boolean,
): DubTextSource {
  if (taskHasTranslation(formData)) {
    if (file.tempTranslatedSrtFile && exists(file.tempTranslatedSrtFile)) {
      return { type: 'ready', path: file.tempTranslatedSrtFile };
    }
    if (file.proofreadDataFile && exists(file.proofreadDataFile)) {
      return { type: 'sidecar', sidecarPath: file.proofreadDataFile };
    }
    if (
      formData.translateContent === 'onlyTranslate' &&
      file.translatedSrtFile &&
      !isPlainText(file.translatedSrtFile) &&
      exists(file.translatedSrtFile)
    ) {
      // Pure translated deliverable (non-bilingual template): usable directly
      return { type: 'ready', path: file.translatedSrtFile };
    }
    // Only bilingual deliverable remains and no sidecar: cannot safely reconstruct pure translation
    return { type: 'error', reason: 'bilingual-unresolvable' };
  }

  // No translation: source subtitle (ASR output / user-imported subtitle file / temp cache when noSave)
  if (
    formData.subtitleLayout === 'two-line' &&
    file.proofreadDataFile &&
    exists(file.proofreadDataFile)
  ) {
    return {
      type: 'sidecar',
      sidecarPath: file.proofreadDataFile,
      content: 'source',
    };
  }
  const candidates = [file.tempSrtFile, file.srtFile, file.filePath];
  for (const candidate of candidates) {
    if (candidate && !isPlainText(candidate) && exists(candidate)) {
      return { type: 'ready', path: candidate };
    }
  }
  return { type: 'error', reason: 'missing-subtitle' };
}

/** sidecar target column -> subtitle cues (pure function; empty target lines preserve timeline as empty text) */
export function cuesFromSidecarTargets(cues: SidecarCue[]): DubSubtitleCue[] {
  return cues.map((cue) => ({
    startMs: cue.startMs,
    endMs: cue.endMs,
    text: (cue.target || '').trim(),
  }));
}
