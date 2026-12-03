/// <reference path="./test-globals.d.ts" />
/**
 * Online video download unit tests (openspec: add-video-downloader).
 *
 * Covers:
 * - extractUrls: mixed text extraction, deduplication, trailing punctuation cleanup, invalid URL discard
 * - routeEngines: domain routing (lux-preferred domains / default yt-dlp), manual override, single-engine fallback
 * - compareDateVersion: manifest version comparison (yt-dlp date format)
 * - parseYtDlpProgressLine / parseYtDlpPreflightJson: progress template and -J metadata
 * - parseYtDlpFilePathLine: --print file path sentinel line (JSON ASCII escaping prevents Windows code page mojibake)
 * - parseLuxProgressChunk / parseLuxPreflightJson: progress text and -j metadata (including fallback detection)
 * - pickLuxStreamId / parseLuxQualityHeight: quality tier -> lux stream selection (step down to closest tier)
 * - isValidCookieProfileId / isValidCookieDomain / isDownloadableHttpUrl:
 *   profile id path traversal, bare TLD domain, engine CLI URL boundary checks
 * - isLikelyOutdatedEngineError / tailForError: error classification and truncation
 */
import {
  extractUrls,
  routeEngines,
  LUX_PREFERRED_DOMAINS,
  COOKIE_SITE_PRESETS,
  matchCookieProfile,
  isValidCookieProfileId,
  isValidCookieDomain,
  isDownloadableHttpUrl,
} from '../types/download';
import { compareDateVersion } from '../main/helpers/download/versionCompare';
import {
  claimSubtitleFileNames,
  parseYtDlpProgressLine,
  parseYtDlpFilePathLine,
  parseYtDlpPreflightJson,
  parseLuxProgressChunk,
  parseLuxPreflightJson,
  parseLuxQualityHeight,
  pickLuxStreamId,
  isLikelyOutdatedEngineError,
  isLikelyAuthError,
  isLuxPartFileName,
  tailForError,
  YTDLP_PROGRESS_TEMPLATE,
} from '../main/helpers/videoDownload/parsers';
import {
  parseNetscapeCookies,
  serializeNetscapeCookies,
  filterCookiesByDomains,
  cookiesFromRawString,
  computeCookieStatus,
  normalizeExpiryToUnixSeconds,
} from '../main/helpers/videoDownload/cookies';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson === expectedJson) {
    passed++;
  } else {
    failed++;
    console.error(
      `✗ ${name}\n    expected: ${expectedJson}\n    actual:   ${actualJson}`,
    );
  }
}

function ok(condition: boolean, name: string): void {
  eq(condition, true, name);
}

function run(): void {
  // ==========================================================
  // extractUrls (spec: Download page and batch link input)
  // ==========================================================
  eq(
    extractUrls(
      'look at this https://www.youtube.com/watch?v=abc123 Super funny\nhttps://b23.tv/xyz\u3002\nhttps://www.youtube.com/watch?v=abc123',
    ),
    ['https://www.youtube.com/watch?v=abc123', 'https://b23.tv/xyz'],
    'extractUrls: mixed text extraction + deduplication + trailing Chinese period cleanup',
  );
  eq(extractUrls(''), [], 'extractUrls: empty text');
  eq(extractUrls('A paragraph without a link http://'), [], 'extractUrls: illegal URL discard');
  eq(
    extractUrls('(https://example.com/v/1), [https://example.com/v/2]'),
    ['https://example.com/v/1', 'https://example.com/v/2'],
    'extractUrls: Multiple links in one line + brackets/Comma adhesion cleaning',
  );
  eq(
    extractUrls('ftp://example.com/file with https://ok.com/v'),
    ['https://ok.com/v'],
    'extractUrls: Take only http(s)',
  );

  // ==========================================================
  // routeEngines (spec: Engine routing and failure fallback)
  // ==========================================================
  const BOTH: Array<'yt-dlp' | 'lux'> = ['yt-dlp', 'lux'];
  eq(
    routeEngines('https://www.bilibili.com/video/BV1', 'auto', BOTH),
    ['yt-dlp', 'lux'],
    'routeEngines: bilibili → yt-dlp priority (anonymous 1080P vs lux 480P)',
  );
  eq(
    routeEngines('https://b23.tv/abc', 'auto', BOTH),
    ['yt-dlp', 'lux'],
    'routeEngines: b23.tv short chain bilibili go yt-dlp',
  );
  eq(
    routeEngines('https://www.youtube.com/watch?v=1', 'auto', BOTH),
    ['yt-dlp', 'lux'],
    'routeEngines: Missed domain → yt-dlp Priority',
  );
  eq(
    routeEngines('https://v.douyin.com/x/', 'auto', BOTH),
    ['lux', 'yt-dlp'],
    'routeEngines: douyin subdomain matching',
  );
  eq(
    routeEngines('https://v.douyin.com/x/', 'auto', ['yt-dlp']),
    ['yt-dlp'],
    'routeEngines: single-engine fallback (lux-preferred domain uses yt-dlp when lux is not installed)',
  );
  eq(
    routeEngines('https://www.youtube.com/watch?v=1', 'lux', BOTH),
    ['lux'],
    'routeEngines: Manually specify skip routing and fallback',
  );
  eq(
    routeEngines('https://www.youtube.com/watch?v=1', 'lux', ['yt-dlp']),
    [],
    'routeEngines: Manually specified but not installed → empty',
  );
  eq(
    routeEngines('not-a-url', 'auto', BOTH),
    ['yt-dlp', 'lux'],
    'routeEngines: illegal URL Go to default order',
  );
  ok(
    LUX_PREFERRED_DOMAINS.includes('xiaohongshu.com'),
    'routeEngines: The routing table contains Xiaohongshu',
  );

  // ==========================================================
  // compareDateVersion (spec: Downloader in-app updates)
  // ==========================================================
  ok(
    compareDateVersion('2026.07.04', '2026.06.09') > 0,
    'versionCompare: The new version is larger than the old version',
  );
  ok(
    compareDateVersion('2026-07-04', '2026.07.04') === 0,
    'versionCompare: delimiter normalized equal',
  );

  // ==========================================================
  // yt-dlp Progress template analysis
  // ==========================================================
  ok(
    YTDLP_PROGRESS_TEMPLATE.startsWith('VIDEO-DUBBING-DL;'),
    'ytdlp: Templates carry machine-readable prefixes',
  );
  eq(
    parseYtDlpProgressLine('VIDEO-DUBBING-DL;  12.3%; 3.21MiB/s;00:41'),
    { progress: 12.3, speed: '3.21MiB/s', eta: '00:41' },
    'ytdlp: progress line parsing (percentage/speed/ETA)',
  );
  eq(
    parseYtDlpProgressLine('VIDEO-DUBBING-DL; 100.0%;Unknown;Unknown'),
    { progress: 100 },
    'ytdlp: Unknown speed/ETA No pass-through',
  );
  eq(
    parseYtDlpProgressLine('[download] Destination: foo.mp4'),
    null,
    'ytdlp: Non-progress row return null',
  );

  // ==========================================================
  // yt-dlp --print File path sentinel line parsing
  // (%(filepath)j outputs ASCII-escaped JSON so bytes are not corrupted under Windows ANSI code pages)
  // ==========================================================
  eq(
    parseYtDlpFilePathLine(
      'VIDEO-DUBBING-FILE;"C:\\\\Users\\\\u\\\\Downloads\\\\The most important theorem in (differential) geometry \\uff5c Euler characteristic #3 [m2Ba6Mlv1LY].mp4"',
    ),
    'C:\\Users\\u\\Downloads\\The most important theorem in (differential) geometry \uff5c Euler characteristic #3 [m2Ba6Mlv1LY].mp4',
    'ytdlp: JSON escaped path restoration (fullwidth vertical bar \\uff5c + Windows backslash)',
  );
  eq(
    parseYtDlpFilePathLine(
      'VIDEO-DUBBING-FILE;"/tmp/a \\"quoted\\" title.mp4"',
    ),
    '/tmp/a "quoted" title.mp4',
    'ytdlp: JSON Path embedded quotation mark restoration',
  );
  eq(
    parseYtDlpFilePathLine(
      'VIDEO-DUBBING-FILE;/Users/x/Movies/geometry \uff5c Euler.mp4',
    ),
    '/Users/x/Movies/geometry \uff5c Euler.mp4',
    'ytdlp: non-JSON raw path backward compatibility',
  );
  eq(
    parseYtDlpFilePathLine('[Merger] Merging formats into "out.mp4"'),
    null,
    'ytdlp: Return without sentinel prefix null',
  );
  eq(
    parseYtDlpFilePathLine('VIDEO-DUBBING-FILE;  '),
    null,
    'ytdlp: Empty path return null',
  );

  // ==========================================================
  // yt-dlp -J Preflight parsing
  // ==========================================================
  eq(
    parseYtDlpPreflightJson(
      JSON.stringify({
        title: 'Test Video',
        duration: 213.5,
        thumbnail: 'https://i.ytimg.com/t.jpg',
        formats: [
          { height: 720 },
          { height: 1080 },
          { height: null },
          { height: 1080 },
        ],
      }),
    ),
    {
      title: 'Test Video',
      duration: 213.5,
      thumbnail: 'https://i.ytimg.com/t.jpg',
      heights: [1080, 720],
    },
    'ytdlp preflight: single video (title/duration/resolution deduplicated descending)',
  );
  eq(
    parseYtDlpPreflightJson(
      JSON.stringify({
        _type: 'playlist',
        title: 'My List',
        entries: [
          { url: 'https://youtu.be/1', title: 'ep1' },
          { url: 'https://youtu.be/2' },
          { title: 'no-url-entry' },
        ],
      }),
    ),
    {
      title: 'My List',
      playlistCount: 3,
      playlistItems: [
        { url: 'https://youtu.be/1', title: 'ep1' },
        { url: 'https://youtu.be/2' },
      ],
    },
    'ytdlp preflight: playlist (entry count + valid entry extraction)',
  );

  // ==========================================================
  // yt-dlp preflight official subtitles (spec: Preflight before downloading - Official subtitle badge)
  // ==========================================================
  eq(
    parseYtDlpPreflightJson(
      JSON.stringify({
        title: 'Subbed',
        subtitles: {
          'zh-Hans': [{}],
          en: [{}],
          live_chat: [{}],
          rechat: [{}],
          danmaku: [{ ext: 'xml' }],
        },
        automatic_captions: { ja: [{}], ko: [{}] },
      }),
    ),
    { title: 'Subbed', subtitleLangs: ['en', 'zh-Hans'] },
    'ytdlp preflight: Official subtitles language sorting + live_chat Cull + Ignore automatic subtitles',
  );
  eq(
    parseYtDlpPreflightJson(
      JSON.stringify({
        title: 'AutoOnly',
        subtitles: {},
        automatic_captions: { en: [{}] },
      }),
    ),
    { title: 'AutoOnly' },
    'ytdlp preflight: Automatic subtitles only → None subtitleLangs',
  );
  eq(
    parseYtDlpPreflightJson(
      JSON.stringify({
        title: 'LiveOnly',
        subtitles: { live_chat: [{}], rechat: [{}], danmaku: [{ ext: 'xml' }] },
      }),
    ),
    { title: 'LiveOnly' },
    'ytdlp preflight: only live_chat → None subtitleLangs',
  );

  // ==========================================================
  // Subtitle file claiming (spec: Direct source subtitles - Claim by video stem)
  // ==========================================================
  const dirListing = [
    'Foo Video [abc123].mp4',
    'Foo Video [abc123].en.srt',
    'Foo Video [abc123].zh-Hans.vtt',
    'Foo Video [abc123].live_chat.json',
    'Foo Video [abc123].srt.part',
    'Bar Video [xyz789].en.srt',
    'Foo Video [abc123] another.en.srt',
    'Laughter all over the world[0].mp4',
  ];
  eq(
    claimSubtitleFileNames('Foo Video [abc123].mp4', dirListing),
    ['Foo Video [abc123].en.srt', 'Foo Video [abc123].zh-Hans.vtt'],
    'claimSubs: multi-language claim on same stem (srt/vtt) + exclude unrelated/json/part + sorted',
  );
  eq(
    claimSubtitleFileNames('Foo Video [abc123].mp4', [
      'Foo Video [abc123].srt',
    ]),
    [],
    'claimSubs: bare `stem.srt` (no language infix) not claimed',
  );
  eq(
    claimSubtitleFileNames('Ep 1 [id1].mp4', ['Ep 1.5 [id2].en.srt']),
    [],
    'claimSubs: no false match on similar stems ([id] uniqueness)',
  );
  eq(
    claimSubtitleFileNames('demo.mkv', ['demo.en.ASS', 'demo.en.ssa']),
    ['demo.en.ASS'],
    'claimSubs: Extensions are not case sensitive + ssa Not in the whitelist',
  );
  eq(claimSubtitleFileNames('.mp4', ['.en.srt']), [], 'claimSubs: empty backbone defense');

  // ==========================================================
  // lux parse
  // ==========================================================
  eq(
    parseLuxProgressChunk(
      ' 1.10 MiB / 720.00 MiB [>--------------] 0.15% 3.20 MiB/s 00m41s',
    ),
    { progress: 0.15, speed: '3.20MiB/s' },
    'lux: Progress bar text analysis',
  );
  eq(
    parseLuxProgressChunk('Downloading segment 3...'),
    null,
    'lux: no-percent text returns null (triggers file-size polling fallback)',
  );
  eq(
    parseLuxProgressChunk('10.0% ... 55.5%'),
    { progress: 55.5 },
    'lux: Take the last of multiple percentages',
  );
  eq(
    parseLuxPreflightJson(
      JSON.stringify([
        {
          title: 'Bsite video',
          streams: {
            '80': { parts: [{ size: 1000 }, { size: 2000 }] },
            '32': { size: 500 },
          },
        },
      ]),
    ),
    {
      title: 'Bsite video',
      totalBytes: 3000,
      luxStreams: [
        { id: '80', size: 3000 },
        { id: '32', size: 500 },
      ],
    },
    'lux preflight: title + largest stream size (parts sum) + stream list sorted descending by size',
  );
  eq(
    parseLuxPreflightJson(JSON.stringify([{ title: 'a' }, { title: 'b' }])),
    { title: 'a', playlistCount: 2 },
    'lux preflight: multiple entries → playlistCount (no single stream list, omits luxStreams)',
  );

  // ==========================================================
  // lux quality selection (spec: Quality tiers - Step down when unavailable)
  // ==========================================================
  const luxStreams = [
    { id: '116', quality: 'HD 1080P60', size: 900 },
    { id: '80', quality: 'HD 1080P', size: 800 },
    { id: '64', quality: 'HD 720P', size: 500 },
    { id: '32', quality: 'clear 480P', size: 300 },
  ];
  eq(
    pickLuxStreamId(luxStreams, 'best'),
    undefined,
    'luxStream: best does not pick stream (lux default best)',
  );
  eq(
    pickLuxStreamId(luxStreams, '1080p'),
    '116',
    'luxStream: 1080p picks highest tier ≤1080 (larger size wins tie)',
  );
  eq(pickLuxStreamId(luxStreams, '720p'), '64', 'luxStream: 720p gear hit');
  eq(
    pickLuxStreamId([{ id: '80', quality: 'HD 1080P' }], '720p'),
    '80',
    'luxStream: All above target → Take the lowest gear nearby',
  );
  eq(
    pickLuxStreamId([{ id: 'hd', quality: 'ultra clear' }], '1080p'),
    undefined,
    'luxStream: Highly unresolvable → lux Default',
  );
  eq(pickLuxStreamId(undefined, '1080p'), undefined, 'luxStream: No stream list');
  eq(
    parseLuxQualityHeight('HD 1080P60'),
    1080,
    'luxStream: quality string height parsing (frame rate after P)',
  );
  eq(
    parseLuxQualityHeight('4K ultra clear'),
    undefined,
    'luxStream: None <height>P Shape not parsed',
  );

  // ==========================================================
  // lux segment filename detection (intermediate artifacts before merge cannot be claimed as final output)
  // ==========================================================
  ok(
    isLuxPartFileName('Laughter all over the world[0].mp4', 'Laughter all over the world'),
    'luxPart: baseName + [0] Video fragmentation',
  );
  ok(
    isLuxPartFileName('Laughter all over the world[1].m4a', 'Laughter all over the world'),
    'luxPart: baseName + [1] Audio fragmentation',
  );
  ok(
    !isLuxPartFileName('Laughter all over the world.mp4', 'Laughter all over the world'),
    'luxPart: The finished product after merging is not a shard',
  );
  ok(
    !isLuxPartFileName('Other videos[0].mp4', 'Laughter all over the world'),
    'luxPart: baseName No match, no claim',
  );
  ok(isLuxPartFileName('a title[0].mp4'), 'luxPart: None baseName time heuristic hits');
  ok(
    !isLuxPartFileName('Big Buck Bunny [BigBuckBunny_124].avi'),
    'luxPart: yt-dlp letters of id Suffix is not misjudged',
  );
  ok(
    !isLuxPartFileName('year in review [2024].mp4'),
    'luxPart: 3+ digit suffixes are not misclassified (title year)',
  );

  // ==========================================================
  // Error classification and clipping
  // ==========================================================
  ok(
    isLikelyOutdatedEngineError(
      'ERROR: Unsupported URL: https://example.com/x',
    ),
    'error: Unsupported URL → Suspected to be outdated',
  );
  ok(
    isLikelyOutdatedEngineError('Unable to extract player version'),
    'error: Unable to extract → Suspected to be outdated',
  );
  ok(
    !isLikelyOutdatedEngineError('HTTP Error 403: Forbidden'),
    'error: 403 Not considered too old',
  );
  eq(
    tailForError('line1\nERROR: bad thing happened\nline3\n'),
    'ERROR: bad thing happened',
    'error: Prioritize extraction ERROR OK',
  );
  eq(tailForError('a\nb\nc\nd'), 'b | c | d', 'error: None ERROR Take the last line when row');
  for (const cause of [
    'unable to get video ID',
    'unexpected end of JSON input',
    'request error: HTTP 403',
  ]) {
    eq(
      tailForError(
        `Downloading https://www.douyin.com/jingxuan?modal_id=7693844311170993417 error:\n${cause}\ngithub.com/iawia002/lux/extractors/douyin.(*extractor).Extract\n\tgithub.com/iawia002/lux/extractors/douyin/douyin.go:59\n`,
      ),
      cause,
      `error: lux shows actual cause ${cause}, rather than just error header or Go stack`,
    );
  }

  // ==========================================================
  // matchCookieProfile (spec: Subprocess environment injection - URL -> Profile matching)
  // ==========================================================
  const presetMatchList = COOKIE_SITE_PRESETS.map((p) => ({
    id: p.id,
    matchDomains: p.matchDomains,
  }));
  for (const [url, id] of [
    ['https://v.douyin.com/abc/', 'douyin'],
    ['https://xhslink.com/a/abc', 'xiaohongshu'],
    ['https://v.kuaishou.com/abc', 'kuaishou'],
    ['https://x.com/user/status/1', 'twitter'],
    ['https://twitter.com/user/status/1', 'twitter'],
  ]) {
    eq(matchCookieProfile(url, presetMatchList), id, `auto cookie site ${id}`);
  }
  eq(
    matchCookieProfile('https://www.douyin.com/video/1', [
      { id: 'broad', matchDomains: ['douyin.com'] },
      { id: 'specific', matchDomains: ['www.douyin.com'] },
    ]),
    'specific',
    'more specific site definition takes precedence over a parent domain',
  );
  eq(
    matchCookieProfile('file://douyin.com/test', presetMatchList),
    null,
    'cookie injection only accepts http(s)',
  );
  eq(
    matchCookieProfile('https://www.bilibili.com/video/BV1', presetMatchList),
    'bilibili',
    'matchCookie: bilibili Main domain hit',
  );
  eq(
    matchCookieProfile('https://b23.tv/abc', presetMatchList),
    'bilibili',
    'matchCookie: b23.tv Short chain alias hit bilibili',
  );
  eq(
    matchCookieProfile('https://youtu.be/xyz', presetMatchList),
    'youtube',
    'matchCookie: youtu.be Alias hit youtube',
  );
  eq(
    matchCookieProfile('https://www.youtube.com/watch?v=1', presetMatchList),
    'youtube',
    'matchCookie: youtube subdomain hit',
  );
  eq(
    matchCookieProfile('https://example.com/v', presetMatchList),
    null,
    'matchCookie: Return on miss null',
  );
  eq(
    matchCookieProfile('not-a-url', presetMatchList),
    null,
    'matchCookie: illegal URL Return null',
  );
  eq(
    matchCookieProfile('https://www.bilibili.com/x', [
      { id: 'bilibili', matchDomains: ['bilibili.com'], configured: false },
    ]),
    null,
    'matchCookie: unconfigured profile (configured:false) skipped',
  );
  eq(
    matchCookieProfile('https://vimeo.com/1', [
      { id: 'custom-1', matchDomains: ['vimeo.com'] },
    ]),
    'custom-1',
    'matchCookie: Custom domain name file hit',
  );

  // ==========================================================
  // Netscape parse / filter / serialization
  // ==========================================================
  const biliSess = [
    '#HttpOnly_.bilibili.com',
    'TRUE',
    '/',
    'TRUE',
    '1893456000',
    'SESSDATA',
    'abc',
  ].join('\t');
  const biliJct = [
    '.bilibili.com',
    'TRUE',
    '/',
    'FALSE',
    '0',
    'bili_jct',
    'def',
  ].join('\t');
  const twitterTok = [
    '.twitter.com',
    'TRUE',
    '/',
    'TRUE',
    '1893456000',
    'auth_token',
    'zzz',
  ].join('\t');
  const sampleFile = [
    '# Netscape HTTP Cookie File',
    '',
    biliSess,
    biliJct,
    'malformed-line-without-tabs',
  ].join('\n');
  const parsedCookies = parseNetscapeCookies(sampleFile);
  eq(
    parsedCookies.length,
    2,
    'netscape: comments/blank lines/insufficient fields skipped, #HttpOnly_ data rows preserved',
  );
  eq(parsedCookies[0].name, 'SESSDATA', 'netscape: First line name');
  eq(parsedCookies[0].expiry, 1893456000, 'netscape: expiry parse');
  eq(parsedCookies[1].expiry, 0, 'netscape: session cookie expiry=0');
  eq(
    parsedCookies[0].domain,
    '.bilibili.com',
    'netscape: #HttpOnly_ prefix from domain peel off',
  );
  eq(parsedCookies[0].httpOnly, true, 'netscape: #HttpOnly_ → httpOnly mark');
  eq(parsedCookies[1].httpOnly, false, 'netscape: Ordinary line httpOnly=false');
  // Serialization must not write back #HttpOnly_ (lux's cookiemonster discards lines starting with # as comments)
  const serialized = serializeNetscapeCookies(parsedCookies);
  ok(
    !serialized.includes('#HttpOnly_'),
    'netscape: serialized output omits #HttpOnly_ prefix (lux compatible)',
  );
  ok(
    /^\.bilibili\.com\tTRUE\t\/\tTRUE\t1893456000\tSESSDATA\t/m.test(
      serialized,
    ),
    'netscape: HttpOnly cookie serialize to normal domain OK',
  );
  // Fault tolerance for legacy corrupted .#HttpOnly_.x: prefix still recognized before first TAB, domain restored
  const corrupted = [
    '.#HttpOnly_.bilibili.com',
    'TRUE',
    '/',
    'TRUE',
    '1893456000',
    'SESSDATA',
    'abc',
  ].join('\t');
  eq(
    parseNetscapeCookies(corrupted)[0].domain,
    '.bilibili.com',
    'netscape: Fault Tolerance Historical Corruption Prefix .#HttpOnly_ → restore domain',
  );

  // ==========================================================
  // expiry normalization (Chrome native microseconds / milliseconds → Unix seconds)
  // ==========================================================
  eq(
    normalizeExpiryToUnixSeconds(1795317817),
    1795317817,
    'expiry: Already Unix Return seconds as is',
  );
  eq(
    normalizeExpiryToUnixSeconds(13439791416831512),
    1795317817,
    'expiry: Chromium microseconds (since 1601) → Unix seconds (actual Bilibili SESSDATA value)',
  );
  eq(
    normalizeExpiryToUnixSeconds(1795317817000),
    1795317817,
    'expiry: milliseconds→seconds',
  );
  eq(normalizeExpiryToUnixSeconds(0), 0, 'expiry: 0 session cookie');
  eq(normalizeExpiryToUnixSeconds(NaN), 0, 'expiry: illegal→0');
  ok(
    !Number.isNaN(
      new Date(
        normalizeExpiryToUnixSeconds(13439791416831512) * 1000,
      ).getTime(),
    ),
    'expiry: normalized value produces valid new Date (not Invalid Date)',
  );
  // Netscape portable Chromium Microsecond timestamps should also be normalized
  const microLine = [
    '#HttpOnly_.bilibili.com',
    'TRUE',
    '/',
    'TRUE',
    '13439791416831512',
    'SESSDATA',
    'abc',
  ].join('\t');
  eq(
    parseNetscapeCookies(microLine)[0].expiry,
    1795317817,
    'netscape: Inside the industry Chromium microseconds expiry be normalized',
  );
  eq(
    filterCookiesByDomains(
      parseNetscapeCookies([biliSess, twitterTok].join('\n')),
      ['bilibili.com'],
    ).length,
    1,
    'netscape: domain filter removes unrelated sites (with #HttpOnly_ / leading dot normalization)',
  );
  const douyinCookies = parseNetscapeCookies(
    [
      '.douyin.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture',
      'www.douyin.com\tFALSE\t/\tTRUE\t0\tweb_cookie\tfixture',
      'live.www.douyin.com\tFALSE\t/\tTRUE\t0\tchild_cookie\tfixture',
      'douyin.com\tFALSE\t/\tTRUE\t0\thost_only_parent\tfixture',
      '.live.douyin.com\tTRUE\t/\tTRUE\t0\tsibling_cookie\tfixture',
      '.notdouyin.com\tTRUE\t/\tTRUE\t0\tunrelated_cookie\tfixture',
      '.douyin.com.example.com\tTRUE\t/\tTRUE\t0\tlookalike_cookie\tfixture',
      '.com\tTRUE\t/\tTRUE\t0\ttld_cookie\tfixture',
    ].join('\n'),
  );
  eq(
    filterCookiesByDomains(douyinCookies, ['www.douyin.com']).map(
      (c) => c.name,
    ),
    ['sessionid', 'web_cookie', 'child_cookie'],
    'netscape: www archive keeps cookies for parent domain, excluding host-only parent, sibling domains, and unrelated domains',
  );
  eq(
    parseNetscapeCookies(serializeNetscapeCookies(parsedCookies)).length,
    2,
    'netscape: parseable after serialization (round-trip)',
  );

  // ==========================================================
  // original Cookie string synthesis
  // ==========================================================
  const synth = cookiesFromRawString(
    'SESSDATA=xxx; bili_jct=yyy',
    'bilibili.com',
  );
  const mixedExpiry = [
    { ...synth[0], name: 'tracking', expiry: 10 },
    { ...synth[0], name: 'session', expiry: 0 },
  ];
  eq(
    computeCookieStatus(mixedExpiry, [], 20).expired,
    false,
    'an expired tracking cookie cannot invalidate an unknown session',
  );
  eq(
    computeCookieStatus(mixedExpiry, [], 20).expiresAt,
    undefined,
    'unknown session validity has no guessed expiration date',
  );
  eq(
    computeCookieStatus([{ ...synth[0], expiry: 10 }], [], 20).expired,
    true,
    'a jar with only expired cookies can be marked expired',
  );
  eq(synth.length, 2, 'rawCookie: Semicolon separates two lines');
  eq(synth[0].domain, '.bilibili.com', 'rawCookie: Main domain with leading dot covering sub-domain');
  eq(synth[0].expiry, 0, 'rawCookie: session cookie No expiry');
  ok(synth[0].secure, 'rawCookie: secure=TRUE');
  eq(
    cookiesFromRawString('  ; =noname; onlyname', 'x.com').length,
    0,
    'rawCookie: All illegal fragments are discarded',
  );

  // ==========================================================
  // Profile status calculation (expiration check)
  // ==========================================================
  eq(
    computeCookieStatus(parsedCookies, ['SESSDATA'], 1000000000).expired,
    false,
    'cookieStatus: key cookie Not expired',
  );
  eq(
    computeCookieStatus(parsedCookies, ['SESSDATA'], 2000000000).expired,
    true,
    'cookieStatus: key cookie Expired',
  );
  eq(
    computeCookieStatus(parsedCookies, ['SESSDATA'], 1000000000).expiresAt,
    1893456000,
    'cookieStatus: expiresAt Get the key cookie',
  );
  eq(
    computeCookieStatus(
      cookiesFromRawString('a=b; c=d', 'x.com'),
      [],
      1000000000,
    ).expiresAt,
    undefined,
    'cookieStatus: full session cookie → expiresAt Default',
  );

  // ==========================================================
  // isLikelyAuthError (spec: Cookie expiration prompt - Auth characteristics)
  // ==========================================================
  ok(isLikelyAuthError('HTTP Error 403: Forbidden'), 'authError: 403 hit');
  ok(
    isLikelyAuthError('This video is members-only content'),
    'authError: members-only hit',
  );
  ok(isLikelyAuthError('Need to log in to watch'), 'authError: Chinese requires login');
  ok(
    isLikelyAuthError('\u5927\u4f1a\u5458\u4e13\u4eab\u6e05\u6670\u5ea6'),
    'authError: Big member hit',
  );
  ok(
    !isLikelyAuthError('HTTP Error 404: Not Found'),
    'authError: 404 Not considered authentication',
  );
  ok(
    !isLikelyAuthError('Unsupported URL: https://x'),
    'authError: If the extractor fails, it will not be judged as authentication.',
  );
  const comboErr =
    'yt-dlp: HTTP Error 403: Forbidden || lux: unable to extract';
  ok(isLikelyAuthError(comboErr), 'authError: Combined information hit authentication');
  ok(
    isLikelyOutdatedEngineError(comboErr),
    'authError: combined message also contains outdated-engine markers (scheduler prepends cookie hint first)',
  );

  // ==========================================================
  // isValidCookieProfileId (security: id interpolated into {id}.cookies path, prevent traversal)
  // ==========================================================
  ok(isValidCookieProfileId('bilibili'), 'profileId: Default bilibili');
  ok(isValidCookieProfileId('youtube'), 'profileId: Default youtube');
  ok(
    isValidCookieProfileId('custom-6f9619ff-8b86-d011-b42d-00cf4fc964ff'),
    'profileId: custom-<uuid>',
  );
  ok(!isValidCookieProfileId('../../evil'), 'profileId: Path crossing denied');
  ok(!isValidCookieProfileId('bilibili/../x'), 'profileId: Embedded path segments rejected');
  ok(!isValidCookieProfileId('custom-..'), 'profileId: Not uuid custom reject');
  ok(!isValidCookieProfileId(''), 'profileId: Empty string rejects');
  ok(!isValidCookieProfileId(undefined), 'profileId: Non-string rejection');

  // ==========================================================
  // isValidCookieDomain (security: bare TLD suffix matches whole internet + lux includes entire jar)
  // ==========================================================
  ok(isValidCookieDomain('bilibili.com'), 'cookieDomain: regular domain name');
  ok(isValidCookieDomain('b23.tv'), 'cookieDomain: short domain name');
  ok(isValidCookieDomain('EXAMPLE.COM'), 'cookieDomain: Case normalization');
  ok(!isValidCookieDomain('com'), 'cookieDomain: naked TLD reject');
  ok(!isValidCookieDomain('evil.com/path'), 'cookieDomain: Reject with path');
  ok(!isValidCookieDomain('.com'), 'cookieDomain: Empty tags rejected');
  ok(!isValidCookieDomain('-bad.com'), 'cookieDomain: Tags starting with a hyphen are rejected');
  ok(!isValidCookieDomain(''), 'cookieDomain: Empty string rejects');

  // ==========================================================
  // isDownloadableHttpUrl (security: URL passed directly to engine CLI, allow http(s) only)
  // ==========================================================
  ok(
    isDownloadableHttpUrl('https://www.youtube.com/watch?v=1'),
    'httpUrl: https release',
  );
  ok(isDownloadableHttpUrl('http://example.com/v'), 'httpUrl: http release');
  ok(!isDownloadableHttpUrl('file:///etc/passwd'), 'httpUrl: file Agreement rejected');
  ok(
    !isDownloadableHttpUrl('javascript:alert(1)'),
    'httpUrl: javascript Agreement rejected',
  );
  ok(
    !isDownloadableHttpUrl('-o/tmp/evil'),
    'httpUrl: pseudo-URL starting with `-` rejected (lux parameter injection surface)',
  );
  ok(!isDownloadableHttpUrl(''), 'httpUrl: Empty string rejects');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run();
