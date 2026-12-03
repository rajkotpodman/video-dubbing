import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveExternalRepos } from '../externalRepos';

const execFileAsync = promisify(execFile);

export interface EditlyClipLayer {
  type: 'video' | 'image' | 'title' | 'subtitle' | 'fill-color';
  path?: string;
  text?: string;
  [key: string]: unknown;
}

export interface EditlyClip {
  duration?: number;
  transition?: { name?: string; duration?: number };
  layers: EditlyClipLayer[];
}

export interface EditlySpec {
  outPath: string;
  width?: number;
  height?: number;
  fps?: number;
  keepSourceAudio?: boolean;
  clips: EditlyClip[];
  [key: string]: unknown;
}

/** Locate the cloned `mifi/editly` CLI entrypoint, or throw an actionable error. */
export function resolveEditlyCli(appRoot = process.cwd()): string {
  const { editly } = resolveExternalRepos(appRoot);
  if (!editly) {
    throw new Error(
      'External editly repo not found. Clone mifi/editly into ../repos/editly or set EDITLY_REPO_PATH.',
    );
  }
  const candidates = [
    path.join(editly, 'cli.js'),
    path.join(editly, 'dist', 'cli.js'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `editly CLI entrypoint not found in ${editly} (run "npm install" inside ${editly} if needed).`,
    );
  }
  return found;
}

/**
 * Render a video composition with transitions/effects using the cloned `mifi/editly` repo.
 * Writes the spec to a temporary JSON file and invokes editly directly without reimplementing it.
 */
export async function runEditlySpec(
  spec: EditlySpec,
  opts?: { appRoot?: string; timeoutMs?: number },
): Promise<string> {
  const cliPath = resolveEditlyCli(opts?.appRoot);
  const specPath = path.join(
    os.tmpdir(),
    `video-dubbing-editly-${Date.now()}.json`,
  );
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
  try {
    await execFileAsync(process.execPath, [cliPath, specPath], {
      cwd: path.dirname(cliPath),
      timeout: opts?.timeoutMs ?? 600_000,
    });
    return spec.outPath;
  } finally {
    try {
      if (fs.existsSync(specPath)) fs.unlinkSync(specPath);
    } catch {
      /* ignore */
    }
  }
}
