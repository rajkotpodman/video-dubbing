import type {
  BrowserWindow,
  MessageBoxOptions,
  RenderProcessGoneDetails,
} from 'electron';

/** A native dialog remains usable after the renderer (including React) dies. */
export function setupRendererRecovery(
  window: BrowserWindow,
  options: {
    isQuitting: () => boolean;
    showMessageBox: (
      parent: BrowserWindow,
      options: MessageBoxOptions,
    ) => Promise<{ response: number }>;
  },
) {
  let prompting = false;
  const available = () =>
    !options.isQuitting() &&
    !window.isDestroyed() &&
    !window.webContents.isDestroyed();
  const recover = async (details: RenderProcessGoneDetails) => {
    // `killed` can also leave a live window blank (including external kills).
    // The window/quit guards distinguish those from an intentional app exit.
    if (prompting || !available() || details.reason === 'clean-exit') return;
    prompting = true;
    try {
      const { response } = await options.showMessageBox(window, {
        type: 'warning',
        title: 'The app window needs to recover',
        message: 'The app window stopped unexpectedly. You can reload it.',
        detail:
          'Reloading the window does not cancel background tasks. Unsaved edits may need to be restored from a recovery draft.',
        buttons: ['Reload window', 'Later'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      // Keep the existing route/project and let the page hydrate authoritative
      // main-process state. Never automatically restart tasks or reload in a loop.
      if (response === 0 && available()) window.webContents.reload();
    } catch (error) {
      console.error('Renderer recovery failed', error);
    } finally {
      prompting = false;
    }
  };
  window.webContents.on('render-process-gone', (_event, details) => {
    void recover(details);
  });
}
