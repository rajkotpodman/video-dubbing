import { useEffect, useState } from 'react';
import { ISystemInfo } from '../../types/types';

export default function useSystemInfo() {
  const [systemInfo, setSystemInfo] = useState<ISystemInfo>({
    modelsInstalled: [],
    modelsPath: '',
    downloadingModels: [],
  });
  /** Whether the initial getSystemInfo call has returned: consumers use this to distinguish "not loaded yet" from "no models installed" */
  const [loaded, setLoaded] = useState(false);

  const updateSystemInfo = async () => {
    const systemInfoRes = await window?.ipc?.invoke('getSystemInfo', null);
    setSystemInfo(systemInfoRes);
  };

  useEffect(() => {
    updateSystemInfo()
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  return { systemInfo, updateSystemInfo, loaded };
}
