/*
 * Crash diagnostic smoke test: a real native crash sample that crashes
 * immediately after process.dlopen() loads the module.
 * This is for verification only (scripts/crash/smoke.mjs) and is not referenced
 * by the application.
 *
 * Trigger point (-D options):
 *   (Default)        Crash in the exported napi_register_module_v1 function.
 *                    Node loads the N-API module and calls it from the JavaScript
 *                    call stack, so the crash occurs after the library is loaded.
 *                    This most closely resembles an addon crash during inference.
 *   -DBOOM_ON_LOAD  Crash during library loading (Linux/macOS constructor,
 *                    Windows DllMain).
 *                    On Windows, the loader swallows DllMain exceptions and only
 *                    returns "DLL initialization routine failed"; the process does
 *                    not crash.
 *
 * Crash mode (-D options):
 *   -DBOOM_ILL      Illegal instruction. x86_64 uses ud2
 *                    (Linux SIGILL / Windows 0xC000001D / macOS EXC_BAD_INSTRUCTION).
 *                    arm64 uses the permanently undefined encoding 0x00000000 (udf #0).
 *                    From the process perspective, this is equivalent to the addon
 *                    using a CPU instruction that is unsupported.
 *   -DBOOM_ABORT    C runtime abort() (where ggml GGML_ABORT/GGML_ASSERT end up).
 *   (Default)       Write through a null pointer:
 *                    Linux/macOS SIGSEGV / Windows 0xC0000005.
 *
 * See build.sh (cc) and build.ps1 (MSVC; MinGW is the default) for build commands.
 */
#include <stdlib.h>

#if defined(_WIN32)
#include <windows.h>
#if defined(_MSC_VER)
#include <intrin.h>
#endif
#define BOOM_EXPORT __declspec(dllexport)
#else
#define BOOM_EXPORT __attribute__((visibility("default")))
#endif

static void boom(void) {
#if defined(BOOM_ILL)
#if defined(_MSC_VER)
  __ud2();
#elif defined(__aarch64__)
  /* __builtin_trap() in arm64 generates brk (SIGTRAP), not an illegal instruction;
     send udf #0 directly here. */
  __asm__ volatile(".inst 0x00000000");
#else
  __builtin_trap(); /* gcc/clang: x86_64 compiled into ud2 */
#endif
#elif defined(BOOM_ABORT)
  abort();
#else
  *(volatile int *)0 = 1;
#endif
}

#if defined(BOOM_ON_LOAD)
#if defined(_WIN32)
BOOL WINAPI DllMain(HINSTANCE h, DWORD reason, LPVOID reserved) {
  (void)h;
  (void)reserved;
  if (reason == DLL_PROCESS_ATTACH) boom();
  return TRUE;
}
#else
__attribute__((constructor)) static void boom_on_load(void) { boom(); }
#endif
#else
/* Use the same name and signature as the N-API module entry (without depending
   on node_api.h; use void* in place of napi_env / napi_value). */
BOOM_EXPORT void *napi_register_module_v1(void *env, void *exports) {
  (void)env;
  boom();
  return exports;
}
#endif
