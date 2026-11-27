import { app, BrowserWindow, Menu, shell } from 'electron';
import { store } from './store';
import { APP_DISPLAY_NAME } from './appBranding';

type MenuLanguage = 'zh' | 'en';

/**
 * Application menu localization dictionary.
 * The main process does not import the i18n runtime; menu entries are limited, so a bilingual dictionary is maintained directly.
 */
const LABELS: Record<MenuLanguage, Record<string, string>> = {
  zh: {
    about: 'About %s',
    hide: 'Hide %s',
    hideOthers: 'Hide Others',
    unhide: 'Show All',
    quit: 'Quit %s',
    file: 'File',
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    view: 'View',
    reload: 'Reload',
    toggleDevTools: 'Developer Tools',
    resetZoom: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    togglefullscreen: 'Toggle Full Screen',
    window: 'Window',
    minimize: 'Minimize',
    close: 'Close Window',
    help: 'Help',
    checkUpdates: 'Check for Updates…',
    openLogs: 'View Logs',
    github: 'GitHub Repository',
    reportIssue: 'Report an Issue',
  },
  en: {
    about: 'About %s',
    hide: 'Hide %s',
    hideOthers: 'Hide Others',
    unhide: 'Show All',
    quit: 'Quit %s',
    file: 'File',
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    view: 'View',
    reload: 'Reload',
    toggleDevTools: 'Developer Tools',
    resetZoom: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    togglefullscreen: 'Toggle Full Screen',
    window: 'Window',
    minimize: 'Minimize',
    close: 'Close Window',
    help: 'Help',
    checkUpdates: 'Check for Updates…',
    openLogs: 'View Logs',
    github: 'GitHub Repository',
    reportIssue: 'Report an Issue',
  },
};

const REPO_URL = 'https://github.com/rajkotpodman/video-dubbing';

let mainWindowRef: BrowserWindow | null = null;

function resolveLanguage(): MenuLanguage {
  const settings = store.get('settings') as { language?: string } | undefined;
  if (settings?.language === 'zh' || settings?.language === 'en') {
    return settings.language;
  }
  return app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** Ensure the window is visible before sending events to the renderer (the menu may be triggered while the window is hidden) */
function sendToRenderer(channel: string) {
  const win = mainWindowRef;
  if (!win || win.isDestroyed()) return;
  win.show();
  win.webContents.send(channel);
}

export function buildAppMenu(language: MenuLanguage = resolveLanguage()) {
  const l = LABELS[language];
  const appName = APP_DISPLAY_NAME;
  const fmt = (s: string) => s.replace('%s', appName);
  const isMac = process.platform === 'darwin';

  const template: Electron.MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: appName,
      submenu: [
        { role: 'about', label: fmt(l.about) },
        { type: 'separator' },
        { role: 'hide', label: fmt(l.hide) },
        { role: 'hideOthers', label: l.hideOthers },
        { role: 'unhide', label: l.unhide },
        { type: 'separator' },
        { role: 'quit', label: fmt(l.quit) },
      ],
    });
  } else {
    template.push({
      label: l.file,
      submenu: [{ role: 'quit', label: fmt(l.quit) }],
    });
  }

  template.push({
    label: l.edit,
    submenu: [
      { role: 'undo', label: l.undo },
      { role: 'redo', label: l.redo },
      { type: 'separator' },
      { role: 'cut', label: l.cut },
      { role: 'copy', label: l.copy },
      { role: 'paste', label: l.paste },
      { role: 'selectAll', label: l.selectAll },
    ],
  });

  template.push({
    label: l.view,
    submenu: [
      { role: 'reload', label: l.reload },
      { role: 'toggleDevTools', label: l.toggleDevTools },
      { type: 'separator' },
      { role: 'resetZoom', label: l.resetZoom },
      { role: 'zoomIn', label: l.zoomIn },
      { role: 'zoomOut', label: l.zoomOut },
      { type: 'separator' },
      { role: 'togglefullscreen', label: l.togglefullscreen },
    ],
  });

  if (isMac) {
    template.push({
      label: l.window,
      submenu: [
        { role: 'minimize', label: l.minimize },
        { role: 'close', label: l.close },
      ],
    });
  }

  template.push({
    label: l.help,
    submenu: [
      {
        label: l.checkUpdates,
        click: () => sendToRenderer('menu-check-updates'),
      },
      {
        label: l.openLogs,
        click: () => sendToRenderer('menu-open-logs'),
      },
      { type: 'separator' },
      {
        label: l.github,
        click: () => shell.openExternal(REPO_URL),
      },
      {
        label: l.reportIssue,
        click: () => shell.openExternal(`${REPO_URL}/issues`),
      },
    ],
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function setupAppMenu(mainWindow: BrowserWindow) {
  mainWindowRef = mainWindow;
  buildAppMenu();
}

/** Rebuild the menu after switching languages (intercepted and called by setSettings) */
export function rebuildAppMenu(language?: string) {
  buildAppMenu(
    language === 'zh' || language === 'en' ? language : resolveLanguage(),
  );
}
