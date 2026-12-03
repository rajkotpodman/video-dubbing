import { useCallback, useEffect, useState } from 'react';
import type { SherpaLibStatus } from '../../../../types/sherpa';

export interface SherpaRuntime {
  libStatus: SherpaLibStatus | null;
  installed: boolean;
  reload: () => Promise<void>;
}

/**
 * local sherpa ASR The native runtime library shared by the engine has been built into the installation package. (No longer download while running).
 * this hook Only query built-in status (installed + Built-in version), For display on each engine panel "Already built into the app".
 * The status mentions the resident mounted parent component (EngineModelTab) unified holding, Avoid duplicate queries on each panel.
 */
export function useSherpaRuntime(): SherpaRuntime {
  const [libStatus, setLibStatus] = useState<SherpaLibStatus | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await window?.ipc?.invoke('sherpa-lib-status');
      if (r) setLibStatus(r as SherpaLibStatus);
    } catch {
      // ignore: keep last state
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return {
    libStatus,
    installed: libStatus?.installed === true,
    reload,
  };
}
