import fs from 'node:fs';
import path from 'node:path';

export interface ExternalRepoPaths {
  reposRoot: string;
  kokoroFastApi: string | null;
  editly: string | null;
  f5Tts: string | null;
}

/**
 * Resolve cloned external repository directories from env overrides or sibling `../repos`
 * (keeping external weights and third-party git trees outside `video-dubbing` and ignored by Git).
 */
export function resolveExternalRepos(appRoot = process.cwd()): ExternalRepoPaths {
  const reposRoot =
    process.env.VIDEO_DUBBING_REPOS_DIR ||
    path.resolve(appRoot, '..', 'repos');

  const pick = (envKey: string, dirName: string): string | null => {
    const candidate = process.env[envKey] || path.join(reposRoot, dirName);
    return fs.existsSync(candidate) ? candidate : null;
  };

  return {
    reposRoot,
    kokoroFastApi: pick('KOKORO_REPO_PATH', 'Kokoro-FastAPI'),
    editly: pick('EDITLY_REPO_PATH', 'editly'),
    f5Tts: pick('F5_TTS_REPO_PATH', 'F5-TTS'),
  };
}
