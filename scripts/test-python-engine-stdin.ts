/**
 * Python sidecar stdin pipe: when writing after the engine has exited, EPIPE must not become an uncaught exception in the main process.
 *
 * A failed stdin write emits an asynchronous 'error' event that a try/catch around PythonRuntimeManager.write() cannot catch;
 * without a stdin 'error' listener, that event surfaces to the user as
 * "A JavaScript error occurred in the main process: Error: write EPIPE".
 *
 * Usage: tsx scripts/test-python-engine-stdin.ts (exits with a non-zero code on failure)
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  PythonEngineError,
  PythonRuntimeManager,
} from '../main/helpers/pythonRuntime/manager';

function busyWait(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Simulate a very busy machine: CreateProcess is slow, so by the time the caller gets the child process, it has long since exited.
  }
}

async function main() {
  const uncaught: Error[] = [];
  const onUncaught = (error: Error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);

  const realSpawn = childProcess.spawn;
  (childProcess as { spawn: typeof realSpawn }).spawn = ((
    ...args: Parameters<typeof realSpawn>
  ) => {
    const child = realSpawn(...args);
    busyWait(250);
    return child;
  }) as typeof realSpawn;
  syncBuiltinESMExports();

  try {
    const manager = new PythonRuntimeManager(() => ({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
    }));
    await assert.rejects(
      manager.ensureStarted('faster-whisper'),
      (error: unknown) =>
        error instanceof PythonEngineError && error.code === 'engine_exited',
    );
    // asynchronous 'error' The event does not emerge until the next round
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(
      uncaught.map((error) => error.message),
      [],
      'Writing to stdin of an exited engine must not let EPIPE escape PythonRuntimeManager',
    );
    console.log(
      '✓ Engine exited before the first write: request failed with engine_exited, no uncaught EPIPE',
    );
    console.log('\nPython sidecar stdin: 1 Item passed');
  } catch (error) {
    console.error(
      '✗ Engine exited before the first write: request failed with engine_exited, no uncaught EPIPE',
    );
    console.error(error);
    process.exitCode = 1;
  } finally {
    (childProcess as { spawn: typeof realSpawn }).spawn = realSpawn;
    syncBuiltinESMExports();
    process.off('uncaughtException', onUncaught);
  }
}

void main();
