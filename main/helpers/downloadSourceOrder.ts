/** Shared binary download source for addons and py-engine (independent of HuggingFace model sources). */
export type BinaryDownloadSource = 'github' | 'ghproxy' | 'gitcode';

/**
 * Canonical fallback order: domestic mirrors first (gitcode, then ghproxy, then direct github).
 * The selected source always comes first, followed by the remaining sources in this order.
 */
export const DEFAULT_SOURCE_ORDER: BinaryDownloadSource[] = [
  'gitcode',
  'ghproxy',
  'github',
];

export function getSourceFallbackOrder(
  selected: BinaryDownloadSource,
): BinaryDownloadSource[] {
  return [selected, ...DEFAULT_SOURCE_ORDER.filter((s) => s !== selected)];
}
