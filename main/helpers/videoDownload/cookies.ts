/**
 * Netscape text processing for cookie profiles (pure functions, no Electron/Node dependencies, directly compilable for unit tests).
 *
 * Netscape cookies.txt line format (7 TAB-separated fields):
 *   domain \t includeSubdomains \t path \t secure \t expiry \t name \t value
 * Both yt-dlp `--cookies` and lux `-c` (file path) consume this format.
 */

export interface NetscapeCookie {
  domain: string;
  includeSubdomains: boolean;
  path: string;
  secure: boolean;
  /** Unix epoch seconds; 0 = session cookie (no expiry info) */
  expiry: number;
  /** HttpOnly flag (parsed from `#HttpOnly_` prefix; omitted when serializing back, see below) */
  httpOnly: boolean;
  name: string;
  value: string;
}

/** Domain prefix for HttpOnly cookie lines exported by yt-dlp */
const HTTPONLY_PREFIX = '#HttpOnly_';

function stripDomainPrefix(domain: string): string {
  // #HttpOnly_ is already stripped from domain after parsing; here we only strip a leading dot for suffix-domain matching,
  // while still tolerating any leftover prefix (from legacy corrupted values)
  const idx = domain.indexOf(HTTPONLY_PREFIX);
  const d = idx >= 0 ? domain.slice(idx + HTTPONLY_PREFIX.length) : domain;
  return d.startsWith('.') ? d.slice(1) : d;
}

function hostMatchesDomain(
  cookie: NetscapeCookie,
  allowed: string,
  includeChildHosts: boolean,
): boolean {
  const bare = stripDomainPrefix(cookie.domain).toLowerCase();
  const target = allowed.toLowerCase();
  return (
    bare === target ||
    (includeChildHosts && bare.endsWith(`.${target}`)) ||
    // www.douyin.com also needs login cookies from .douyin.com; host-only parent domains do not apply.
    (cookie.includeSubdomains &&
      bare.includes('.') &&
      target.endsWith(`.${bare}`))
  );
}

/** Offset in seconds from Chromium/WebKit epoch (since 1601-01-01) to Unix epoch (1970) */
const WEBKIT_EPOCH_OFFSET_SEC = 11_644_473_600;

/**
 * Normalize expiry to Unix seconds. The Netscape format specifies Unix seconds, but some yt-dlp builds
 * write native Chromium timestamps (microseconds since 1601, ~1.3e16) when extracting from Chrome,
 * and some tools write milliseconds (~1.7e12). Normalize by order of magnitude to prevent `new Date` overflow
 * into Invalid Date and broken expiration checks. 0 / invalid -> 0 (session cookie).
 */
export function normalizeExpiryToUnixSeconds(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Microseconds since 1601 (Chromium): currently ~1.3e16, use >= 1e15 to distinguish reliably
  if (raw >= 1e15) return Math.round(raw / 1e6 - WEBKIT_EPOCH_OFFSET_SEC);
  // Milliseconds: currently ~1.7e12 (Unix seconds reach ~4e9 by year 2100, no overlap with milliseconds)
  if (raw >= 1e12) return Math.round(raw / 1000);
  return Math.round(raw);
}

/**
 * Parse Netscape cookies.txt text -> array of cookie structs.
 * Tolerates blank lines, `#` comments, and lines with insufficient fields (skipped). `#HttpOnly_` prefix is extracted
 * as the httpOnly flag and stripped from domain (tolerant of legacy corrupted `.#HttpOnly_` values: recognized whenever the prefix appears before the first TAB).
 */
export function parseNetscapeCookies(text: string): NetscapeCookie[] {
  const cookies: NetscapeCookie[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line) continue;
    const fields = line.split('\t');
    // Data lines always have 7 fields; comments/blank lines (no TAB) are skipped here
    if (fields.length < 7) continue;
    let domainField = fields[0];
    let httpOnly = false;
    const httpOnlyIdx = domainField.indexOf(HTTPONLY_PREFIX);
    if (httpOnlyIdx >= 0) {
      httpOnly = true;
      domainField = domainField.slice(httpOnlyIdx + HTTPONLY_PREFIX.length);
    } else if (domainField.startsWith('#')) {
      // Has 7 TABs yet starts with # and is not HttpOnly: treat as comment and skip
      continue;
    }
    const [, includeSub, path, secure, expiry, name, ...valueParts] = fields;
    if (!domainField || !name) continue;
    // Some builds write Chromium native microsecond timestamps (non-standard Unix seconds); normalize to avoid Invalid Date
    const expiryNum = normalizeExpiryToUnixSeconds(Number(expiry));
    cookies.push({
      domain: domainField,
      includeSubdomains: includeSub.toUpperCase() === 'TRUE',
      path: path || '/',
      secure: secure.toUpperCase() === 'TRUE',
      expiry: expiryNum,
      httpOnly,
      name,
      // value may be empty; join handles rare cases where the value contains TAB
      value: valueParts.join('\t'),
    });
  }
  return cookies;
}

/**
 * Serialize cookie structs -> Netscape cookies.txt text (with standard header comment).
 * Key detail: **do NOT write back the `#HttpOnly_` prefix**. cookiemonster used by lux discards any line
 * starting with `#` as a comment (including `#HttpOnly_`), causing HttpOnly login cookies like SESSDATA to be dropped -> "not logged in".
 * The HttpOnly attribute is irrelevant for independent `secure`/`domain` fields (whether a cookie is sent does not depend on it),
 * so we uniformly write plain domain lines, which both yt-dlp and lux read properly. domain is preserved verbatim (including any leading dot).
 */
export function serializeNetscapeCookies(cookies: NetscapeCookie[]): string {
  const header = '# Netscape HTTP Cookie File\n# Generated by Video Dubbing\n\n';
  const lines = cookies.map((c) =>
    [
      c.domain,
      c.includeSubdomains ? 'TRUE' : 'FALSE',
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      String(c.expiry || 0),
      c.name,
      c.value,
    ].join('\t'),
  );
  return header + lines.join('\n') + (lines.length ? '\n' : '');
}

/**
 * Filter by cookie domain allowlist (including subdomains and parent-domain cookies applicable to the target domain).
 * Parent domains must allow subdomains and cannot be bare TLDs; compare after stripping `.` / `#HttpOnly_` prefixes.
 * Used during import to drop unrelated site cookies, limiting the blast radius of lux sending all cookies to a single site.
 * When includeChildHosts=false, only listed hosts and applicable parent domains are accepted, not arbitrary child hosts.
 */
export function filterCookiesByDomains(
  cookies: NetscapeCookie[],
  cookieDomains: string[],
  includeChildHosts = true,
): NetscapeCookie[] {
  return cookies.filter((c) =>
    cookieDomains.some((allowed) =>
      hostMatchesDomain(c, allowed, includeChildHosts),
    ),
  );
}

/**
 * Raw Cookie string (`a=b; c=d`) -> Netscape cookie structs.
 * Session cookies (expiry=0), domain uses the profile's primary domain (with leading `.` to cover subdomains), secure=TRUE.
 */
export function cookiesFromRawString(
  raw: string,
  primaryDomain: string,
): NetscapeCookie[] {
  const domain = primaryDomain.startsWith('.')
    ? primaryDomain
    : `.${primaryDomain}`;
  const cookies: NetscapeCookie[] = [];
  for (const pair of raw.split(';')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name) continue;
    cookies.push({
      domain,
      includeSubdomains: true,
      path: '/',
      secure: true,
      expiry: 0,
      httpOnly: false,
      name,
      value,
    });
  }
  return cookies;
}

export interface CookieProfileStatus {
  cookieCount: number;
  /** Expiration time of known key cookies (epoch seconds); undefined = validity unknown */
  expiresAt?: number;
  expired: boolean;
}

/**
 * Infer validity using only known key cookies. An expired tracking cookie on an unknown site
 * does not mean the login session has expired; when there are no key cookies, mark expired only if all cookies have expired.
 */
export function computeCookieStatus(
  cookies: NetscapeCookie[],
  keyCookieNames: string[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
): CookieProfileStatus {
  const withExpiry = cookies.filter((c) => c.expiry > 0);
  const keyed = keyCookieNames.length
    ? withExpiry.filter((c) => keyCookieNames.includes(c.name))
    : [];
  let expiresAt: number | undefined;
  for (const c of keyed) {
    if (expiresAt === undefined || c.expiry < expiresAt) expiresAt = c.expiry;
  }
  return {
    cookieCount: cookies.length,
    expiresAt,
    expired:
      expiresAt !== undefined
        ? expiresAt < nowSeconds
        : cookies.length > 0 &&
          cookies.every((c) => c.expiry > 0 && c.expiry < nowSeconds),
  };
}
