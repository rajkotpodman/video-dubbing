import { useCallback, useEffect, useRef, useState } from 'react';
import { isSummaryPromptCustomized } from '../../types/summaryPrompt';

/**
 * Whether the summary prompt has been customized (read-only, for the "Customized" badge at the entry point).
 *
 * Does not subscribe to writes: callers invoke refresh() when opening the entry or closing the edit dialog.
 * Keeps the previous value on read failure, since the badge is only a hint and should not interrupt the user.
 */
export function useSummaryPromptCustomized(): {
  customized: boolean;
  refresh: () => Promise<void>;
} {
  const [customized, setCustomized] = useState(false);
  const alive = useRef(true);
  const epoch = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const token = ++epoch.current;
    try {
      const settings = await window?.ipc?.invoke('getSettings');
      if (!alive.current || token !== epoch.current) return;
      setCustomized(isSummaryPromptCustomized(settings?.summaryPrompt));
    } catch {
      // Keep the previous value
    }
  }, []);

  return { customized, refresh };
}
