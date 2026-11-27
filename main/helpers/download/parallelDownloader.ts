import * as fs from 'fs';
import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';

/**
 * Multi-connection / HTTP Range chunked parallel downloader (source-agnostic; multiplies throughput for large files).
 *
 * Works with any source, provided the server supports Range (returns 206 + Content-Range with total length).
 * Throws {@link RangeNotSupportedError} when unsupported, file is too small, or total length cannot be determined,
 * so the caller should fall back to the existing single-connection downloader. Design trade-offs:
 *   - Writes to a `${destPath}.par` temp file, verifies total size, then renames to destPath; interruption only
 *     leaves `.par` behind (cleaned up before the next start) and never pollutes `.download` files used by single-connection resume;
 *   - Per-chunk independent retries + intra-chunk resume from bytes written, so a dropped chunk only retries that chunk;
 *   - Positional writes (pwrite with explicit position) + backpressure (pauses response while writing), keeping memory bounded;
 *   - Automatically re-resolves from the original URL when a signed CDN URL expires (401/403/410).
 */

const DEFAULT_CONNECTIONS = 4;
const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MIN_PARALLEL_SIZE = 24 * 1024 * 1024; // Below this threshold, parallelizing is not worthwhile
const CONNECT_TIMEOUT = 30_000;
const CHUNK_INACTIVITY_TIMEOUT = 60_000;
const MAX_CHUNK_RETRIES = 4;
const MAX_REDIRECTS = 5;

const CANCELLED_MESSAGE = 'Download cancelled';

export class RangeNotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeNotSupportedError';
  }
}

export interface ParallelDownloadParams {
  /** Original download URL (may include redirects). */
  url: string;
  /** Final output path on disk; downloaded into `${destPath}.par`, verified, then renamed to this path. */
  destPath: string;
  signal?: AbortSignal;
  connections?: number;
  chunkSize?: number;
  minParallelSize?: number;
  headers?: Record<string, string>;
  /** Progress callback: downloaded bytes for this file + total file bytes. */
  onProgress?: (downloaded: number, total: number) => void;
  log?: (message: string, level: 'info' | 'warning' | 'error') => void;
}

interface ResolvedTarget {
  finalUrl: string;
  total: number;
}

function isHttps(u: string): boolean {
  return new URL(u).protocol === 'https:';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExpiredStatus(code: number): boolean {
  return code === 401 || code === 403 || code === 410;
}

/**
 * Probes with `Range: bytes=0-0`: follows redirects and returns the final URL and total size.
 * Throws RangeNotSupportedError if the server does not support Range (non-206 or missing Content-Range total length).
 */
function probe(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  redirects = 0,
): Promise<ResolvedTarget> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CANCELLED_MESSAGE));
      return;
    }
    const lib = isHttps(url) ? https : http;
    const req = lib.get(
      url,
      { headers: { ...headers, Range: 'bytes=0-0' } },
      (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.destroy();
          if (redirects >= MAX_REDIRECTS) {
            reject(new Error('Too many redirects while probing'));
            return;
          }
          const next = new URL(res.headers.location, url).href;
          probe(next, headers, signal, redirects + 1)
            .then(resolve)
            .catch(reject);
          return;
        }

        if (code === 206) {
          const contentRange = res.headers['content-range'];
          res.destroy();
          let total = 0;
          if (contentRange) {
            const match = contentRange.match(/\/(\d+)\s*$/);
            if (match) total = parseInt(match[1], 10);
          }
          if (!total) {
            reject(
              new RangeNotSupportedError('no total size in content-range'),
            );
            return;
          }
          resolve({ finalUrl: url, total });
          return;
        }

        res.destroy();
        if (code >= 200 && code < 300) {
          reject(
            new RangeNotSupportedError(`server ignored Range (status ${code})`),
          );
        } else {
          reject(new Error(`probe HTTP ${code}`));
        }
      },
    );
    req.on('error', reject);
    req.setTimeout(CONNECT_TIMEOUT, () => {
      req.destroy(new Error('probe connect timeout'));
    });
    signal?.addEventListener(
      'abort',
      () => req.destroy(new Error(CANCELLED_MESSAGE)),
      { once: true },
    );
  });
}

interface ChunkContext {
  getUrl: () => string;
  reResolve: () => Promise<void>;
  headers: Record<string, string>;
  signal?: AbortSignal;
  fileHandle: fs.promises.FileHandle;
  start: number;
  end: number;
  onBytes: (n: number) => void;
  log: (message: string, level: 'info' | 'warning' | 'error') => void;
}

/** Downloads closed range [start, end] to its corresponding file offset; resumes internally from bytes written with bounded retries. */
async function downloadChunk(ctx: ChunkContext): Promise<void> {
  let pos = ctx.start; // Next absolute file offset to write

  for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
    if (ctx.signal?.aborted) throw new Error(CANCELLED_MESSAGE);
    if (pos > ctx.end) return;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let request: http.ClientRequest | null = null;
        let inactivityTimer: NodeJS.Timeout | null = null;
        let redirects = 0;

        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (inactivityTimer) clearTimeout(inactivityTimer);
          if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve();
        };

        const onAbort = () => {
          request?.destroy();
          finish(new Error(CANCELLED_MESSAGE));
        };

        const resetInactivity = () => {
          if (inactivityTimer) clearTimeout(inactivityTimer);
          inactivityTimer = setTimeout(() => {
            request?.destroy();
            finish(new Error('chunk inactivity timeout'));
          }, CHUNK_INACTIVITY_TIMEOUT);
        };

        const doRequest = (requestUrl: string) => {
          const lib = isHttps(requestUrl) ? https : http;
          const reqHeaders = {
            ...ctx.headers,
            Range: `bytes=${pos}-${ctx.end}`,
          };
          request = lib.get(requestUrl, { headers: reqHeaders }, (res) => {
            const code = res.statusCode || 0;

            if (code >= 300 && code < 400 && res.headers.location) {
              res.destroy();
              if (redirects >= MAX_REDIRECTS) {
                finish(new Error('Too many redirects'));
                return;
              }
              redirects += 1;
              doRequest(new URL(res.headers.location, requestUrl).href);
              return;
            }

            if (isExpiredStatus(code)) {
              res.destroy();
              finish(new Error(`expired url (status ${code})`));
              return;
            }

            if (code !== 206) {
              res.destroy();
              finish(new Error(`unexpected status ${code}`));
              return;
            }

            resetInactivity();

            res.on('data', (chunk: Buffer) => {
              res.pause();
              ctx.fileHandle
                .write(chunk, 0, chunk.length, pos)
                .then(({ bytesWritten }) => {
                  pos += bytesWritten;
                  ctx.onBytes(bytesWritten);
                  resetInactivity();
                  res.resume();
                })
                .catch((err) => {
                  request?.destroy();
                  finish(err instanceof Error ? err : new Error(String(err)));
                });
            });

            res.on('end', () => {
              if (pos > ctx.end) finish();
              else finish(new Error('incomplete chunk (early EOF)'));
            });

            res.on('error', (err) => finish(err));
          });

          request.on('error', (err) => finish(err));
          request.setTimeout(CONNECT_TIMEOUT, () => {
            request?.destroy(new Error('chunk connect timeout'));
          });
        };

        if (ctx.signal) {
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
        resetInactivity();
        doRequest(ctx.getUrl());
      });

      return; // On 'end', pos > end means the chunk is complete
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === CANCELLED_MESSAGE) throw error;

      if (message.startsWith('expired url')) {
        // Signed URL expired: re-resolve from the original URL and retry (not counted as a "hard error" toward the failure limit)
        ctx.log(
          `chunk ${ctx.start}-${ctx.end} url expired; re-resolving`,
          'info',
        );
        await ctx.reResolve();
      }

      if (attempt === MAX_CHUNK_RETRIES - 1) throw error;
      ctx.log(
        `chunk ${ctx.start}-${ctx.end} attempt ${attempt + 1} failed: ${message}; retry from ${pos}`,
        'warning',
      );
      await delay(1000 * (attempt + 1));
    }
  }
}

export async function downloadFileParallel(
  params: ParallelDownloadParams,
): Promise<void> {
  const connections = params.connections ?? DEFAULT_CONNECTIONS;
  const chunkSize = params.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const minParallelSize = params.minParallelSize ?? DEFAULT_MIN_PARALLEL_SIZE;
  const headers = {
    'User-Agent': 'VideoDubbing-Electron',
    ...(params.headers || {}),
  };
  const signal = params.signal;
  const log = params.log ?? (() => {});

  if (signal?.aborted) throw new Error(CANCELLED_MESSAGE);

  const resolved = await probe(params.url, headers, signal);
  const total = resolved.total;
  if (!total || total < minParallelSize) {
    throw new RangeNotSupportedError(
      `size ${total} below parallel threshold ${minParallelSize}`,
    );
  }

  const working = `${params.destPath}.par`;
  await fs.promises.rm(working, { force: true });

  const chunks: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < total; start += chunkSize) {
    chunks.push({ start, end: Math.min(start + chunkSize, total) - 1 });
  }

  let currentUrl = resolved.finalUrl;
  let reResolving: Promise<void> | null = null;
  const reResolve = (): Promise<void> => {
    if (!reResolving) {
      reResolving = probe(params.url, headers, signal)
        .then((r) => {
          currentUrl = r.finalUrl;
        })
        .finally(() => {
          reResolving = null;
        });
    }
    return reResolving;
  };

  const fileHandle = await fs.promises.open(working, 'w');
  let fileHandleClosed = false;
  try {
    let downloaded = 0;
    let nextChunk = 0;
    let failure: Error | null = null;

    const worker = async (): Promise<void> => {
      while (true) {
        if (failure) return;
        if (signal?.aborted) {
          failure = new Error(CANCELLED_MESSAGE);
          return;
        }
        const index = nextChunk++;
        if (index >= chunks.length) return;
        const { start, end } = chunks[index];
        try {
          await downloadChunk({
            getUrl: () => currentUrl,
            reResolve,
            headers,
            signal,
            fileHandle,
            start,
            end,
            onBytes: (n) => {
              downloaded += n;
              params.onProgress?.(downloaded, total);
            },
            log,
          });
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          return;
        }
      }
    };

    const workerCount = Math.min(connections, chunks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (failure) throw failure;
    if (signal?.aborted) throw new Error(CANCELLED_MESSAGE);

    await fileHandle.close();
    fileHandleClosed = true;

    const stat = await fs.promises.stat(working);
    if (stat.size !== total) {
      throw new Error(
        `size mismatch after parallel download: got ${stat.size}, expected ${total}`,
      );
    }

    await fs.promises.rm(params.destPath, { force: true });
    await fs.promises.rename(working, params.destPath);
    log(
      `parallel download completed (${workerCount} connections): ${params.destPath}`,
      'info',
    );
  } catch (error) {
    if (!fileHandleClosed) {
      await fileHandle.close().catch(() => {});
    }
    await fs.promises.rm(working, { force: true }).catch(() => {});
    throw error;
  }
}
