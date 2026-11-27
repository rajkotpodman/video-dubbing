import path from 'path';
import fs from 'fs';
import { app, nativeImage } from 'electron';

/** Matches electron-builder.yml productName */
export const APP_DISPLAY_NAME = 'Video Dubbing';

const APP_VERSION = process.env.npm_package_version ?? '2.17.0-beta.1';
const APP_COPYRIGHT = 'Copyright © 2026 Video Dubbing';

export function resolveAppIcon(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, 'icon.png'),
    path.join(app.getAppPath(), 'resources', 'icon.png'),
    path.join(__dirname, '../../resources/icon.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Call early: macOS menu bar app name (defaults to Electron in dev mode) */
export function setAppDisplayNameEarly(): void {
  if (process.platform === 'darwin') {
    app.setName(APP_DISPLAY_NAME);
  }
}

/** After app is ready: About panel + Dock icon (dev mode) */
export function applyMacAppBranding(): void {
  if (process.platform !== 'darwin') return;

  app.setName(APP_DISPLAY_NAME);

  const iconPath = resolveAppIcon();
  app.setAboutPanelOptions({
    applicationName: APP_DISPLAY_NAME,
    applicationVersion: APP_VERSION,
    version: APP_VERSION,
    copyright: APP_COPYRIGHT,
    ...(iconPath ? { iconPath } : {}),
  });

  if (iconPath && app.dock) {
    const icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) {
      app.dock.setIcon(icon);
    }
  }
}
