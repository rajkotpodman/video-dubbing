import { useEffect, useState } from 'react';
import {
  DEFAULT_DOWNLOAD_ENDPOINTS,
  normalizeDownloadEndpoints,
  type DownloadEndpointConfig,
} from '../../types/downloadConfig';

/**
 * Read the currently effective download endpoint configuration (user overrides on the settings page + normalized defaults).
 *
 * Used only on the renderer side for display purposes (such as "Copy download link"), so copied mirror URLs match user settings.
 * Module-level caching ensures getSettings IPC is sent only once per session regardless of how many rows are mounted.
 */
let cache: DownloadEndpointConfig | null = null;
let inflight: Promise<DownloadEndpointConfig> | null = null;

/** Call after saving or resetting download endpoints on the settings page to invalidate the cache so the next mount reads the latest config. */
export function invalidateDownloadEndpointsCache(): void {
  cache = null;
  inflight = null;
}

async function loadEndpoints(): Promise<DownloadEndpointConfig> {
  if (cache) return cache;
  if (!inflight) {
    inflight = (async () => {
      try {
        const settings = await window?.ipc?.invoke('getSettings');
        cache = normalizeDownloadEndpoints(settings?.downloadEndpoints);
      } catch {
        cache = { ...DEFAULT_DOWNLOAD_ENDPOINTS };
      }
      return cache;
    })();
  }
  return inflight;
}

export default function useDownloadEndpoints(): DownloadEndpointConfig {
  const [endpoints, setEndpoints] = useState<DownloadEndpointConfig>(
    cache ?? DEFAULT_DOWNLOAD_ENDPOINTS,
  );

  useEffect(() => {
    let mounted = true;
    if (cache) {
      setEndpoints(cache);
      return;
    }
    void loadEndpoints().then((ep) => {
      if (mounted) setEndpoints(ep);
    });
    return () => {
      mounted = false;
    };
  }, []);

  return endpoints;
}
