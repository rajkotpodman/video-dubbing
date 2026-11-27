import path from 'path';
import { logMessage } from '../storeManager';
import { getFasterWhisperModelsPath } from '../modelCatalog';
import { PythonRuntimeManager, type EngineCommand } from './manager';
import {
  getRuntimePythonPath,
  getEngineDir,
  getEngineMainPy,
  getEngineSitePackages,
  isRuntimeInstalled,
} from './paths';
import type { PyEngineId } from '../../../types/engine';
import { getExtraResourcesPath } from '../utils';

export * from './protocol';
export { PythonRuntimeManager, PythonEngineError } from './manager';

const NOT_READY_MSG =
  'Python engine not ready. Download the faster-whisper runtime (Resource Hub > Engines), or set PYTHON_ENGINE_CMD for local development.';

/** Model cache environment: faster-whisper uses HF cache (funasr migrated to native sherpa libraries and no longer uses Python). */
function resolveEngineEnv(_engineId: PyEngineId): Record<string, string> {
  const modelsPath = getFasterWhisperModelsPath();
  return {
    HF_HOME: modelsPath,
    HF_HUB_CACHE: path.join(modelsPath, 'hub'),
  };
}

function resolveEngineCommand(engineId: PyEngineId): EngineCommand {
  const override = process.env.PYTHON_ENGINE_CMD;
  if (override) {
    const parts = override.split(' ').filter(Boolean);
    return { command: parts[0], args: parts.slice(1) };
  }

  if (!isRuntimeInstalled(engineId)) {
    throw new Error(NOT_READY_MSG);
  }

  // Self-contained runtime: embedded interpreter runs main.py in the same directory, with PYTHONHOME=runtime root and PYTHONPATH=its site-packages.
  const runtimeDir = getEngineDir(engineId);
  return {
    command: getRuntimePythonPath(runtimeDir),
    args: [
      path.join(getExtraResourcesPath(), 'python-review', 'bootstrap.py'),
      getEngineMainPy(engineId),
    ],
    cwd: runtimeDir,
    pythonHome: runtimeDir,
    pythonPath: getEngineSitePackages(engineId),
    env: resolveEngineEnv(engineId),
  };
}

let manager: PythonRuntimeManager | null = null;

export function getPythonRuntimeManager(): PythonRuntimeManager {
  if (!manager) {
    manager = new PythonRuntimeManager(resolveEngineCommand, (msg, level) =>
      logMessage(msg, level),
    );
  }
  return manager;
}

export async function shutdownPythonRuntime(): Promise<void> {
  if (manager) {
    await manager.stop();
    manager = null;
  }
}
