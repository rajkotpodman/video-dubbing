import { applyNativeCrashEnv } from '../../main/helpers/crash/nativeEnv';
import { assert, finish, test } from './testkit';

async function main() {
  await test('POSIX when unset by user: sets GGML_NO_BACKTRACE=1', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const env: NodeJS.ProcessEnv = {};
      assert.deepEqual(applyNativeCrashEnv(env, platform), [
        'GGML_NO_BACKTRACE',
      ]);
      assert.equal(env.GGML_NO_BACKTRACE, '1');
    }
  });

  await test('Preserves user-configured value, including 0 and empty string', () => {
    for (const value of ['0', '', '1']) {
      const env: NodeJS.ProcessEnv = { GGML_NO_BACKTRACE: value };
      assert.deepEqual(applyNativeCrashEnv(env, 'linux'), []);
      assert.equal(env.GGML_NO_BACKTRACE, value);
    }
  });

  await test('Not set on Windows (ggml does not invoke debugger there)', () => {
    const env: NodeJS.ProcessEnv = {};
    assert.deepEqual(applyNativeCrashEnv(env, 'win32'), []);
    assert.equal('GGML_NO_BACKTRACE' in env, false);
  });

  finish('native-env');
}

void main();
