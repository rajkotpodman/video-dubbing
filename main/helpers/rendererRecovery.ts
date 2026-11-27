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
    language: () => string;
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
      const zh = options.language().toLowerCase().startsWith('zh');
      const { response } = await options.showMessageBox(window, {
        type: 'warning',
        title: zh ? '\u754c\u9762\u9700\u8981\u6062\u590d' : 'The app window needs to recover',
        message: zh
          ? '\u754c\u9762\u8fdb\u7a0b\u610f\u5916\u9000\u51fa\uff0c\u53ef\u4ee5\u91cd\u65b0\u52a0\u8f7d\u754c\u9762\u3002'
          : 'The app window stopped unexpectedly. You can reload it.',
        detail: zh
          ? '\u91cd\u65b0\u52a0\u8f7d\u754c\u9762\u4e0d\u4f1a\u53d6\u6d88\u540e\u53f0\u4efb\u52a1\u3002\u672a\u4fdd\u5b58\u7684\u7f16\u8f91\u53ef\u80fd\u9700\u8981\u4ece\u6062\u590d\u8349\u7a3f\u4e2d\u627e\u56de\u3002'
          : 'Reloading the window does not cancel background tasks. Unsaved edits may need to be restored from a recovery draft.',
        buttons: zh ? ['\u91cd\u65b0\u52a0\u8f7d\u754c\u9762', '\u7a0d\u540e\u5904\u7406'] : ['Reload window', 'Later'],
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
