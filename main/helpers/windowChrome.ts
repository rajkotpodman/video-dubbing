import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
} from 'electron';
import {
  MAC_TRAFFIC_LIGHT_POSITION,
  TITLE_BAR_OVERLAY_HEIGHT,
  WIN_CAPTION_BUTTONS_WIDTH,
} from '../../types/windowChrome';

export {
  TITLE_BAR_OVERLAY_HEIGHT,
  WIN_CAPTION_BUTTONS_WIDTH,
} from '../../types/windowChrome';

/** Light chrome surface: hsl(216 17% 94%) */
const CHROME_LIGHT = '#e8eaed';
/** Dark chrome surface: hsl(220 12% 10%) */
const CHROME_DARK = '#181a1e';

function usesTitleBarOverlay(): boolean {
  return process.platform === 'win32' || process.platform === 'linux';
}

/**
 * Hide the native OS title bar so content extends to the top edge of the window (immersive shell).
 * - macOS: hiddenInset, keeps traffic-light buttons overlaid in the sidebar top area
 * - Windows / Linux: titleBarStyle hidden + titleBarOverlay, system buttons overlaid on the right of the top bar
 */
export function getHiddenNativeTitleBarOptions(): BrowserWindowConstructorOptions {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
    };
  }

  if (usesTitleBarOverlay()) {
    return {
      // Windows: hidden + overlay is required to remove the native title bar; Linux uses the same overlay path
      titleBarStyle: 'hidden',
      // Windows: hide menu bar row to prevent a system menu row from appearing below the top bar
      ...(process.platform === 'win32' ? { autoHideMenuBar: true } : {}),
      titleBarOverlay: getTitleBarOverlayForTheme('dark'),
    };
  }

  return {};
}

/** Sync Windows/Linux title bar overlay colors on theme change */
export function getTitleBarOverlayForTheme(theme: 'light' | 'dark') {
  return {
    color: theme === 'light' ? CHROME_LIGHT : CHROME_DARK,
    symbolColor: theme === 'light' ? '#1a2332' : '#e8ecf0',
    height: TITLE_BAR_OVERLAY_HEIGHT,
  };
}

/** Sync title bar overlay when renderer theme changes (Windows/Linux only) */
export function setupWindowChromeHandlers(mainWindow: BrowserWindow): void {
  if (!usesTitleBarOverlay()) return;

  ipcMain.removeHandler('sync-title-bar-overlay');

  ipcMain.handle(
    'sync-title-bar-overlay',
    (event, theme: 'light' | 'dark' | undefined) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
      if (!win || win.isDestroyed()) return;
      const overlayTheme = theme === 'light' ? 'light' : 'dark';
      win.setTitleBarOverlay(getTitleBarOverlayForTheme(overlayTheme));
    },
  );
}
