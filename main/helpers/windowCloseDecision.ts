/**
 * Window close intent decision (pure function with no Electron dependency for easy test:engines coverage).
 * See behavior matrix in docs/superpowers/specs/2026-06-15-macos-close-behavior-design.md §2.
 */
export type CloseAction = 'smart' | 'background' | 'quit';

/**
 * - 'quit': quit directly (caller runs app.quit -> before-quit graceful shutdown)
 * - 'confirm-quit': tasks are running; ask for confirmation before quitting
 * - 'background': move to background (hide window; first-time notice handled by UI layer)
 */
export type CloseIntent = 'quit' | 'confirm-quit' | 'background';

export function decideCloseIntent(input: {
  platform: NodeJS.Platform;
  closeAction: CloseAction;
  busy: boolean;
}): CloseIntent {
  const { platform, closeAction, busy } = input;

  // Non-macOS: do not hide to background (no tray icon to reopen the window). Confirm when busy; quit directly when idle.
  if (platform !== 'darwin') {
    return busy ? 'confirm-quit' : 'quit';
  }

  // macOS: follow the configured close action.
  if (closeAction === 'background') return 'background';
  if (closeAction === 'quit') return busy ? 'confirm-quit' : 'quit';
  // 'smart' (default/fallback): move to background when busy, quit directly when idle.
  return busy ? 'background' : 'quit';
}
