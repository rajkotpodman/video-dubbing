/**
 * In-app utilityProcess host: wires application logging and crash reporting onto the base host.
 * The base module (utilityHost.ts) does not import storeManager so it stays unit-testable; this module handles the wiring.
 */
import { logMessage } from '../storeManager';
import { expectUtilityKill, recordUtilityExit } from './crashReporting';
import {
  spawnUtilityHost,
  type SpawnHostOptions,
  type UtilityHost,
} from './utilityHost';

export function spawnAppUtilityHost(
  options: Pick<
    SpawnHostOptions,
    'workerFile' | 'serviceName' | 'logLabel' | 'env' | 'onStderrLine'
  >,
): UtilityHost {
  return spawnUtilityHost({
    ...options,
    log: logMessage,
    recordExit: recordUtilityExit,
    expectKill: expectUtilityKill,
  });
}
