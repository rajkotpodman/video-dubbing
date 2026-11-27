import {
  DownloadEndpointConfig,
  normalizeDownloadEndpoints,
} from '../../../types/downloadConfig';

export type { DownloadEndpointConfig } from '../../../types/downloadConfig';
export {
  DEFAULT_DOWNLOAD_ENDPOINTS,
  EDITABLE_DOWNLOAD_ENDPOINT_KEYS,
  normalizeDownloadEndpoints,
} from '../../../types/downloadConfig';

/**
 * Read the currently active download endpoint configuration (store user overrides merged with defaults).
 * Re-reads on every call so changes saved in Settings take effect immediately without restarting or rebuilding.
 */
export function getDownloadEndpoints(): DownloadEndpointConfig {
  let raw: Partial<DownloadEndpointConfig> | undefined;
  try {
    // Lazy require: store calls electron app.getPath() at module load time;
    // a top-level import would crash any pure function importing this module (e.g. model catalogs)
    // in non-Electron environments (unit tests / scripts). Load on demand here; runtime behavior is unchanged.
    const { store } = require('../store') as typeof import('../store');
    const settings = store.get('settings') as
      | { downloadEndpoints?: Partial<DownloadEndpointConfig> }
      | undefined;
    raw = settings?.downloadEndpoints;
  } catch {
    raw = undefined;
  }
  return normalizeDownloadEndpoints(raw);
}

export function getGithubBase(): string {
  return getDownloadEndpoints().githubBase;
}

export function getGithubProxyPrefix(): string {
  return getDownloadEndpoints().githubProxyPrefix;
}

export function getGitcodeBase(): string {
  return getDownloadEndpoints().gitcodeBase;
}

export function getModelScopeBase(): string {
  return getDownloadEndpoints().modelScopeBase;
}

/**
 * Resolve the HuggingFace base URL (with protocol, no trailing slash): uses official when source==='huggingface',
 * otherwise uses the domestic mirror. Preserves existing downloader semantics (defaults to mirror).
 */
export function getHfHost(source?: string): string {
  const ep = getDownloadEndpoints();
  return source === 'huggingface'
    ? ep.huggingFaceOfficial
    : ep.huggingFaceMirror;
}

/**
 * HuggingFace fallback base URL list (with protocol): official first when source==='huggingface', otherwise mirror first.
 * Used by downloaders that fall back across multiple bases in order (e.g. funasr).
 */
export function getHfHosts(source?: string): string[] {
  const ep = getDownloadEndpoints();
  return source === 'huggingface'
    ? [ep.huggingFaceOfficial, ep.huggingFaceMirror]
    : [ep.huggingFaceMirror, ep.huggingFaceOfficial];
}

/** Wrap a full GitHub URL with the configured proxy prefix (automatically inserts / between prefix and URL). */
export function wrapGithubProxy(githubUrl: string): string {
  return `${getGithubProxyPrefix()}/${githubUrl}`;
}
