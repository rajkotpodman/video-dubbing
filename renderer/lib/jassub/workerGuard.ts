// Injected before JASSUB's Worker entry by renderer/lib/jassub-worker-guard-loader.js
// to install the guard as soon as the Worker is imported (see ./syncCanvasGuard.ts for details).
import { installSyncCanvasGuard } from './syncCanvasGuard';

installSyncCanvasGuard();
