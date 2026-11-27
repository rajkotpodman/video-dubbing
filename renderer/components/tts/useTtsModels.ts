import { useCallback, useEffect, useState } from 'react';

/** Single model entry returned by getTtsModelStatus (shared shape in renderer layer). */
export interface TtsModelItem {
  id: string;
  installed: boolean;
  displayName: string;
  languages: string[];
  approxInstallBytes: number;
  sampleRate: number;
  defaultVoiceId: string;
  voices: Array<{ id: string; label: string }>;
  /** Zero-shot clone model: no built-in voices; voice pool = My Voices. */
  cloneOnly?: boolean;
}

/** Single owner of the local TTS model list (shared between left-pane status dots and right-pane panel). */
export default function useTtsModels() {
  const [models, setModels] = useState<TtsModelItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await window?.ipc?.invoke('getTtsModelStatus');
      if (res?.success) setModels(res.models ?? []);
    } catch (e) {
      console.error('load tts model status failed:', e);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { models, loaded, refresh };
}
