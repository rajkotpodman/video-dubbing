/**
 * Online video download: shared types for engines, task entries, and downloader distribution manifests
 * (imported by both main and renderer; pure types + a few pure functions, no Node/Electron dependencies allowed).
 */

import type { IFormData } from './types';
import type { TaskSubmission } from './taskSubmission';

/** Downloader engine identifier */
export type DownloaderEngine = 'yt-dlp' | 'lux';

export const DOWNLOADER_ENGINES: DownloaderEngine[] = ['yt-dlp', 'lux'];

/** Engine selection: auto = route by domain */
export type DownloadEngineChoice = 'auto' | DownloaderEngine;

/** Quality tier (fixed tiers in v1; engine falls back to nearest lower tier if preflight does not satisfy) */
export type DownloadQuality = 'best' | '1080p' | '720p';

/** String state-machine convention aligned with pipeline stages */
export type DownloadEntryStatus = '' | 'loading' | 'done' | 'error';

/** Media metadata obtained during preflight/download */
export interface DownloadEntryMeta {
  language?: string;
  title?: string;
  /** Seconds */
  duration?: number;
  thumbnail?: string;
  /** Playlist item count (>0 means this URL is a playlist; preflight confirms expansion scope) */
  playlistCount?: number;
  /** Playlist items (provided by preflight --flat-playlist; after expansion confirmation, one DownloadEntry is created per item) */
  playlistItems?: Array<{ url: string; title?: string }>;
  /** Available qualities (height in pixels, descending), populated during preflight */
  heights?: number[];
  /** Total byte count declared by remote (for lux fallback progress estimation) */
  totalBytes?: number;
  /** Official subtitle language list (yt-dlp preflight `subtitles` field; auto-generated subtitles excluded) */
  subtitleLangs?: string[];
  /** lux -j stream list (for mapping quality tier -> -f stream selection; not present in yt-dlp preflight) */
  luxStreams?: Array<{ id: string; quality?: string; size?: number }>;
}

/** State carrier for one download URL within a task (one download WorkItem contains N entries) */
export interface DownloadEntry {
  id: string;
  url: string;
  /** Actual execution engine (including fallback after failure; expected routed engine before execution) */
  engine: DownloaderEngine;
  status: DownloadEntryStatus;
  /** 0-100 */
  progress?: number;
  /** Human-readable speed (e.g. "3.2MiB/s") */
  speed?: string;
  /** Human-readable remaining time (e.g. "00:41") */
  eta?: string;
  meta?: DownloadEntryMeta;
  /** Absolute path to the completed media file */
  outputPath?: string;
  outputPaths?: string[];
  /** Absolute paths to co-fetched official subtitle files (same directory and stem as the video) */
  subtitlePaths?: string[];
  error?: string;
  /** This URL is a playlist and the user confirmed expanding all items (passed to engine with --yes-playlist semantics) */
  expandPlaylist?: boolean;
  pipeline?: {
    projectId: string;
    status: 'pending' | 'submitted' | 'error';
    error?: string;
    subtitlePaths?: string[];
    /** Retain exactly the first prepared input through failed acceptance. */
    submission?: TaskSubmission;
  };
}

export interface DownloadPipelineConfig {
  version: 1;
  name: string;
  formData: IFormData & {
    translateProvider?: string;
    sourceDownloadWorkItemId?: string;
  };
  cloudUploadConsent?: boolean;
}

/** Preflight (no download) single-entry result */
export interface DownloadPreflightResult {
  url: string;
  ok: boolean;
  engine: DownloaderEngine;
  meta?: DownloadEntryMeta;
  error?: string;
}

/** configSnapshot shape for a download WorkItem */
export interface DownloadConfigSnapshot {
  savePath: string;
  quality: DownloadQuality;
  engine: DownloadEngineChoice;
  /** Also download official subtitles (enabled by default; effective only for yt-dlp engine) */
  writeSubs?: boolean;
  /** Batch concurrency (1-5; design D6, snapshotted per batch when download starts and persisted to settings) */
  concurrency?: number;
  autoChain?: DownloadPipelineConfig;
}

// ── Downloader Binary Distribution ─────────────────────────────────────────

/** Platform key: `${process.platform}-${process.arch}` (e.g. darwin-arm64 / win32-x64) */
export type DownloaderPlatformKey = string;

export interface DownloaderAssetInfo {
  /** Asset filename inside the release (downloaded directly as the final binary, single file without archive) */
  name: string;
  sha256: string;
  /** Byte count (for resumable download and pre-integrity verification) */
  size?: number;
}

export interface DownloaderEngineManifest {
  /** Date-based version (yt-dlp: 2026.07.04; lux: build date 2026.07.21) */
  version: string;
  updateNotes?: string;
  assets: Record<DownloaderPlatformKey, DownloaderAssetInfo>;
}

/** Top-level structure of downloader-versions.json (pattern aligned with addon-versions.json) */
export interface DownloaderVersionsManifest {
  generatedAt?: string;
  engines: Partial<Record<DownloaderEngine, DownloaderEngineManifest>>;
}

export interface InstalledDownloaderInfo {
  engine: DownloaderEngine;
  version: string;
  binaryPath: string;
}

/** Install/update status of a single engine (consumed by renderer onboarding card) */
export interface DownloaderStatus {
  engine: DownloaderEngine;
  installed: InstalledDownloaderInfo | null;
  latestVersion: string | null;
  hasUpdate: boolean;
}

export type DownloaderInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'completed'
  | 'error';

export interface DownloaderInstallProgress {
  engine: DownloaderEngine;
  phase: DownloaderInstallPhase;
  /** 0-100 */
  progress: number;
  error?: string;
}

// ── Pure Functions (shared by main / renderer) ─────────────────────────────

/** Common Chinese and English trailing punctuation on URLs (often attached when pasting chat logs) */
const TRAILING_PUNCTUATION =
  /[)\]}>,.;:!?'"\u3001\uff0c\u3002\uff1b\uff1a\uff01\uff1f\uff09\u3011\u300b'"]+$/;

/**
 * Extract http(s) URLs from mixed text and deduplicate in order of appearance.
 * Supports multiple URLs per line and surrounding prefix/suffix noise (e.g. "Link: https://... look").
 */
export function extractUrls(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(TRAILING_PUNCTUATION, '');
    if (!cleaned || seen.has(cleaned)) continue;
    try {
      // Discard invalid URLs (e.g. bare "http://")
      new URL(cleaned);
    } catch {
      continue;
    }
    seen.add(cleaned);
    urls.push(cleaned);
  }
  return urls;
}

/**
 * Domains where lux is preferred (including subdomain matching); all others default to yt-dlp.
 * Note that Bilibili is excluded: in testing, anonymous lux only gets 360P/480P while yt-dlp gets 1080P,
 * so Bilibili uses yt-dlp first (still falls back to lux on failure). lux is reserved for domestic sites where yt-dlp support is unstable.
 * (With a bilibili Cookie profile configured, lux can also fetch logged-in HD streams, but yt-dlp stays primary —
 * yt-dlp still has a better anonymous baseline, and cookies only layer on logged-in benefits; see add-downloader-cookie-import)
 */
export const LUX_PREFERRED_DOMAINS = [
  'douyin.com',
  'ixigua.com',
  'xiaohongshu.com',
  'xhslink.com',
  'kuaishou.com',
  'weibo.com',
  'zhihu.com',
];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Domain routing: returns engine preference order (primary first, fallback second).
 * - override specifies an engine: use only that engine (manual override skips engine fallback).
 * - auto: pick primary from the domain table, with the other engine as fallback.
 * - installed filters out uninstalled engines; fallback exists only when both are installed (single-engine degradation).
 */
export function routeEngines(
  url: string,
  override: DownloadEngineChoice,
  installed: DownloaderEngine[],
): DownloaderEngine[] {
  if (override !== 'auto') {
    return installed.includes(override) ? [override] : [];
  }
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const luxFirst = LUX_PREFERRED_DOMAINS.some((d) => hostMatches(host, d));
  const order: DownloaderEngine[] = luxFirst
    ? ['lux', 'yt-dlp']
    : ['yt-dlp', 'lux'];
  return order.filter((engine) => installed.includes(engine));
}

// ── Site Cookie Profiles (Login State Injection) ───────────────────────────

/** Import source of a cookie profile */
export type CookieProfileSource = 'browser' | 'file' | 'paste';

export const COOKIE_BROWSERS = [
  'chrome',
  'edge',
  'firefox',
  'safari',
  'brave',
] as const;
export type CookieBrowser = (typeof COOKIE_BROWSERS)[number];

export interface BrowserCookieProfile {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface CookieImportOrigin {
  browser?: CookieBrowser;
  /** Directory name of the Chromium user profile, e.g. Default / Profile 1; excludes absolute paths */
  browserProfile?: string;
}

export interface CookieBatchImportResult {
  profiles: CookieProfileView[];
  /** Number of cookies saved in this import (overlapping custom profiles are counted once) */
  cookieCount: number;
  ignoredCookieCount: number;
}

/**
 * Preset site profile definition (code constant, not persisted).
 * matchDomains: entry URL -> profile match domain (including short-link aliases such as b23.tv/youtu.be).
 * cookieDomains: import filter allowlist (suffix match on cookie line's domain field; discards unrelated sites).
 * keyCookieNames: baseline cookie names for expiration checks (key credentials for login state invalidation).
 */
export interface CookieProfilePreset {
  id: string;
  /** i18n display name key (resolved via t() in renderer) */
  nameKey: string;
  matchDomains: string[];
  cookieDomains: string[];
  /** Public site hosts; defaults to apex domain, www, and m without collecting credentials from sibling back-office hosts. */
  cookieHosts?: string[];
  keyCookieNames: string[];
  /** Includes account risk notice (batch downloading from YouTube with cookies carries risk) */
  hasRiskNote?: boolean;
}

/**
 * Preset site profile table. lux does not perform domain matching on cookies inside the file (attaches all cookies to every request),
 * so each profile's cookieDomains defines the import filter boundary to prevent cross-site session leakage.
 */
export const COOKIE_SITE_PRESETS: CookieProfilePreset[] = [
  {
    id: 'bilibili',
    nameKey: 'cookie.presetBilibili',
    matchDomains: ['bilibili.com', 'b23.tv'],
    cookieDomains: ['bilibili.com'],
    keyCookieNames: ['SESSDATA'],
  },
  {
    id: 'youtube',
    nameKey: 'cookie.presetYoutube',
    matchDomains: ['youtube.com', 'youtu.be'],
    cookieDomains: ['youtube.com'],
    cookieHosts: [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'music.youtube.com',
    ],
    keyCookieNames: ['LOGIN_INFO'],
    hasRiskNote: true,
  },
  ...(
    [
      ['douyin', 'Douyin', ['douyin.com'], ['douyin.com']],
      ['ixigua', 'Ixigua', ['ixigua.com'], ['ixigua.com']],
      [
        'kuaishou',
        'Kuaishou',
        ['kuaishou.com', 'gifshow.com'],
        ['kuaishou.com'],
      ],
      [
        'xiaohongshu',
        'Xiaohongshu',
        ['xiaohongshu.com', 'xhslink.com'],
        ['xiaohongshu.com'],
      ],
      ['weibo', 'Weibo', ['weibo.com', 'weibo.cn'], ['weibo.com', 'weibo.cn']],
      ['zhihu', 'Zhihu', ['zhihu.com'], ['zhihu.com']],
      ['acfun', 'Acfun', ['acfun.cn'], ['acfun.cn']],
      ['youku', 'Youku', ['youku.com'], ['youku.com']],
      ['iqiyi', 'Iqiyi', ['iqiyi.com', 'iq.com'], ['iqiyi.com', 'iq.com']],
      ['mgtv', 'Mgtv', ['mgtv.com'], ['mgtv.com']],
      ['tiktok', 'Tiktok', ['tiktok.com'], ['tiktok.com']],
      [
        'twitter',
        'Twitter',
        ['x.com', 'twitter.com'],
        ['x.com', 'twitter.com'],
      ],
      ['instagram', 'Instagram', ['instagram.com'], ['instagram.com']],
      ['facebook', 'Facebook', ['facebook.com', 'fb.watch'], ['facebook.com']],
      ['vimeo', 'Vimeo', ['vimeo.com'], ['vimeo.com']],
      ['twitch', 'Twitch', ['twitch.tv'], ['twitch.tv']],
      [
        'dailymotion',
        'Dailymotion',
        ['dailymotion.com', 'dai.ly'],
        ['dailymotion.com'],
      ],
      ['niconico', 'Niconico', ['nicovideo.jp', 'nico.ms'], ['nicovideo.jp']],
    ] as Array<[string, string, string[], string[]]>
  ).map(([id, name, matchDomains, cookieDomains]) => ({
    id,
    nameKey: `cookie.preset${name}`,
    matchDomains,
    cookieDomains,
    keyCookieNames: [],
  })),
];

export function getCookiePresetById(
  id: string,
): CookieProfilePreset | undefined {
  return COOKIE_SITE_PRESETS.find((p) => p.id === id);
}

/**
 * Persisted profile metadata (contents stored separately at userData/cookies/{id}.cookies).
 * Preset profiles have metadata records only after being imported; custom profiles additionally carry name/domain definitions.
 */
export interface CookieProfileMeta extends CookieImportOrigin {
  id: string;
  kind: 'preset' | 'custom';
  importedAt: number;
  source: CookieProfileSource;
  /** Persisted with safeStorage encryption (false = plaintext fallback, e.g. Linux without keyring) */
  encrypted: boolean;
  /** New immutable content file; falls back to legacy {id}.cookies when omitted */
  contentFile?: string;
  /** Display name and domain definitions for custom profiles (presets read from COOKIE_SITE_PRESETS) */
  name?: string;
  matchDomains?: string[];
  cookieDomains?: string[];
}

/** Cookie profile + computed state (consumed by renderer and matching) */
export interface CookieProfileView extends CookieImportOrigin {
  id: string;
  kind: 'preset' | 'custom';
  /** i18n key for presets; literal user-entered name for custom profiles */
  name: string;
  /** Custom profile name is a literal string (not an i18n key) */
  isNameLiteral: boolean;
  matchDomains: string[];
  cookieDomains: string[];
  hasRiskNote?: boolean;
  /** Whether content has been imported */
  configured: boolean;
  source?: CookieProfileSource;
  importedAt?: number;
  encrypted?: boolean;
  /** Number of cookies */
  cookieCount?: number;
  /** Expiration timestamp of known key cookies; validity unknown when omitted */
  expiresAt?: number;
  /** Expired */
  expired?: boolean;
  /** Decryption failed or content corrupted; re-import required */
  needsReimport?: boolean;
}

/** Custom profile id format: custom-<uuid> (generated by crypto.randomUUID in renderer) */
const CUSTOM_PROFILE_ID_RE =
  /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cookie profile id allowlist: preset id or custom-<uuid>.
 * id is interpolated into the content file path under userData ({id}.cookies);
 * any id failing validation is rejected to prevent `../` path traversal.
 */
export function isValidCookieProfileId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  return Boolean(getCookiePresetById(id)) || CUSTOM_PROFILE_ID_RE.test(id);
}

/**
 * Cookie profile domain validity: alphanumeric/hyphen labels, at least two levels.
 * Rejects bare TLDs (such as `com`) — under suffix matching that would match all *.com sites,
 * and since lux does not domain-match cookies inside the file (attaching all to every request), that would cause cross-site leakage.
 */
export function isValidCookieDomain(domain: unknown): domain is string {
  if (typeof domain !== 'string') return false;
  const d = domain.trim().toLowerCase();
  if (!d || d.length > 253) return false;
  const labels = d.split('.');
  if (labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-'),
  );
}

/**
 * Download URL boundary validation: accepts http(s) only.
 * Blocks file:/data: protocols and pseudo-URLs starting with `-` (lux has no `--` before positional arguments,
 * so a non-URL string passed directly over IPC could be parsed as an engine flag by Go flag).
 */
export function isDownloadableHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Match a URL against site profiles: returns the matched profile id (suffix domain match, including short-link aliases), or null if unmatched.
 * Only matches configured profiles to avoid passing an empty cookie file for unimported profiles.
 */
export function matchCookieProfile(
  url: string,
  profiles: Array<{
    id: string;
    matchDomains: string[];
    configured?: boolean;
    importedAt?: number;
  }>,
): string | null {
  let host = '';
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    host = parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
  let matched: string | null = null;
  let specificity = 0;
  let importedAt = 0;
  for (const profile of profiles) {
    if (profile.configured === false) continue;
    for (const domain of profile.matchDomains) {
      if (
        hostMatches(host, domain) &&
        (domain.length > specificity ||
          (domain.length === specificity &&
            (profile.importedAt ?? 0) >= importedAt))
      ) {
        matched = profile.id;
        specificity = domain.length;
        importedAt = profile.importedAt ?? 0;
      }
    }
  }
  return matched;
}
