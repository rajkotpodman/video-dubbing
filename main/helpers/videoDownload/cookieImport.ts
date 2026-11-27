/**
 * Cookie import orchestration: file / pasted raw string / browser extraction (using yt-dlp as extractor).
 * Parsing, filtering, and persistence reuse cookieProfileStore.importCookiesToProfile.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logMessage } from '../storeManager';
import { getDownloaderBinaryPath } from '../downloaderManager';
import { runProcess } from './engineAdapter';
import {
  listBrowserCookieProfiles,
  prepareBrowserCookieSource,
} from './browserCookieSource';
import { tailForError } from './parsers';
import {
  getProfileCookieDomains,
  importCookiesToProfile,
  importCookiesForSites,
  type ImportResult,
} from './cookieProfileStore';
import {
  cookiesFromRawString,
  parseNetscapeCookies,
  filterCookiesByDomains,
  type NetscapeCookie,
} from './cookies';
import {
  COOKIE_BROWSERS,
  type CookieBrowser,
  type CookieBatchImportResult,
} from '../../../types/download';

/** Browser extraction timeout (generous allowance for macOS Keychain authorization prompt) */
const BROWSER_EXTRACT_TIMEOUT_MS = 180_000;
/** Dummy URL for extraction: fails immediately with zero external requests, only triggering cookie jar output */
const DUMMY_URL = 'http://127.0.0.1:0/';

export const SUPPORTED_BROWSERS = COOKIE_BROWSERS;
export type SupportedBrowser = CookieBrowser;

interface CustomDef {
  name: string;
  matchDomains: string[];
  cookieDomains: string[];
}

/** File import: read Netscape text -> filter and persist */
export function importCookiesFromFile(params: {
  id: string;
  filePath: string;
  customDef?: CustomDef;
}): ImportResult {
  const text = fs.readFileSync(params.filePath, 'utf8');
  const cookies = parseNetscapeCookies(text);
  if (cookies.length === 0) {
    throw new Error('No valid Netscape cookies found in file');
  }
  return importCookiesToProfile({
    id: params.id,
    cookies,
    source: 'file',
    customDef: params.customDef,
  });
}

/** Paste import: synthesize Netscape lines from raw cookie string using profile primary domain -> filter and persist */
export function importCookiesFromPaste(params: {
  id: string;
  raw: string;
  customDef?: CustomDef;
}): ImportResult {
  const domains = getProfileCookieDomains(params.id, params.customDef);
  const primaryDomain = domains[0];
  if (!primaryDomain) {
    throw new Error('Profile has no cookie domain to synthesize cookies');
  }
  const cookies = cookiesFromRawString(params.raw, primaryDomain);
  if (cookies.length === 0) {
    throw new Error('No valid name=value pairs in pasted cookie string');
  }
  return importCookiesToProfile({
    id: params.id,
    cookies,
    source: 'paste',
    customDef: params.customDef,
  });
}

interface BrowserImportParams {
  browser: SupportedBrowser;
  browserProfile?: string;
}

export function importAllCookiesFromFile(params: {
  filePath: string;
}): CookieBatchImportResult {
  const cookies = parseNetscapeCookies(
    fs.readFileSync(params.filePath, 'utf8'),
  );
  if (!cookies.length) throw new Error('NO_VALID_COOKIES');
  return importCookiesForSites({ cookies, source: 'file' });
}

export async function importAllCookiesFromBrowser(
  params: BrowserImportParams,
): Promise<CookieBatchImportResult> {
  const { cookies, browserProfile } = await extractBrowserCookies(params);
  return importCookiesForSites({
    cookies,
    source: 'browser',
    browser: params.browser,
    browserProfile,
  });
}

export async function importCookiesFromBrowser(
  params: BrowserImportParams & {
    id: string;
    customDef?: CustomDef;
  },
): Promise<ImportResult> {
  const { cookies, browserProfile } = await extractBrowserCookies(params);
  const domains = getProfileCookieDomains(params.id, params.customDef);
  if (!filterCookiesByDomains(cookies, domains).length) {
    throw new Error(
      `No ${domains.join('/')} cookies found in ${params.browser}. Check the site domain and the signed-in browser profile, or import a cookies.txt file.`,
    );
  }
  return importCookiesToProfile({
    id: params.id,
    cookies,
    source: 'browser',
    browser: params.browser,
    browserProfile,
    customDef: params.customDef,
  });
}

/** Export once, immediately clean up the full dump file, then let the caller filter and save site data. */
async function extractBrowserCookies(params: BrowserImportParams): Promise<{
  cookies: NetscapeCookie[];
  browserProfile?: string;
}> {
  // Runtime allowlist: browser comes from the renderer process and is passed directly into yt-dlp args; type annotations provide no runtime guard
  if (!(SUPPORTED_BROWSERS as readonly string[]).includes(params.browser)) {
    throw new Error(`Unsupported browser: ${String(params.browser)}`);
  }
  const binaryPath = getDownloaderBinaryPath('yt-dlp');
  if (!binaryPath) {
    throw new Error('YTDLP_NOT_INSTALLED');
  }
  // 0o700 private temp directory (mkdtemp default): yt-dlp exports the entire browser cookie jar
  // (all site sessions), and the output file is created by yt-dlp whose permission bits we don't control, so directory permissions act as the safeguard
  const outDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'video-dubbing-cookie-extract-'),
  );
  const outPath = path.join(outDir, 'cookies.txt');
  try {
    const browserProfile =
      params.browserProfile || listBrowserCookieProfiles(params.browser)[0]?.id;
    const browserSource = prepareBrowserCookieSource(
      params.browser,
      outDir,
      browserProfile,
    );
    const args = [
      '--ignore-config',
      '--cookies-from-browser',
      browserSource,
      '--cookies',
      outPath,
      '--skip-download',
      '--',
      DUMMY_URL,
    ];
    const result = await runProcess(binaryPath, args, {
      timeoutMs: BROWSER_EXTRACT_TIMEOUT_MS,
    });
    const rawOut = `${result.stderr}\n${result.stdout}`;
    // macOS TCC: Safari (container) and Chromium-based browsers require "Full Disk Access" to read cookie stores;
    // when unauthorized, yt-dlp reports Operation not permitted / binarycookies. Surface an actionable error.
    if (isBrowserPermissionError(rawOut)) {
      throw new Error('BROWSER_PERMISSION_DENIED');
    }
    // Browser not installed / no user data: yt-dlp reports could not find <browser> cookies database
    if (isBrowserNotFoundError(rawOut)) {
      throw new Error(`BROWSER_NOT_FOUND::${params.browser}`);
    }
    if (
      /failed to decrypt|cannot decrypt|could not (?:be decrypted|decrypt)|unable to decrypt|unknown cookie version|app.bound|DPAPI/i.test(
        rawOut,
      )
    ) {
      throw new Error('BROWSER_COOKIE_DECRYPT_FAILED');
    }
    if (!fs.existsSync(outPath)) {
      const detail = tailForError(result.stderr || result.stdout);
      throw new Error(
        `Browser cookie extraction produced no file${detail ? `: ${detail}` : ''}`,
      );
    }
    const text = fs.readFileSync(outPath, 'utf8');
    const cookies = parseNetscapeCookies(text);
    if (!cookies.length) throw new Error('NO_VALID_COOKIES');
    return { cookies, browserProfile };
  } catch (error) {
    if (
      ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code || '')
    ) {
      throw new Error('BROWSER_PERMISSION_DENIED');
    }
    throw error;
  } finally {
    safeRemove(outDir);
  }
}

/** macOS Full Disk Access missing (TCC blocks reading Safari container / Chromium cookie store) */
function isBrowserPermissionError(output: string): boolean {
  return /operation not permitted|not permitted|permission denied|binarycookies/i.test(
    output,
  );
}

/** Browser not installed / no cookie database (yt-dlp: could not find <browser> cookies database) */
function isBrowserNotFoundError(output: string): boolean {
  return /could not find .*(cookies database|cookies? file)|no such file or directory/i.test(
    output,
  );
}

function safeRemove(targetPath: string): void {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch (error) {
    logMessage(`cookie extract temp cleanup failed: ${error}`, 'warning');
  }
}
