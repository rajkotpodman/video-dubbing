/**
 * Pure mapping logic from proxy settings to global-agent runtime configuration.
 * Kept in a separate file without Electron/store imports so Node unit tests can import it directly.
 */

export interface ProxySettings {
  proxyMode?: 'none' | 'custom';
  proxyUrl?: string;
  proxyNoProxy?: string;
}

export interface ProxyEnv {
  httpProxy: string;
  noProxy: string;
}

export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1';

/**
 * Pure function: maps proxy settings to {httpProxy, noProxy} required by global-agent.
 * none / missing / custom without URL -> all empty (equivalent to disabling the proxy).
 */
export function resolveProxyEnv(settings: ProxySettings): ProxyEnv {
  const url = (settings?.proxyUrl || '').trim();
  if (settings?.proxyMode === 'custom' && url) {
    const noProxy = (settings.proxyNoProxy || DEFAULT_NO_PROXY).trim();
    return { httpProxy: url, noProxy };
  }
  return { httpProxy: '', noProxy: '' };
}
