import type { RemoteEngineManifest } from '../../../types/engine';

/**
 * Supported sidecar protocol major version range (inclusive).
 * After decoupling engine releases, this determines compatibility between an older app and a newer engine;
 * protocol changes must bump upstream PROTOCOL_VERSION and update MAX here accordingly.
 */
export const SUPPORTED_PROTOCOL_MIN = 1;
export const SUPPORTED_PROTOCOL_MAX = 1;

export function isProtocolSupported(
  version: number | undefined | null,
): boolean {
  return (
    typeof version === 'number' &&
    version >= SUPPORTED_PROTOCOL_MIN &&
    version <= SUPPORTED_PROTOCOL_MAX
  );
}

/**
 * Whether the remote manifest is installable.
 * Older releases without a manifest or protocolVersion are allowed (backward compatible);
 * otherwise, check against the supported version range.
 */
export function isRemoteProtocolInstallable(
  remote: RemoteEngineManifest | null,
): boolean {
  if (!remote || typeof remote.protocolVersion !== 'number') return true;
  return isProtocolSupported(remote.protocolVersion);
}
