import {
  isSherpaLibInstalled,
  getSherpaPlatformKey,
  SHERPA_VERSION,
} from './sherpaLibPaths';
import type { SherpaLibStatus } from '../../../types/sherpa';

/**
 * The sherpa native library is bundled with the installer; status is simply whether the bundled file exists
 * plus the bundled version constant. Runtime download (staging -> current atomic swap / rollback / remove)
 * has been retired, so promote/rollback/remove are no longer provided—the bundled library is replaced as a whole on app upgrade.
 */
export function getSherpaLibStatus(): SherpaLibStatus {
  const installed = isSherpaLibInstalled();
  return {
    installed,
    version: installed ? SHERPA_VERSION : undefined,
    platform: installed ? getSherpaPlatformKey() : undefined,
  };
}
