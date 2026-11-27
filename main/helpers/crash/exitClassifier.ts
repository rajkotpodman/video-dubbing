/**
 * Child / renderer process exit classification (pure functions, no Electron dependency, easy to unit-test).
 *
 * Based on PoC measurements on windows-latest, ubuntu-24.04, and macOS arm64:
 * - Windows: crash exit codes are NTSTATUS. The real exception code is preserved only when crashReporter is started in the main process;
 *   otherwise Crashpad rewrites it to 0xFFFF70xx (0xFFFF7003 = not connected), making illegal instruction and access violation indistinguishable.
 *   Negative NTSTATUS values (signed 32-bit) must be coerced with >>> 0 before table lookup.
 *   child-process-gone's exitCode is an exact signed 32-bit integer, whereas utilityProcess's exit event is not:
 *   measured on Electron 30.5.1 on windows-latest, both 0xC000001D and 0xC0000005 produce exit code
 *   18446744072635810000 (= 2^64 - 2^30), i.e. sign-extended to 64-bit and converted to double, rounding away the low bits;
 *   see classifyLossyNtStatus.
 * - Linux / macOS: when killed by a signal, the exit code equals the signal number; on Linux, if the process produced a core dump,
 *   it is the raw wait status (bit 7 = core dumped, e.g. SIGABRT is 6 without dump and 134 with dump).
 * - Always treat child-process-gone's exitCode and reason as authoritative; processes killed by us are marked killedByUs and excluded from classification
 *   (measured on macOS, exit codes after parent kill are garbage values).
 */

export type ExitKind =
  | 'clean'
  | 'killed-by-us'
  | 'killed'
  | 'oom'
  | 'illegal-instruction'
  | 'access-violation'
  | 'abort'
  | 'fast-fail'
  | 'stack-overflow'
  | 'heap-corruption'
  | 'arithmetic'
  | 'breakpoint'
  | 'dll-not-found'
  | 'crashpad-lost-code'
  | 'launch-failed'
  | 'integrity-failure'
  | 'crash-unknown'
  | 'exit-nonzero';

export interface ExitInfo {
  platform?: NodeJS.Platform;
  /** exitCode from child-process-gone / render-process-gone, or code from the process exit event */
  exitCode?: number | null;
  /** Reason provided by Electron: clean-exit | abnormal-exit | killed | crashed | oom | launch-failed | integrity-failure | memory-eviction */
  reason?: string;
  /** Killed by ourselves (exit code is unreliable in this case) */
  killedByUs?: boolean;
}

export interface ExitClassification {
  kind: ExitKind;
  /** Treated as a "crash": writes a crash event and can serve as circuit-breaker evidence */
  isCrash: boolean;
  /** Host CPU instruction set not supported (SIGILL / 0xC000001D): switching to another addon in the same family is pointless */
  isIsa: boolean;
  /** Abnormal outcome worth recording (everything except clean and killed-by-us) */
  abnormal: boolean;
  /** Short human-readable label, e.g. ILLEGAL_INSTRUCTION, SIGSEGV */
  label: string;
  /** Windows NTSTATUS (in 0xC000001D form) */
  code?: string;
  /** POSIX signal name */
  signal?: string;
  /** Linux: core dumped (wait status bit 7) */
  core?: boolean;
  /**
   * Crashed, but the real exception code was lost: crashReporter not connected (Windows 0xFFFF70xx),
   * or utilityProcess's exit event lost low bits when converting NTSTATUS to double.
   */
  realCodeLost?: boolean;
}

interface NamedStatus {
  kind: ExitKind;
  label: string;
}

// Windows NTSTATUS. 0xC000001D and 0xC0000005 were verified on windows-latest.
const WINDOWS_STATUS: Record<number, NamedStatus> = {
  0xc000001d: { kind: 'illegal-instruction', label: 'ILLEGAL_INSTRUCTION' },
  0xc0000005: { kind: 'access-violation', label: 'ACCESS_VIOLATION' },
  0xc0000409: { kind: 'fast-fail', label: 'FAST_FAIL' },
  0xc00000fd: { kind: 'stack-overflow', label: 'STACK_OVERFLOW' },
  0xc0000374: { kind: 'heap-corruption', label: 'HEAP_CORRUPTION' },
  0xc0000094: { kind: 'arithmetic', label: 'INT_DIVIDE_BY_ZERO' },
  0xc0000095: { kind: 'arithmetic', label: 'INT_OVERFLOW' },
  0xc000008e: { kind: 'arithmetic', label: 'FLT_DIVIDE_BY_ZERO' },
  0xc0000090: { kind: 'arithmetic', label: 'FLT_INVALID_OPERATION' },
  0xc0000091: { kind: 'arithmetic', label: 'FLT_OVERFLOW' },
  0xc0000096: { kind: 'crash-unknown', label: 'PRIV_INSTRUCTION' },
  0xc0000135: { kind: 'dll-not-found', label: 'DLL_NOT_FOUND' },
  0xc0000142: { kind: 'dll-not-found', label: 'DLL_INIT_FAILED' },
  0x80000003: { kind: 'breakpoint', label: 'BREAKPOINT' },
};

// Crashpad termination codes (verified against crashpad/util/win/termination_codes.h).
const CRASHPAD_STATUS: Record<number, string> = {
  0xffff7001: 'CRASHPAD_NO_DUMP',
  0xffff7002: 'CRASHPAD_SNAPSHOT_FAILED',
  0xffff7003: 'CRASHPAD_NOT_CONNECTED',
};

// Common codes when a process is terminated externally on Windows (Ctrl+C / Task Manager End Task is usually 1 or 0xC000013A).
const WINDOWS_KILLED = new Set([0xc000013a]);

// Node's process.abort() on Windows is implemented as _exit(134): not an exception and produces no dump (verified in PoC).
const NODE_ABORT_CODE = 134;

// Signal number -> name. Linux and macOS differ on signals 7 and 10, so they are listed separately.
const LINUX_SIGNALS: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  4: 'SIGILL',
  5: 'SIGTRAP',
  6: 'SIGABRT',
  7: 'SIGBUS',
  8: 'SIGFPE',
  9: 'SIGKILL',
  11: 'SIGSEGV',
  13: 'SIGPIPE',
  15: 'SIGTERM',
  31: 'SIGSYS',
};
const DARWIN_SIGNALS: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  4: 'SIGILL',
  5: 'SIGTRAP',
  6: 'SIGABRT',
  7: 'SIGEMT',
  8: 'SIGFPE',
  9: 'SIGKILL',
  10: 'SIGBUS',
  11: 'SIGSEGV',
  12: 'SIGSYS',
  13: 'SIGPIPE',
  15: 'SIGTERM',
};

const SIGNAL_KINDS: Record<string, ExitKind> = {
  SIGILL: 'illegal-instruction',
  SIGSEGV: 'access-violation',
  SIGBUS: 'access-violation',
  SIGABRT: 'abort',
  SIGFPE: 'arithmetic',
  SIGTRAP: 'breakpoint',
  SIGEMT: 'crash-unknown',
  SIGSYS: 'crash-unknown',
};

/**
 * Only infer "killed" from the exit code when reason is absent (e.g. only utilityProcess's exit event is available).
 * Only match SIGKILL(9) and SIGTERM(15): SIGHUP(1) and SIGINT(2) share numbers with the most common
 * process exit codes (process.exit(1) general failure, 2 usage error) and cannot be distinguished,
 * so it is safer to treat them as ordinary non-zero exits.
 */
const KILL_SIGNALS = new Set(['SIGKILL', 'SIGTERM']);

export function formatNtStatus(code: number): string {
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

export function buildClassification(
  kind: ExitKind,
  label: string,
  extra: Partial<ExitClassification> = {},
): ExitClassification {
  const isCrash = !['clean', 'killed-by-us', 'killed', 'exit-nonzero'].includes(
    kind,
  );
  return {
    kind,
    isCrash,
    isIsa: kind === 'illegal-instruction',
    abnormal: kind !== 'clean' && kind !== 'killed-by-us',
    label,
    ...extra,
  };
}

const TWO_POW_64 = 18446744073709551616;
const TWO_POW_30 = 1073741824;

/**
 * Crash code emitted by utilityProcess's exit event on Windows: negative NTSTATUS is sign-extended to 64-bit unsigned
 * and converted to a JS double (2^64 - k). Near 2^64, double spacing is 2048, so the low bits of k are rounded away:
 * both 0xC000001D (illegal instruction) and 0xC0000005 (access violation) become 2^64 - 2^30 and are indistinguishable.
 * Thus we can only recognize an "abnormal exit at NTSTATUS error severity (0xC0000000 and above)" rather than the specific code,
 * and must not treat it as an instruction-set issue; check child-process-gone's exitCode (exact) and dumps for the exact code.
 */
function classifyLossyNtStatus(raw: number): ExitClassification | null {
  const k = TWO_POW_64 - raw;
  if (!(raw > 0xffffffff && k > 0 && k <= TWO_POW_30)) return null;
  return buildClassification('crash-unknown', 'NTSTATUS_ERROR', {
    code: '~0xC0000000',
    realCodeLost: true,
  });
}

function classifyWindows(
  raw: number | null,
  reason: string | undefined,
): ExitClassification {
  if (raw !== null && Number.isFinite(raw)) {
    const lossy = classifyLossyNtStatus(raw);
    if (lossy) return lossy;
    const unsigned = raw >>> 0;
    const named = WINDOWS_STATUS[unsigned];
    if (named) {
      return buildClassification(named.kind, named.label, {
        code: formatNtStatus(unsigned),
      });
    }
    const crashpad = CRASHPAD_STATUS[unsigned];
    if (crashpad) {
      // The crash is real, only the true exception code was lost: this happens when crashReporter is not enabled on Windows.
      return buildClassification('crashpad-lost-code', crashpad, {
        code: formatNtStatus(unsigned),
        realCodeLost: true,
      });
    }
    if (WINDOWS_KILLED.has(unsigned)) {
      return buildClassification('killed', 'CONTROL_C_EXIT', {
        code: formatNtStatus(unsigned),
      });
    }
    if (raw === NODE_ABORT_CODE && reason !== 'clean-exit') {
      return buildClassification('abort', 'NODE_ABORT', { code: String(raw) });
    }
  }
  if (reason === 'oom' || reason === 'memory-eviction') {
    return buildClassification('oom', 'OUT_OF_MEMORY');
  }
  if (reason === 'launch-failed')
    return buildClassification('launch-failed', 'LAUNCH_FAILED');
  if (reason === 'integrity-failure') {
    return buildClassification('integrity-failure', 'INTEGRITY_FAILURE');
  }
  if (reason === 'crashed') {
    return buildClassification('crash-unknown', 'CRASHED', {
      code:
        raw !== null && Number.isFinite(raw) ? formatNtStatus(raw) : undefined,
    });
  }
  if (reason === 'killed') return buildClassification('killed', 'KILLED');
  if (raw === 0 || reason === 'clean-exit')
    return buildClassification('clean', 'CLEAN_EXIT');
  return buildClassification('exit-nonzero', 'EXIT_NONZERO', {
    code: raw !== null ? String(raw) : undefined,
  });
}

function classifyPosix(
  platform: NodeJS.Platform,
  raw: number | null,
  reason: string | undefined,
): ExitClassification {
  const table = platform === 'darwin' ? DARWIN_SIGNALS : LINUX_SIGNALS;
  let signal: string | undefined;
  let core = false;
  if (raw !== null && Number.isFinite(raw) && raw > 0) {
    // Raw wait status: low 7 bits are signal number, bit 7 is core dump flag; for bare signal numbers, raw <= 127.
    const decoded = raw > 127 ? raw & 0x7f : raw;
    core = raw > 127 && (raw & 0x80) !== 0;
    signal = table[decoded];
  }
  const extra: Partial<ExitClassification> = {};
  if (signal) extra.signal = signal;
  if (core) extra.core = true;

  if (reason === 'oom' || reason === 'memory-eviction') {
    return buildClassification('oom', 'OUT_OF_MEMORY', extra);
  }
  if (reason === 'launch-failed') {
    return buildClassification('launch-failed', 'LAUNCH_FAILED', extra);
  }
  if (reason === 'integrity-failure') {
    return buildClassification('integrity-failure', 'INTEGRITY_FAILURE', extra);
  }
  const crashKind = signal ? SIGNAL_KINDS[signal] : undefined;
  // Chromium's abnormal-exit means "the process exited itself with a non-zero code", not killed by a signal,
  // so trust reason when present; fall back to the signal table only when the gone event is missing (reason absent).
  const hasReason = typeof reason === 'string' && reason.length > 0;
  if (reason === 'crashed' || (!hasReason && crashKind)) {
    return buildClassification(
      crashKind ?? 'crash-unknown',
      signal ?? `CODE_${raw}`,
      extra,
    );
  }
  if (
    reason === 'killed' ||
    (!hasReason && signal && KILL_SIGNALS.has(signal))
  ) {
    return buildClassification('killed', signal ?? 'KILLED', extra);
  }
  if (raw === 0 || reason === 'clean-exit')
    return buildClassification('clean', 'CLEAN_EXIT');
  return buildClassification('exit-nonzero', 'EXIT_NONZERO', {
    ...extra,
    code: raw !== null ? String(raw) : undefined,
  });
}

export function classifyExit(info: ExitInfo): ExitClassification {
  // Killed by ourselves: the exit code is a garbage value and must not be used for classification.
  if (info.killedByUs)
    return buildClassification('killed-by-us', 'KILLED_BY_APP');
  const platform = info.platform ?? process.platform;
  const raw =
    typeof info.exitCode === 'number' && Number.isFinite(info.exitCode)
      ? info.exitCode
      : null;
  return platform === 'win32'
    ? classifyWindows(raw, info.reason)
    : classifyPosix(platform, raw, info.reason);
}

/** One-line description written to logs, e.g. `illegal-instruction (ILLEGAL_INSTRUCTION 0xC000001D)` */
export function describeExit(c: ExitClassification): string {
  const detail = [c.label, c.code, c.core ? 'core-dumped' : undefined]
    .filter(Boolean)
    .join(' ');
  return detail ? `${c.kind} (${detail})` : c.kind;
}
