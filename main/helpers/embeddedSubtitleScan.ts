/**
 * Pre-task embedded subtitle probe scheduler (pure logic: no electron/ffmpeg dependency; probe function injected by caller).
 *
 * Designed to be imperceptible to the user: probes concurrently in a fixed-size worker pool, aborts
 * remaining probes as soon as any file hits, and enforces a hard overall time budget. Timing out is not
 * an error — callers treat `unknown` as "none", without dialogs or blocking start, matching pre-feature behavior.
 */
import path from 'path';
import {
  canHaveEmbeddedSubtitle,
  type EmbeddedSubtitleStream,
} from './embeddedSubtitleParser';
import {
  EMBEDDED_SCAN_BUDGET_MS,
  EMBEDDED_SCAN_CONCURRENCY,
  EMBEDDED_SCAN_MAX_PATHS,
  type EmbeddedSubtitleHit,
  type EmbeddedSubtitleScanResult,
} from '../../types/embeddedSubtitle';

/** Probe subtitle streams of a file; should return promptly on abort (empty array is fine) and preferably never reject. */
export type EmbeddedSubtitleProbe = (
  filePath: string,
  signal: AbortSignal,
) => Promise<EmbeddedSubtitleStream[]>;

export interface EmbeddedSubtitleScanOptions {
  probe: EmbeddedSubtitleProbe;
  concurrency?: number;
  budgetMs?: number;
  /** External abort signal (e.g. caller no longer needs the result). */
  signal?: AbortSignal;
}

/** Accept only an array of string paths: drop non-strings and empty strings, deduplicate, and cap count. Other inputs mean no files. */
export function normalizeScanFilePaths(payload: unknown): string[] {
  const raw = (payload as { filePaths?: unknown } | null | undefined)
    ?.filePaths;
  if (!Array.isArray(raw)) return [];
  const paths = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item) paths.add(item);
    if (paths.size >= EMBEDDED_SCAN_MAX_PATHS) break;
  }
  return [...paths];
}

export async function scanForEmbeddedSubtitles(
  filePaths: readonly string[],
  {
    probe,
    concurrency = EMBEDDED_SCAN_CONCURRENCY,
    budgetMs = EMBEDDED_SCAN_BUDGET_MS,
    signal: external,
  }: EmbeddedSubtitleScanOptions,
): Promise<EmbeddedSubtitleScanResult> {
  const started = Date.now();
  // Consistent with the pipeline: only spawn for containers that can hold embedded subtitles
  const candidates = [...new Set(filePaths)].filter(
    (filePath) =>
      typeof filePath === 'string' &&
      canHaveEmbeddedSubtitle(path.extname(filePath)),
  );

  const controller = new AbortController();
  const { signal } = controller;
  const abortAll = () => controller.abort();
  if (external?.aborted) abortAll();
  else external?.addEventListener('abort', abortAll, { once: true });
  const timer = setTimeout(abortAll, Math.max(0, budgetMs));
  // Even if the probe ignores signal, do not exceed the budget: discard its result once aborted
  const aborted = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });

  let hit: EmbeddedSubtitleHit | undefined;
  let checked = 0;
  let cursor = 0;

  const worker = async () => {
    while (!signal.aborted) {
      const index = cursor++;
      if (index >= candidates.length) return;
      const filePath = candidates[index];
      const streams = await Promise.race([
        // Treat both synchronous throws and rejections as "no result for this file"
        (async () => probe(filePath, signal))().catch(
          () => [] as EmbeddedSubtitleStream[],
        ),
        aborted,
      ]);
      // Empty results returned after abort are unreliable (process killed); do not count toward "checked"
      if (streams === null) return;
      // Only text tracks can be extracted directly; bitmap tracks (PGS / DVD) do not count
      const tracks = streams
        .filter((stream) => stream.isText)
        .map((stream) => ({ language: stream.language, codec: stream.codec }));
      if (tracks.length > 0) {
        if (!hit) {
          hit = { filePath, tracks };
          checked++;
          abortAll();
        }
        return;
      }
      if (signal.aborted) return;
      checked++;
    }
  };

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(Math.max(1, concurrency), candidates.length) },
        worker,
      ),
    );
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', abortAll);
  }

  const base = {
    checked,
    candidates: candidates.length,
    elapsedMs: Date.now() - started,
  };
  if (hit) return { status: 'found', hit, ...base };
  return { status: checked >= candidates.length ? 'none' : 'unknown', ...base };
}
