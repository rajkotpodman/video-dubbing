/**
 * Cloned voices (My Voices) list hook: wraps voiceClone: IPC CRUD operations.
 * Shaped like useTtsProviders (loaded flag + refresh), but the data source is on the main process side
 * (store + file directory), so the renderer does not debounce writebacks -- every action takes effect immediately.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ClonedVoiceView } from '../../types/voiceClone';

export default function useClonedVoices() {
  const [voices, setVoices] = useState<ClonedVoiceView[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const r = await window.ipc.invoke('voiceClone:list');
      setVoices(r?.success ? ((r.data as ClonedVoiceView[]) ?? []) : []);
    } catch {
      setVoices([]);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const rename = useCallback(
    async (id: string, name: string) => {
      const r = await window.ipc.invoke('voiceClone:rename', { id, name });
      await refresh();
      return r;
    },
    [refresh],
  );

  const remove = useCallback(
    async (id: string, removeCloud?: boolean) => {
      const r = await window.ipc.invoke('voiceClone:remove', {
        id,
        removeCloud,
      });
      await refresh();
      return r;
    },
    [refresh],
  );

  const regenerateSample = useCallback(
    async (id: string) => {
      const r = await window.ipc.invoke('voiceClone:regenerateSample', { id });
      await refresh();
      return r;
    },
    [refresh],
  );

  const volcRefreshStatus = useCallback(
    async (id: string) => {
      const r = await window.ipc.invoke('voiceClone:volcRefreshStatus', {
        id,
      });
      await refresh();
      return r;
    },
    [refresh],
  );

  const volcRetrain = useCallback(
    async (id: string, opts?: { denoise?: boolean; mss?: boolean }) => {
      const r = await window.ipc.invoke('voiceClone:volcRetrain', {
        id,
        ...opts,
      });
      await refresh();
      return r;
    },
    [refresh],
  );

  const exportVoice = useCallback(async (id: string) => {
    return window.ipc.invoke('voiceClone:export', { id });
  }, []);

  const importVoice = useCallback(async () => {
    const r = await window.ipc.invoke('voiceClone:import');
    await refresh();
    return r;
  }, [refresh]);

  const listCloudVoices = useCallback(async (providerId: string) => {
    return window.ipc.invoke('voiceClone:listCloudVoices', { providerId });
  }, []);

  const linkCloudVoice = useCallback(
    async (args: {
      engine: 'volcengine' | 'elevenlabs';
      providerId: string;
      speakerId: string;
      name?: string;
      language: 'zh' | 'en';
    }) => {
      const r = await window.ipc.invoke('voiceClone:linkCloudVoice', args);
      await refresh();
      return r;
    },
    [refresh],
  );

  return {
    voices,
    loaded,
    refresh,
    rename,
    remove,
    regenerateSample,
    volcRefreshStatus,
    volcRetrain,
    exportVoice,
    importVoice,
    listCloudVoices,
    linkCloudVoice,
  };
}
