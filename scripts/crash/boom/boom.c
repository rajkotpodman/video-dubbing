/*
 * Crash diagnostic smoke test「Real native crash」sample：Be process.dlopen Crash immediately after loading。
 * Only for verification（scripts/crash/smoke.mjs），Not referenced by the application。
 *
 * Trigger time（-D Choose）：
 *   Default            in the exported napi_register_module_v1 trigger in。Node Load N-API The module is in JS in the call stack
 *                   call it，The crash occurs after loading the library，closest「addon Crash during inference」
 *   -DBOOM_ON_LOAD  Triggered during library loading（Linux/macOS Constructor、Windows DllMain）。
 *                   Actual measurement Windows The loader will swallow DllMain Anomalies in，Return only
 *                   「DLL initialization routine failed」，The process will not crash
 *
 * crash mode（-D Choose）：
 *   -DBOOM_ILL      Illegal instruction。x86_64 use ud2（Linux SIGILL / Windows 0xC000001D / macOS EXC_BAD_INSTRUCTION），
 *                   arm64 with permanently undefined encoding 0x00000000（udf #0）。
 *                   From a process perspective「addon Used CPU Unsupported command」completely consistent
 *   -DBOOM_ABORT    C runtime abort()（ggml of GGML_ABORT / GGML_ASSERT Finally go here）
 *   (Default)          write null pointer：Linux/macOS SIGSEGV / Windows 0xC0000005
 *
 * Build see build.sh（cc）with build.ps1（MSVC，Return by default MinGW）。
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
  /* __builtin_trap() in arm64 Yes brk（SIGTRAP），Not an illegal command；Send directly here udf #0 */
  __asm__ volatile(".inst 0x00000000");
#else
  __builtin_trap(); /* gcc/clang：x86_64 compiled into ud2 */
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
/* with N-API The module entry has the same name and signature（not dependent on node_api.h，use void* instead of napi_env / napi_value） */
BOOM_EXPORT void *napi_register_module_v1(void *env, void *exports) {
  (void)env;
  boom();
  return exports;
}
#endif
