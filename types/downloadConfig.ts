/**
 * Download endpoint (mirror / proxy) configuration.
 *
 * Centrally manages all user-overridable download base URLs as a single source
 * of truth: main-process downloaders read from here and the renderer settings
 * page edits them here, avoiding hardcoded mirror/proxy URLs scattered across
 * the codebase that would require updates in multiple places and a new release.
 *
 * This file must remain pure TS with no Electron/Node side effects so the
 * renderer can import it directly.
 */
export interface DownloadEndpointConfig {
  /** GitHub site base URL (with scheme, no trailing slash), e.g., https://github.com */
  githubBase: string;
  /** GitHub proxy prefix (with scheme, no trailing slash); `/` is added automatically when joining, e.g., https://gh-proxy.com */
  githubProxyPrefix: string;
  /** GitCode site base URL (with scheme, no trailing slash), e.g., https://gitcode.com */
  gitcodeBase: string;
  /** HuggingFace China mirror base URL (with scheme, no trailing slash), e.g., https://hf-mirror.com */
  huggingFaceMirror: string;
  /** HuggingFace official base URL (with scheme, no trailing slash), e.g., https://huggingface.co */
  huggingFaceOfficial: string;
  /** ModelScope site base URL (with scheme, no trailing slash), e.g., https://modelscope.cn */
  modelScopeBase: string;
}

export const DEFAULT_DOWNLOAD_ENDPOINTS: DownloadEndpointConfig = {
  githubBase: 'https://github.com',
  githubProxyPrefix: 'https://gh-proxy.com',
  gitcodeBase: 'https://gitcode.com',
  huggingFaceMirror: 'https://hf-mirror.com',
  huggingFaceOfficial: 'https://huggingface.co',
  modelScopeBase: 'https://modelscope.cn',
};

/**
 * Fields exposed to users for editing on the settings page in P0 (remaining fields keep defaults for future expansion).
 * Order matches the display order on the settings page.
 */
export const EDITABLE_DOWNLOAD_ENDPOINT_KEYS: (keyof DownloadEndpointConfig)[] =
  ['githubProxyPrefix', 'huggingFaceMirror', 'modelScopeBase', 'gitcodeBase'];

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Base URL: with scheme and no trailing slash; prepends `https://` if scheme is missing; falls back to default if empty. */
function normalizeBase(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  let v = value.trim();
  if (!v) return fallback;
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  v = stripTrailingSlash(v);
  return v || fallback;
}

/**
 * Merges user overrides (which may have partial fields, empty values, or invalid values)
 * with defaults into a complete, normalized configuration.
 * Any missing or invalid field falls back to its corresponding default so downstream
 * consumers always receive usable URLs.
 */
export function normalizeDownloadEndpoints(
  raw: Partial<DownloadEndpointConfig> | undefined | null,
): DownloadEndpointConfig {
  const r = raw ?? {};
  return {
    githubBase: normalizeBase(
      r.githubBase,
      DEFAULT_DOWNLOAD_ENDPOINTS.githubBase,
    ),
    githubProxyPrefix: normalizeBase(
      r.githubProxyPrefix,
      DEFAULT_DOWNLOAD_ENDPOINTS.githubProxyPrefix,
    ),
    gitcodeBase: normalizeBase(
      r.gitcodeBase,
      DEFAULT_DOWNLOAD_ENDPOINTS.gitcodeBase,
    ),
    huggingFaceMirror: normalizeBase(
      r.huggingFaceMirror,
      DEFAULT_DOWNLOAD_ENDPOINTS.huggingFaceMirror,
    ),
    huggingFaceOfficial: normalizeBase(
      r.huggingFaceOfficial,
      DEFAULT_DOWNLOAD_ENDPOINTS.huggingFaceOfficial,
    ),
    modelScopeBase: normalizeBase(
      r.modelScopeBase,
      DEFAULT_DOWNLOAD_ENDPOINTS.modelScopeBase,
    ),
  };
}
