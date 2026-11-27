import {
  contextBridge,
  ipcRenderer,
  webUtils,
  IpcRendererEvent,
} from 'electron';
import type { ProofreadDraftStorageResult } from '../types/proofreadDraftStorage';

const handler = {
  proofreadDraft: {
    read(key: string): ProofreadDraftStorageResult {
      return ipcRenderer.sendSync('proofread:draft-read', key);
    },
    write(key: string, raw: string | null): ProofreadDraftStorageResult {
      return ipcRenderer.sendSync('proofread:draft-write', key, raw);
    },
  },
  send(channel: string, value: unknown) {
    ipcRenderer.send(channel, value);
  },
  invoke(channel: string, ...args): Promise<any> {
    return ipcRenderer.invoke(channel, ...args);
  },
  // Electron 32+ removed File.path; consistently use webUtils to get disk paths of dropped files
  getPathForFile(file: File): string {
    return webUtils.getPathForFile(file);
  },
  on(channel: string, callback: (...args: unknown[]) => void) {
    const subscription = (_event: IpcRendererEvent, ...args: unknown[]) =>
      callback(...args);
    ipcRenderer.on(channel, subscription);

    return () => {
      ipcRenderer.removeListener(channel, subscription);
    };
  },
  /** Unified source for platform detection in the renderer (replaces userAgent sniffing) */
  platform: process.platform,
};

contextBridge.exposeInMainWorld('ipc', handler);

export type IpcHandler = typeof handler;
