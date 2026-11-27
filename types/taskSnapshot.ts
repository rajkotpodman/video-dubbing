/**
 * Configuration that switches the task page to a read-only snapshot and is pinned for reuse on retry.
 *
 * Normal subtitle tasks use an editable project draft; once speaker diarization or forced ignoring of
 * embedded subtitles is enabled, it requires pinning creation-time config just like pipeline tasks with
 * dubbing/composition; reference manuscripts as one-time task inputs must also be pinned.
 */
export interface PinnableTaskConfigSnapshot {
  [key: string]: unknown;
  dub?: unknown;
  compose?: unknown;
  speakerDiarization?: unknown;
  manuscriptPath?: unknown;
  useEmbeddedSubtitles?: unknown;
  subtitleOutputFormats?: unknown;
}

export function isPinnedTaskConfigSnapshot(
  snapshot: PinnableTaskConfigSnapshot | null | undefined,
): boolean {
  const manuscriptPath =
    typeof snapshot?.manuscriptPath === 'string'
      ? snapshot.manuscriptPath.trim()
      : '';
  return Boolean(
    snapshot &&
      (snapshot.dub ||
        snapshot.compose ||
        snapshot.speakerDiarization === true ||
        snapshot.useEmbeddedSubtitles === false ||
        (Array.isArray(snapshot.subtitleOutputFormats) &&
          snapshot.subtitleOutputFormats.length > 0) ||
        manuscriptPath),
  );
}

/** Read-only snapshots may carry leftover global form fields; do not display these fields when the task type has no translation. */
export function isTaskSnapshotTranslationEnabled(
  snapshot: { translateProvider?: unknown } | null | undefined,
  taskHasTranslate: boolean,
): boolean {
  return Boolean(
    taskHasTranslate &&
      snapshot?.translateProvider &&
      snapshot.translateProvider !== '-1',
  );
}
