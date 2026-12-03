// Browser shim for window.ipc when running in standalone browser mode (e.g. http://localhost:8888)
// Electron exposes window.ipc via preload.ts, but in standard browser tabs window.ipc is undefined.
if (typeof window !== 'undefined' && !(window as any).ipc) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  (window as any).ipc = {
    invoke: async (channel: string, ..._args: unknown[]) => {
      if (channel === 'getUserConfig') return {};
      if (channel === 'getSettings') return {};
      if (channel === 'getSystemInfo') {
        return {
          platform: 'win32',
          arch: 'x64',
          cpuModel: 'Browser Host',
          totalMemory: 16 * 1024 * 1024 * 1024,
          freeMemory: 8 * 1024 * 1024 * 1024,
        };
      }
      if (
        channel === 'getTranslationProviders' ||
        channel === 'getAiTranslationProviders' ||
        channel === 'getAsrProviders' ||
        channel === 'getTtsProviders' ||
        channel === 'getLogDates' ||
        channel === 'glossaries:list' ||
        channel === 'getProofreadTasks' ||
        channel === 'taskRuns:get'
      ) {
        return [];
      }
      if (channel === 'mcp:get-config') return { servers: [] };
      if (channel === 'getTaskStatus') return null;
      if (channel === 'taskStorage:status') return { ready: true };
      return null;
    },
    send: (_channel: string, ..._args: unknown[]) => {
      // noop in browser mode
    },
    on: (channel: string, callback: (...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(callback);
      return () => {
        listeners.get(channel)?.delete(callback);
      };
    },
    platform: 'win32',
    getPathForFile: (file: File) => (file as any).path || file.name || '',
    proofreadDraft: {
      read: () => ({ success: true, data: null }),
      write: () => ({ success: true }),
    },
  };
}

export {};
