/**
 * Unified date-version comparison (shared by addon and, in the future, py).
 * Normalizes separators to dots before string comparison to handle YYYY.MM.DD / YYYY-MM-DD.
 */
export function normalizeDateVersion(version: string): string {
  return version.replace(/-/g, '.');
}

/** a<b -> -1; a>b -> 1; equal -> 0 */
export function compareDateVersion(a: string, b: string): number {
  const na = normalizeDateVersion(a);
  const nb = normalizeDateVersion(b);
  if (na < nb) return -1;
  if (na > nb) return 1;
  return 0;
}
