import type { BinaryDownloadSource } from '../downloadSourceOrder';
import {
  getGithubBase,
  getGitcodeBase,
  getGithubProxyPrefix,
} from '../config/downloadConfig';

/** The same release often has different repository slugs on GitHub vs. GitCode, so they must be declared separately. */
export interface ReleaseRepoSlugs {
  github: string;
  gitcode: string;
}

/**
 * Resolves the release base URL (without trailing slash) for a given download source.
 * All source bases / proxy prefixes come from configurable download endpoints (overridable by the user in settings).
 * - github:  {githubBase}/{slugs.github}/releases/download/{tag}
 * - ghproxy: {githubProxyPrefix}/{github url}
 * - gitcode: {gitcodeBase}/{slugs.gitcode}/releases/download/{tag}
 */
export function resolveReleaseBaseUrl(
  source: BinaryDownloadSource,
  slugs: ReleaseRepoSlugs,
  tag: string,
): string {
  if (source === 'gitcode') {
    return `${getGitcodeBase()}/${slugs.gitcode}/releases/download/${tag}`;
  }
  const github = `${getGithubBase()}/${slugs.github}/releases/download/${tag}`;
  return source === 'ghproxy' ? `${getGithubProxyPrefix()}/${github}` : github;
}
