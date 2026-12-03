#!/usr/bin/env node
/**
 * Helper to check or start the cloned `remsky/Kokoro-FastAPI` TTS server
 * on http://localhost:8880/v1 for OpenAI-compatible `/v1/audio/speech` synthesis.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = new Set(process.argv.slice(2));
const reposRoot =
  process.env.VIDEO_DUBBING_REPOS_DIR ||
  path.resolve(process.cwd(), '..', 'repos');
const kokoroDir =
  process.env.KOKORO_REPO_PATH || path.join(reposRoot, 'Kokoro-FastAPI');
const endpoint = process.env.KOKORO_BASE_URL || 'http://localhost:8880/v1';

if (args.has('--help')) {
  console.log(`Kokoro-FastAPI Local TTS Helper

Usage:
  node scripts/start-kokoro-tts.mjs --check   Check if Kokoro-FastAPI is reachable at ${endpoint}
  node scripts/start-kokoro-tts.mjs --start   Start Kokoro-FastAPI from ${kokoroDir}

Environment overrides:
  KOKORO_REPO_PATH   Path to cloned remsky/Kokoro-FastAPI (default: ../repos/Kokoro-FastAPI)
  KOKORO_BASE_URL    OpenAI-compatible TTS base URL (default: http://localhost:8880/v1)
`);
  process.exit(0);
}

async function checkServer() {
  try {
    const res = await fetch(`${endpoint}/models`, {
      signal: AbortSignal.timeout(4000),
    });
    console.log(`Kokoro-FastAPI at ${endpoint} -> HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    console.log(
      `Kokoro-FastAPI not reachable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function main() {
  if (args.has('--check') || !args.has('--start')) {
    const ok = await checkServer();
    process.exit(ok ? 0 : 1);
  }
  if (!fs.existsSync(kokoroDir)) {
    console.error(`Kokoro-FastAPI directory not found: ${kokoroDir}`);
    process.exit(1);
  }
  const venvUvicorn =
    process.platform === 'win32'
      ? path.join(kokoroDir, '.venv', 'Scripts', 'uvicorn.exe')
      : path.join(kokoroDir, '.venv', 'bin', 'uvicorn');
  if (fs.existsSync(venvUvicorn)) {
    const child = spawn(
      venvUvicorn,
      ['api.src.main:app', '--host', '127.0.0.1', '--port', '8880'],
      {
        cwd: kokoroDir,
        stdio: 'inherit',
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PROJECT_ROOT: kokoroDir,
          USE_GPU: 'false',
          PYTHONPATH: `${kokoroDir}${path.delimiter}${path.join(kokoroDir, 'api')}`,
          MODEL_DIR: 'src/models',
          VOICES_DIR: 'src/voices/v1_0',
          WEB_PLAYER_PATH: path.join(kokoroDir, 'web'),
        },
      },
    );
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }
  const winScript = path.join(kokoroDir, 'start-cpu.ps1');
  const shScript = path.join(kokoroDir, 'start-cpu.sh');
  if (process.platform === 'win32' && fs.existsSync(winScript)) {
    const child = spawn('pwsh', ['-File', winScript], {
      cwd: kokoroDir,
      stdio: 'inherit',
    });
    child.on('exit', (code) => process.exit(code ?? 0));
  } else if (fs.existsSync(shScript)) {
    const child = spawn('bash', [shScript], {
      cwd: kokoroDir,
      stdio: 'inherit',
    });
    child.on('exit', (code) => process.exit(code ?? 0));
  } else {
    console.error(
      `No start script found in ${kokoroDir}. See ${kokoroDir}/README.md to start the server on port 8880.`,
    );
    process.exit(1);
  }
}

main();
