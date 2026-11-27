/**
 * Test-specific global declaration (compiled and used only by tsc for scripts/test-engine-units.ts).
 *
 * Pure logic tests now indirectly import `window.ipc` via renderer/lib/engineModels -> renderer/lib/utils,
 * and the global type is declared by renderer/preload.d.ts (which imports main/preload and pulls in electron).
 * To keep the tests free of electron dependencies, this provides a minimal structural stub declaration,
 * avoiding dragging preload.d.ts/electron into test compilation.
 */
interface Window {
  // Shape aligned with IpcHandler in main/preload.ts (invoke returns Promise<any>),
  // preventing the stub declaration from misclassifying renderer window.ipc calls as unknown when scanned by tsconfig.
  ipc: {
    send: (channel: string, value?: unknown) => void;
    invoke: (channel: string, ...args: unknown[]) => Promise<any>;
    getPathForFile: (file: File) => string;
    on: (
      channel: string,
      callback: (...args: any[]) => void,
    ) => (() => void) | undefined;
    platform: string;
  };
}
