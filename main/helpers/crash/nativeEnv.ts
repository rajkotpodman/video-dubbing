/**
 * Process environment settings related to native code (whisper / ggml) crashes. Pure functions, no Electron dependency.
 *
 * GGML_NO_BACKTRACE: Upstream ggml forks gdb or lldb on POSIX when GGML_ABORT / assert fails
 * to print a backtrace and waits for it to exit; if the debugger is missing or hangs, the dying
 * process lingers longer. Setting this makes it abort immediately.
 * This is upstream behavior; whether the bundled whisper.cpp's ggml version includes this code is unverified,
 * but setting the variable itself has no side effects.
 * Only meaningful on POSIX; respects any value already set by the user.
 */
export function applyNativeCrashEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const applied: string[] = [];
  if (platform !== 'win32' && env.GGML_NO_BACKTRACE === undefined) {
    env.GGML_NO_BACKTRACE = '1';
    applied.push('GGML_NO_BACKTRACE');
  }
  return applied;
}
