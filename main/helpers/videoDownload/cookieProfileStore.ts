/**
 * Site cookie profile store: metadata is stored in electron-store (settings.videoDownloadCookieProfiles),
 * while cookie contents are persisted separately to userData/downloader-cookies/{id}.{generation}.cookies (encrypted when safeStorage is available).
 * lux does not perform domain matching on cookies in a file, so cookies are filtered by profile cookieDomains on import and isolated per site.
 */
import { app, safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { store, logMessage } from '../storeManager';
import {
  COOKIE_SITE_PRESETS,
  getCookiePresetById,
  isValidCookieDomain,
  isValidCookieProfileId,
  matchCookieProfile,
} from '../../../types/download';
import type {
  CookieProfileMeta,
  CookieProfileSource,
  CookieProfileView,
  CookieBatchImportResult,
  CookieImportOrigin,
} from '../../../types/download';
import {
  computeCookieStatus,
  filterCookiesByDomains,
  parseNetscapeCookies,
  serializeNetscapeCookies,
  type NetscapeCookie,
} from './cookies';

function getCookiesDir(): string {
  // Note: cannot use 'cookies' -- on case-insensitive macOS/Windows filesystems it would collide with
  // Electron's own `userData/Cookies` (Chromium web cookie SQLite DB), causing mkdir EEXIST.
  return path.join(app.getPath('userData'), 'downloader-cookies');
}

function getContentPath(id: string, contentFile?: string): string {
  // Defense-in-depth: id comes from renderer/persisted metadata and must pass allowlist validation before building paths
  // (normally unreachable after readMetas filtering + import/delete pre-checks)
  if (!isValidCookieProfileId(id)) {
    throw new Error(`Invalid cookie profile id: ${id}`);
  }
  if (
    contentFile &&
    !new RegExp(`^${id}\\.[0-9a-f-]{36}\\.cookies$`, 'i').test(contentFile)
  ) {
    throw new Error('Invalid cookie content file');
  }
  return path.join(getCookiesDir(), contentFile || `${id}.cookies`);
}

function readMetas(): CookieProfileMeta[] {
  try {
    const settings = store.get('settings') as {
      videoDownloadCookieProfiles?: CookieProfileMeta[];
    };
    const metas = settings?.videoDownloadCookieProfiles ?? [];
    // Metadata can be bypassed via setSettings; invalidate malformed IDs directly (self-healed on next saveMetas)
    return metas.filter((m) => isValidCookieProfileId(m?.id));
  } catch {
    return [];
  }
}

function saveMetas(metas: CookieProfileMeta[]): void {
  const settings = (store.get('settings') || {}) as Record<string, unknown>;
  store.set('settings', { ...settings, videoDownloadCookieProfiles: metas });
}

/** Profile match domains / filter domains / key cookies (constants for presets, metadata for custom profiles) */
function resolveDomains(meta: CookieProfileMeta): {
  matchDomains: string[];
  cookieDomains: string[];
  keyCookieNames: string[];
} {
  if (meta.kind === 'preset') {
    const preset = getCookiePresetById(meta.id);
    return {
      matchDomains: preset?.matchDomains ?? [],
      cookieDomains: preset?.cookieDomains ?? [],
      keyCookieNames: preset?.keyCookieNames ?? [],
    };
  }
  return {
    matchDomains: meta.matchDomains ?? [],
    cookieDomains: meta.cookieDomains ?? [],
    keyCookieNames: [],
  };
}

interface ReadContentResult {
  cookies: NetscapeCookie[] | null;
  /** Decryption/parsing failed: content is corrupted and requires re-import */
  needsReimport: boolean;
}

/** For known platforms, keep only public video hosts and applicable parent-domain cookies without collecting internal sibling hosts. */
function filterProfileCookies(
  cookies: NetscapeCookie[],
  definition: Pick<
    CookieProfileMeta,
    'id' | 'kind' | 'matchDomains' | 'cookieDomains'
  >,
): NetscapeCookie[] {
  const preset =
    getCookiePresetById(definition.id) ||
    getCookiePresetById(coveredPreset(definition) || '');
  if (!preset)
    return filterCookiesByDomains(cookies, definition.cookieDomains ?? []);
  const hosts =
    preset.cookieHosts ??
    preset.cookieDomains.flatMap((domain) => [
      domain,
      `www.${domain}`,
      `m.${domain}`,
    ]);
  return filterCookiesByDomains(cookies, hosts, false);
}

/** Read and decrypt profile contents (missing -> cookies:null; decryption failure -> needsReimport) */
function readProfileCookies(meta: CookieProfileMeta): ReadContentResult {
  try {
    const contentPath = getContentPath(meta.id, meta.contentFile);
    if (!fs.existsSync(contentPath))
      return { cookies: null, needsReimport: true };
    let text: string;
    if (meta.encrypted) {
      const buf = fs.readFileSync(contentPath);
      if (!safeStorage.isEncryptionAvailable()) {
        // Previously encrypted on disk but current environment cannot decrypt (keychain reset / cross-machine copy)
        return { cookies: null, needsReimport: true };
      }
      text = safeStorage.decryptString(buf);
    } else {
      text = fs.readFileSync(contentPath, 'utf8');
    }
    const cookies = filterProfileCookies(parseNetscapeCookies(text), meta);
    return { cookies, needsReimport: cookies.length === 0 };
  } catch (error) {
    logMessage(`cookie profile ${meta.id} read failed: ${error}`, 'warning');
    return { cookies: null, needsReimport: true };
  }
}

function removeContent(meta: CookieProfileMeta): void {
  try {
    fs.rmSync(getContentPath(meta.id, meta.contentFile), { force: true });
  } catch {
    logMessage(`cookie profile ${meta.id} cleanup failed`, 'warning');
  }
}

/** Fold legacy manually added known sites into presets so old narrow-domain profiles do not shadow new login sessions. */
function coveredPreset(
  meta: Pick<CookieProfileMeta, 'kind' | 'matchDomains' | 'cookieDomains'>,
): string | undefined {
  if (meta.kind !== 'custom') return undefined;
  const covered = (domains: string[] | undefined, allowed: string[]) =>
    Boolean(domains?.length) &&
    domains!.every((domain) =>
      allowed.some(
        (parent) => domain === parent || domain.endsWith(`.${parent}`),
      ),
    );
  return COOKIE_SITE_PRESETS.find(
    (preset) =>
      covered(meta.matchDomains, preset.matchDomains) &&
      covered(meta.cookieDomains, preset.cookieDomains),
  )?.id;
}

/** Write immutable content files first, then atomically publish metadata once all succeed; preserve old profiles on any failure. */
function commitProfiles(
  entries: Array<{ meta: CookieProfileMeta; cookies: NetscapeCookie[] }>,
  previous: CookieProfileMeta[],
): CookieProfileView[] {
  fs.mkdirSync(getCookiesDir(), { recursive: true, mode: 0o700 });
  const staged: CookieProfileMeta[] = [];
  const updatedIds = new Set(entries.map(({ meta }) => meta.id));
  const replacedIds = new Set([
    ...updatedIds,
    ...previous
      .filter((meta) => updatedIds.has(coveredPreset(meta) || ''))
      .map((meta) => meta.id),
  ]);
  try {
    for (const { meta, cookies } of entries) {
      meta.encrypted = safeStorage.isEncryptionAvailable();
      meta.contentFile = `${meta.id}.${randomUUID()}.cookies`;
      staged.push(meta);
      const text = serializeNetscapeCookies(cookies);
      fs.writeFileSync(
        getContentPath(meta.id, meta.contentFile),
        meta.encrypted ? safeStorage.encryptString(text) : text,
        { mode: 0o600, flag: 'wx' },
      );
    }
    saveMetas([
      ...previous.filter((meta) => !replacedIds.has(meta.id)),
      ...staged,
    ]);
  } catch (error) {
    staged.forEach(removeContent);
    throw error;
  }
  previous.filter((meta) => replacedIds.has(meta.id)).forEach(removeContent);
  return staged.map(toView);
}

/** Assemble a single profile view (merge preset/custom definition + content-computed status) */
function toView(meta: CookieProfileMeta): CookieProfileView {
  const { matchDomains, cookieDomains, keyCookieNames } = resolveDomains(meta);
  const preset =
    meta.kind === 'preset' ? getCookiePresetById(meta.id) : undefined;
  const { cookies, needsReimport } = readProfileCookies(meta);
  const configured = cookies !== null && cookies.length > 0;
  const view: CookieProfileView = {
    id: meta.id,
    kind: meta.kind,
    name:
      meta.kind === 'preset'
        ? (preset?.nameKey ?? meta.id)
        : (meta.name ?? meta.id),
    isNameLiteral: meta.kind === 'custom',
    matchDomains,
    cookieDomains,
    hasRiskNote: preset?.hasRiskNote,
    configured,
    source: meta.source,
    browser: meta.browser,
    browserProfile: meta.browserProfile,
    importedAt: meta.importedAt,
    encrypted: meta.encrypted,
    needsReimport,
  };
  if (cookies && cookies.length) {
    const status = computeCookieStatus(cookies, keyCookieNames);
    view.cookieCount = status.cookieCount;
    view.expiresAt = status.expiresAt;
    view.expired = status.expired;
  }
  return view;
}

/**
 * List all profile views: preset profiles always appear (configured=false when not imported),
 * and custom profiles come from metadata.
 */
export function listCookieProfiles(): CookieProfileView[] {
  const metas = readMetas();
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const views: CookieProfileView[] = [];

  for (const preset of COOKIE_SITE_PRESETS) {
    const meta = metaById.get(preset.id);
    if (meta) {
      views.push(toView(meta));
    } else {
      // Unimported preset: placeholder view (configured=false)
      views.push({
        id: preset.id,
        kind: 'preset',
        name: preset.nameKey,
        isNameLiteral: false,
        matchDomains: preset.matchDomains,
        cookieDomains: preset.cookieDomains,
        hasRiskNote: preset.hasRiskNote,
        configured: false,
      });
    }
  }
  for (const meta of metas) {
    if (meta.kind === 'custom') views.push(toView(meta));
  }
  return views;
}

/**
 * Resolve plaintext cookies to inject for a URL (no match / corrupted -> null).
 * The injector (withCookieFile) writes a temp copy from this; returns plaintext so encrypted profiles can also be written to temp files.
 */
export function resolveCookieTextForUrl(url: string): string | null {
  // Only decrypt matching profiles; do not read all site credentials for every download URL.
  const candidates = readMetas().map((meta) => ({
    ...meta,
    ...resolveDomains(meta),
  }));
  while (candidates.length) {
    const matchedId = matchCookieProfile(url, candidates);
    if (!matchedId) return null;
    const index = candidates.findIndex((meta) => meta.id === matchedId);
    const [meta] = candidates.splice(index, 1);
    const { cookies } = readProfileCookies(meta);
    if (cookies?.length) return serializeNetscapeCookies(cookies);
  }
  return null;
}

export interface ImportResult {
  profile: CookieProfileView;
  /** Number of cookies persisted after filtering */
  cookieCount: number;
}

/**
 * Normalize + validate custom profile domain definitions: lowercase and trim; reject empty lists and invalid domains
 * (a bare TLD would match every site on the web under suffix matching; see isValidCookieDomain).
 */
function normalizeCustomDef(customDef: {
  name: string;
  matchDomains: string[];
  cookieDomains: string[];
}): { name: string; matchDomains: string[]; cookieDomains: string[] } {
  const normalize = (domains: string[], field: string): string[] => {
    if (!Array.isArray(domains) || domains.length === 0) {
      throw new Error(`Custom profile ${field} is required`);
    }
    return domains.map((domain) => {
      if (!isValidCookieDomain(domain)) {
        throw new Error(`Invalid ${field} domain: ${String(domain)}`);
      }
      return domain.trim().toLowerCase();
    });
  };
  return {
    name: typeof customDef.name === 'string' ? customDef.name : '',
    matchDomains: normalize(customDef.matchDomains, 'matchDomains'),
    cookieDomains: normalize(customDef.cookieDomains, 'cookieDomains'),
  };
}

/**
 * Import cookies into a specified profile: parse -> filter by cookieDomains -> persist + update metadata.
 * customDef is used when creating a custom profile for the first time (name/domain definition). Empty result after filtering is treated as import failure.
 */
export function importCookiesToProfile(
  params: {
    id: string;
    cookies: NetscapeCookie[];
    source: CookieProfileSource;
    customDef?: {
      name: string;
      matchDomains: string[];
      cookieDomains: string[];
    };
  } & CookieImportOrigin,
): ImportResult {
  const { id, cookies, source } = params;
  if (!isValidCookieProfileId(id)) {
    throw new Error(`Invalid cookie profile id: ${id}`);
  }
  const customDef = params.customDef
    ? normalizeCustomDef(params.customDef)
    : undefined;
  const metas = readMetas();
  const existing = metas.find((m) => m.id === id);
  const isPreset = Boolean(getCookiePresetById(id));

  let cookieDomains: string[];
  if (isPreset) {
    cookieDomains = getCookiePresetById(id)!.cookieDomains;
  } else if (existing?.cookieDomains) {
    cookieDomains = existing.cookieDomains;
  } else if (customDef) {
    cookieDomains = customDef.cookieDomains;
  } else {
    throw new Error('custom profile definition required');
  }

  const filtered = filterProfileCookies(cookies, {
    id,
    kind: isPreset ? 'preset' : 'custom',
    cookieDomains,
    matchDomains: customDef?.matchDomains ?? existing?.matchDomains,
  });
  if (filtered.length === 0) {
    throw new Error(
      `No cookies matched profile domains (${cookieDomains.join(', ')})`,
    );
  }

  const meta: CookieProfileMeta = {
    id,
    kind: isPreset ? 'preset' : 'custom',
    importedAt: Date.now(),
    source,
    encrypted: false,
    browser: params.browser,
    browserProfile: params.browserProfile,
    ...(isPreset
      ? {}
      : {
          name: customDef?.name ?? existing?.name ?? id,
          matchDomains: customDef?.matchDomains ?? existing?.matchDomains,
          cookieDomains: customDef?.cookieDomains ?? existing?.cookieDomains,
        }),
  };
  const [profile] = commitProfiles([{ meta, cookies: filtered }], metas);
  return { profile, cookieCount: filtered.length };
}

/** Read all cookies, but only persist sites in the catalog and user-defined sites. Unknown sites are not persisted. */
export function importCookiesForSites(
  params: {
    cookies: NetscapeCookie[];
    source: CookieProfileSource;
  } & CookieImportOrigin,
): CookieBatchImportResult {
  const metas = readMetas();
  const definitions = [
    ...COOKIE_SITE_PRESETS.map((preset) => ({
      id: preset.id,
      kind: 'preset' as const,
      cookieDomains: preset.cookieDomains,
    })),
    ...metas.filter((meta) => meta.kind === 'custom'),
  ];
  const refreshedPresets = new Set(
    COOKIE_SITE_PRESETS.filter(
      (preset) =>
        filterProfileCookies(params.cookies, { ...preset, kind: 'preset' })
          .length > 0,
    ).map((preset) => preset.id),
  );
  const matchedCookies = new Set<NetscapeCookie>();
  const entries = definitions.flatMap((definition) => {
    if (
      definition.kind === 'custom' &&
      refreshedPresets.has(coveredPreset(definition as CookieProfileMeta) || '')
    )
      return [];
    const cookies = filterProfileCookies(params.cookies, definition);
    if (!cookies.length) return [];
    cookies.forEach((cookie) => matchedCookies.add(cookie));
    const meta: CookieProfileMeta = {
      ...definition,
      importedAt: Date.now(),
      source: params.source,
      encrypted: false,
      browser: params.browser,
      browserProfile: params.browserProfile,
    };
    return [{ meta, cookies }];
  });
  if (!entries.length) throw new Error('NO_SUPPORTED_SITE_COOKIES');
  return {
    profiles: commitProfiles(entries, metas),
    cookieCount: matchedCookies.size,
    ignoredCookieCount: params.cookies.length - matchedCookies.size,
  };
}

/** Profile cookie filter domains (constants for presets / customDef takes precedence / fallback to stored metadata) */
export function getProfileCookieDomains(
  id: string,
  customDef?: { cookieDomains: string[] },
): string[] {
  const preset = getCookiePresetById(id);
  if (preset) return preset.cookieDomains;
  if (customDef) return customDef.cookieDomains;
  return readMetas().find((m) => m.id === id)?.cookieDomains ?? [];
}

/** Delete profile: remove content file and metadata */
export function deleteCookieProfile(id: string): boolean {
  if (!isValidCookieProfileId(id)) return false;
  const metas = readMetas();
  const next = metas.filter((m) => m.id !== id);
  saveMetas(next);
  metas.filter((meta) => meta.id === id).forEach(removeContent);
  return next.length !== metas.length;
}

/** Clear all cookies managed by this app (including orphaned legacy files), without touching source browser databases. */
export function clearCookieProfiles(): void {
  fs.rmSync(getCookiesDir(), { recursive: true, force: true });
  saveMetas([]);
}
