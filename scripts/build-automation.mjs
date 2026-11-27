import { build } from 'esbuild';
import fs from 'node:fs';

await build({
  entryPoints: ['automation/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'app/automation/cli.cjs',
  sourcemap: true,
});
fs.mkdirSync('app/automation', { recursive: true });
fs.writeFileSync(
  'app/automation/video-dubbing',
  `#!/bin/sh
VIDEO_DUBBING_LAUNCH_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -n "$VIDEO_DUBBING_APP_PATH" ]; then
  VIDEO_DUBBING_BIN="$VIDEO_DUBBING_APP_PATH"
elif [ -x "$VIDEO_DUBBING_LAUNCH_DIR/../../MacOS/Video Dubbing" ]; then
  VIDEO_DUBBING_BIN="$VIDEO_DUBBING_LAUNCH_DIR/../../MacOS/Video Dubbing"
else
  VIDEO_DUBBING_BIN="$VIDEO_DUBBING_LAUNCH_DIR/../../video-dubbing"
fi
ELECTRON_RUN_AS_NODE=1 exec "$VIDEO_DUBBING_BIN" "$VIDEO_DUBBING_LAUNCH_DIR/cli.cjs" "$@"
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  'app/automation/video-dubbing.cmd',
  '@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\nif defined VIDEO_DUBBING_APP_PATH (\r\n  "%VIDEO_DUBBING_APP_PATH%" "%~dp0cli.cjs" %*\r\n) else (\r\n  "%~dp0..\\..\\Video Dubbing.exe" "%~dp0cli.cjs" %*\r\n)\r\n',
);
console.error('Built Video Dubbing CLI and MCP entrypoints.');
