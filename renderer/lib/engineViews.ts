import { CLOUD_VIEW_PREFIX } from '../../types/asrProvider';

/**
 * Left-sidebar view ID system for "Engines & Models".
 *
 * The four local views are a fixed enum ('sherpa' is a UI group combining the local
 * sherpa ASR model families); cloud transcription uses flat per-item entries with
 * view IDs of the form `cloud:<typeId>` (brand/orphan),
 * `cloud:<typeId>:<presetId>` (preset slot), or `cloud:<typeId>:i:<instanceId>`
 * (custom instance) — see the cloudViewId family / buildCloudViews in types/asrProvider.
 * Pure module (no React / Electron), shared between EngineModelTab and test:engines.
 */
export const LOCAL_ENGINE_VIEWS = [
  'builtin',
  'fasterWhisper',
  'sherpa',
  'localCli',
] as const;

export type LocalEngineView = (typeof LOCAL_ENGINE_VIEWS)[number];

/** Left-sidebar view ID: overview + four local views + cloud provider views (cloud:<typeId>). */
export type EngineView = 'overview' | LocalEngineView | `cloud:${string}`;

/**
 * localStorage selection validation (lenient on read, strict on resolve): accepts
 * overview, the four local views, any `cloud:*` (orphan types can only be identified
 * after instances load, so accept them first and let the caller fall back after loading),
 * as well as legacy `'cloud'` (the old single cloud entry, migrated via resolveLegacyCloudView after loading).
 */
export function isEngineViewId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value === 'overview') return true;
  if ((LOCAL_ENGINE_VIEWS as readonly string[]).includes(value)) return true;
  if (value === 'cloud') return true;
  return (
    value.startsWith(CLOUD_VIEW_PREFIX) &&
    value.length > CLOUD_VIEW_PREFIX.length
  );
}
