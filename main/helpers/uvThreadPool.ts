/**
 * Enlarge the libuv thread pool as early as possible (side-effect module; must be the first import in the main process entry).
 *
 * Built-in whisper.cpp transcription runs as a Napi::AsyncWorker on the libuv thread pool;
 * the pool defaults to only 4 threads and is shared with fs.promises / dns / zlib, causing:
 *   1) When max concurrent tasks > 4, extra built-in transcriptions silently queue behind the pool (the setting appears ignored);
 *   2) During minutes when 4 transcriptions occupy the pool, all async file I/O in the main process is starved.
 *
 * The thread pool size is fixed when the first async pool task is submitted and cannot be changed afterward—so we set
 * a static upper bound at process startup: 12 ≈ common concurrency cap (8) + fs/dns headroom (4). Idle threads only reserve
 * stack space (~1 MB virtual memory/thread) and consume no CPU. Does not override if already set by the user.
 */
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '12';
}

export {};
