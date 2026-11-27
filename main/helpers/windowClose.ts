import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { store } from './store';
import { getTranscriptionBusyCount } from './taskProcessor';
import { decideCloseIntent, type CloseAction } from './windowCloseDecision';

type DialogLanguage = 'zh' | 'en';

/** Set on Cmd+Q / menu quit / programmatic quit to distinguish window close from true app quit. */
let isQuitting = false;
/** Prevent stacking multiple dialogs when clicking the close button repeatedly. */
let closePromptOpen = false;
const dirtyWindows = new Set<number>();

export function confirmUnsavedWindows(): boolean {
  return BrowserWindow.getAllWindows().every(
    (win) => !dirtyWindows.has(win.webContents.id) || confirmUnsaved(win),
  );
}

function confirmUnsaved(win: BrowserWindow): boolean {
  return (
    dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: 'Unsaved changes',
      message: 'Your work has unsaved changes. Leave anyway?',
      detail:
        'Unsaved work is retained as a recovery draft when storage is available.',
      buttons: ['Leave', 'Keep editing'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }) === 0
  );
}

export function getIsQuitting(): boolean {
  return isQuitting;
}

export function markQuitting(): void {
  isQuitting = true;
}

const LABELS: Record<DialogLanguage, Record<string, string>> = {
  zh: {
    bgTitle: 'App keeps running in the background',
    bgDetailBusy:
      'Still processing %d task(s) in the background. To quit completely, use Cmd+Q or right-click the Dock icon → Quit.',
    bgDetailIdle:
      'The app will keep running in the background. To quit completely, use Cmd+Q or right-click the Dock icon → Quit.',
    bgBackground: 'Keep in Background',
    bgQuitNow: 'Quit Now',
    dontShowAgain: "Don't show again",
    quitTitle: 'Tasks still running',
    quitDetailBusy:
      '%d task(s) are still processing. Quitting will interrupt them. Quit anyway?',
    quitConfirm: 'Quit',
    cancel: 'Cancel',
  },
  en: {
    bgTitle: 'App keeps running in the background',
    bgDetailBusy:
      'Still processing %d task(s) in the background. To quit completely, use Cmd+Q or right-click the Dock icon → Quit.',
    bgDetailIdle:
      'The app will keep running in the background. To quit completely, use Cmd+Q or right-click the Dock icon → Quit.',
    bgBackground: 'Keep in Background',
    bgQuitNow: 'Quit Now',
    dontShowAgain: "Don't show again",
    quitTitle: 'Tasks still running',
    quitDetailBusy:
      '%d task(s) are still processing. Quitting will interrupt them. Quit anyway?',
    quitConfirm: 'Quit',
    cancel: 'Cancel',
  },
};

function resolveLanguage(): DialogLanguage {
  const settings = store.get('settings') as { language?: string } | undefined;
  if (settings?.language === 'zh' || settings?.language === 'en') {
    return settings.language;
  }
  return app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function resolveCloseAction(): CloseAction {
  const a = (store.get('settings') as { closeAction?: CloseAction } | undefined)
    ?.closeAction;
  return a === 'background' || a === 'quit' ? a : 'smart';
}

/** Confirm quit with a dialog; returns true if the user confirms quitting. */
function confirmQuit(win: BrowserWindow, count: number): boolean {
  const l = LABELS[resolveLanguage()];
  const choice = dialog.showMessageBoxSync(win, {
    type: 'warning',
    buttons: [l.quitConfirm, l.cancel],
    defaultId: 1,
    cancelId: 1,
    title: l.quitTitle,
    message: l.quitTitle,
    detail: l.quitDetailBusy.replace('%d', String(count)),
    noLink: true,
  });
  return choice === 0;
}

/**
 * Move to background: show a one-time notice on first close (with "Don't show again" + "Quit Now"),
 * then hide silently afterward. Executes hide() or app.quit() before returning.
 */
async function goBackground(win: BrowserWindow, count: number): Promise<void> {
  const settings = store.get('settings');
  if (settings?.closeHintShown) {
    win.hide();
    return;
  }
  const l = LABELS[resolveLanguage()];
  const { response, checkboxChecked } = await dialog.showMessageBox(win, {
    type: 'info',
    buttons: [l.bgBackground, l.bgQuitNow],
    defaultId: 0,
    cancelId: 0,
    title: l.bgTitle,
    message: l.bgTitle,
    detail:
      count > 0 ? l.bgDetailBusy.replace('%d', String(count)) : l.bgDetailIdle,
    checkboxLabel: l.dontShowAgain,
    checkboxChecked: false,
    noLink: true,
  });
  if (checkboxChecked) {
    store.set('settings', { ...settings, closeHintShown: true });
  }
  if (response === 1) {
    app.quit();
    return;
  }
  win.hide();
}

async function handleWindowClose(win: BrowserWindow): Promise<void> {
  if (closePromptOpen) return;
  closePromptOpen = true;
  try {
    const count = getTranscriptionBusyCount();
    const intent = decideCloseIntent({
      platform: process.platform,
      closeAction: resolveCloseAction(),
      busy: count > 0,
    });
    if (intent === 'quit') {
      app.quit();
    } else if (intent === 'confirm-quit') {
      if (confirmQuit(win, count)) app.quit();
    } else {
      await goBackground(win, count);
    }
  } finally {
    closePromptOpen = false;
  }
}

/** Wire up window close behavior and Dock activation restore (replaces inline logic in background.ts). */
export function setupWindowCloseBehavior(mainWindow: BrowserWindow): void {
  const recordDirty = (event: Electron.IpcMainEvent, dirty: boolean) => {
    if (event.sender !== mainWindow.webContents) return;
    if (dirty === true) dirtyWindows.add(event.sender.id);
    else dirtyWindows.delete(event.sender.id);
  };
  ipcMain.on('setUnsavedChanges', recordDirty);
  const contentsId = mainWindow.webContents.id;
  mainWindow.on('closed', () => {
    dirtyWindows.delete(contentsId);
    ipcMain.removeListener('setUnsavedChanges', recordDirty);
  });
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (confirmUnsaved(mainWindow)) event.preventDefault();
  });
  mainWindow.on('close', (e) => {
    if (isQuitting) return; // True quit in progress: allow close
    e.preventDefault();
    void handleWindowClose(mainWindow);
  });

  // macOS: restore window when clicking the Dock icon
  app.on('activate', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
}
