// This must run before any module constructs electron-store.
import { app } from 'electron';
import path from 'path';
// Only depends on electron and pure-logic modules; does not trigger electron-store construction
import { startCrashReporting } from '../helpers/crash/crashReporting';

export const backgroundOnly = process.argv.includes('--automation-background');
const dataArg = process.argv.find((arg) =>
  arg.startsWith('--automation-data-dir='),
);
const explicitData = dataArg?.slice('--automation-data-dir='.length);
if (explicitData) app.setPath('userData', path.resolve(explicitData));
else if (process.env.NODE_ENV !== 'production')
  app.setPath('userData', `${app.getPath('userData')}-dev`);

// Crash diagnostics: must be started after userData is determined and before any child process (utilityProcess) is created,
// otherwise real exit codes and dumps cannot be captured when a child process crashes (see notes in crashReporting.ts).
startCrashReporting();

// A profile has one writer, whether started from the desktop, CLI or MCP.
if (!app.requestSingleInstanceLock({ backgroundOnly })) process.exit(0);
if (backgroundOnly && process.platform === 'darwin') app.dock?.hide();
