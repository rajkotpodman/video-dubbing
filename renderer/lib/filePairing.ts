/**
 * Pure name-matching function for pairing mode (mixed video + subtitle input), shared by the wizard and unit tests.
 *
 * Rules: match by filename stem (without extension) — an exact match between the subtitle stem
 * and video stem takes priority; otherwise accept a "video stem + '.'" prefix
 * (e.g., foo.zh.srt <-> foo.mp4, covering outputs from this app and common language-suffix naming).
 * Each subtitle pairs with at most one video; .txt subtitles do not participate in pairing
 * (cannot be used for burning or dubbing).
 */

export interface PairableFile {
  filePath: string;
  /** Filename stem without extension (wrapFileObject semantics) */
  fileName: string;
}

export interface PairingResult<M extends PairableFile, S extends PairableFile> {
  /** Video -> paired subtitle (preserving original media order) */
  pairs: Array<{ media: M; subtitle: S }>;
  unpairedMedia: M[];
  unpairedSubtitles: S[];
}

function isPlainTextPath(p: string): boolean {
  return /\.txt$/i.test(p);
}

/**
 * Pairing with manual assignments: manualPairs (media path -> subtitle path) takes precedence,
 * and unassigned media are automatically paired from the remaining subtitle pool by filename rules —
 * covering cases where subtitle and video names differ (e.g., demo.mp4 <-> demo_1.srt).
 * Manual assignments undergo fallback validation: the subtitle must still be in the list,
 * .txt is rejected, and if multiple manual assignments reference the same subtitle,
 * the first in media order wins (caller setters should enforce uniqueness).
 */
export function pairMediaWithSubtitlesManual<
  M extends PairableFile,
  S extends PairableFile,
>(
  mediaFiles: M[],
  subtitleFiles: S[],
  manualPairs: ReadonlyMap<string, string>,
): PairingResult<M, S> {
  const subtitleByPath = new Map(subtitleFiles.map((s) => [s.filePath, s]));
  const manualTaken = new Set<string>();
  const manualByMedia = new Map<string, S>();
  const autoMedia: M[] = [];

  for (const media of mediaFiles) {
    const manualPath = manualPairs.get(media.filePath);
    const subtitle = manualPath ? subtitleByPath.get(manualPath) : undefined;
    if (
      subtitle &&
      !isPlainTextPath(subtitle.filePath) &&
      !manualTaken.has(subtitle.filePath)
    ) {
      manualTaken.add(subtitle.filePath);
      manualByMedia.set(media.filePath, subtitle);
    } else {
      autoMedia.push(media);
    }
  }

  const auto = pairMediaWithSubtitles(
    autoMedia,
    subtitleFiles.filter((s) => !manualTaken.has(s.filePath)),
  );
  const autoByMedia = new Map(
    auto.pairs.map((p) => [p.media.filePath, p.subtitle]),
  );

  const pairs: Array<{ media: M; subtitle: S }> = [];
  const unpairedMedia: M[] = [];
  for (const media of mediaFiles) {
    const subtitle =
      manualByMedia.get(media.filePath) ?? autoByMedia.get(media.filePath);
    if (subtitle) pairs.push({ media, subtitle });
    else unpairedMedia.push(media);
  }
  const taken = new Set(pairs.map((p) => p.subtitle.filePath));
  return {
    pairs,
    unpairedMedia,
    unpairedSubtitles: subtitleFiles.filter((s) => !taken.has(s.filePath)),
  };
}

export function pairMediaWithSubtitles<
  M extends PairableFile,
  S extends PairableFile,
>(mediaFiles: M[], subtitleFiles: S[]): PairingResult<M, S> {
  const usable = subtitleFiles.filter((s) => !isPlainTextPath(s.filePath));
  const txtSubtitles = subtitleFiles.filter((s) => isPlainTextPath(s.filePath));
  const taken = new Set<S>();
  const pairs: Array<{ media: M; subtitle: S }> = [];
  const unpairedMedia: M[] = [];

  for (const media of mediaFiles) {
    const exact = usable.find(
      (s) => !taken.has(s) && s.fileName === media.fileName,
    );
    // Sort prefix candidates by stem to ensure deterministic selection with multi-language suffixes (foo.en < foo.zh)
    const prefix = exact
      ? undefined
      : usable
          .filter(
            (s) => !taken.has(s) && s.fileName.startsWith(`${media.fileName}.`),
          )
          .sort((a, b) => a.fileName.localeCompare(b.fileName))[0];
    const hit = exact ?? prefix;
    if (hit) {
      taken.add(hit);
      pairs.push({ media, subtitle: hit });
    } else {
      unpairedMedia.push(media);
    }
  }

  return {
    pairs,
    unpairedMedia,
    unpairedSubtitles: [
      ...usable.filter((s) => !taken.has(s)),
      ...txtSubtitles,
    ],
  };
}

export function isManuscriptPath(p: string): boolean {
  return /\.(txt|md|markdown)$/i.test(p);
}

export interface ManuscriptPairingResult<
  M extends PairableFile,
  S extends PairableFile,
> {
  pairs: Array<{ media: M; manuscript: S }>;
  unpairedMedia: M[];
  unpairedManuscripts: S[];
  skippedMedia: M[];
}

export function pairMediaWithManuscripts<
  M extends PairableFile,
  S extends PairableFile,
>(
  mediaFiles: M[],
  manuscriptFiles: S[],
  options?: { allowSingleFallback?: boolean },
): ManuscriptPairingResult<M, S> {
  const usable = manuscriptFiles.filter((s) => isManuscriptPath(s.filePath));
  const ignored = manuscriptFiles.filter((s) => !isManuscriptPath(s.filePath));
  const taken = new Set<string>();
  const pairs: Array<{ media: M; manuscript: S }> = [];
  const unpairedMedia: M[] = [];

  const allowSingleFallback = options?.allowSingleFallback ?? true;

  // Rule 3: lenient single-media + single-manuscript pairing (only link them when there is exactly 1 media and 1 manuscript overall)
  if (allowSingleFallback && mediaFiles.length === 1 && usable.length === 1) {
    return {
      pairs: [{ media: mediaFiles[0], manuscript: usable[0] }],
      unpairedMedia: [],
      unpairedManuscripts: [...ignored],
      skippedMedia: [],
    };
  }

  for (const media of mediaFiles) {
    // Rule 1: exact stem match
    const exact = usable.find(
      (s) => !taken.has(s.filePath) && s.fileName === media.fileName,
    );
    // Rule 2: stem prefix match (e.g., video.zh.md <-> video.mp4)
    const prefix = exact
      ? undefined
      : usable
          .filter(
            (s) =>
              !taken.has(s.filePath) &&
              s.fileName.startsWith(`${media.fileName}.`),
          )
          .sort((a, b) => a.fileName.localeCompare(b.fileName))[0];

    const hit = exact ?? prefix;
    if (hit) {
      taken.add(hit.filePath);
      pairs.push({ media, manuscript: hit });
    } else {
      unpairedMedia.push(media);
    }
  }

  return {
    pairs,
    unpairedMedia,
    unpairedManuscripts: [
      ...usable.filter((s) => !taken.has(s.filePath)),
      ...ignored,
    ],
    skippedMedia: [],
  };
}

export function pairMediaWithManuscriptsManual<
  M extends PairableFile,
  S extends PairableFile,
>(
  mediaFiles: M[],
  manuscriptFiles: S[],
  manualPairs?: ReadonlyMap<string, string>,
): ManuscriptPairingResult<M, S> {
  if (!manualPairs || manualPairs.size === 0) {
    return pairMediaWithManuscripts(mediaFiles, manuscriptFiles);
  }

  const usable = manuscriptFiles.filter((s) => isManuscriptPath(s.filePath));
  const ignored = manuscriptFiles.filter((s) => !isManuscriptPath(s.filePath));
  const manuscriptByPath = new Map(usable.map((s) => [s.filePath, s]));

  const manualTaken = new Set<string>();
  const manualByMedia = new Map<string, S>();
  const skippedMedia: M[] = [];
  const autoMedia: M[] = [];

  for (const media of mediaFiles) {
    const manualPath = manualPairs.get(media.filePath);
    if (manualPath === '__none__') {
      skippedMedia.push(media);
    } else if (manualPath) {
      const existing = manuscriptByPath.get(manualPath);
      const manuscript =
        existing ??
        ({
          filePath: manualPath,
          fileName: manualPath
            .split(/[\\/]/)
            .pop()!
            .replace(/\.[^.]+$/, ''),
        } as unknown as S);
      manualTaken.add(manualPath);
      manualByMedia.set(media.filePath, manuscript);
    } else {
      autoMedia.push(media);
    }
  }

  // Auto-pair remaining media and manuscripts
  const remainingManuscripts = usable.filter(
    (s) => !manualTaken.has(s.filePath),
  );
  const allowSingleFallback =
    autoMedia.length === 1 && remainingManuscripts.length === 1;
  const auto = pairMediaWithManuscripts(autoMedia, remainingManuscripts, {
    allowSingleFallback,
  });
  const autoByMedia = new Map(
    auto.pairs.map((p) => [p.media.filePath, p.manuscript]),
  );

  const pairs: Array<{ media: M; manuscript: S }> = [];
  const unpairedMedia: M[] = [];

  for (const media of mediaFiles) {
    if (manualPairs.get(media.filePath) === '__none__') {
      continue;
    }
    const manuscript =
      manualByMedia.get(media.filePath) ?? autoByMedia.get(media.filePath);
    if (manuscript) {
      pairs.push({ media, manuscript });
    } else {
      unpairedMedia.push(media);
    }
  }

  const allTaken = new Set(pairs.map((p) => p.manuscript.filePath));
  return {
    pairs,
    unpairedMedia,
    unpairedManuscripts: [
      ...usable.filter((s) => !allTaken.has(s.filePath)),
      ...ignored,
    ],
    skippedMedia,
  };
}
