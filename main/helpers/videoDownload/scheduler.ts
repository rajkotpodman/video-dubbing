import { v4 as uuidv4 } from 'uuid';
import { ensureDirectorySync } from '../ensureDirectory';
import { logMessage, store } from '../storeManager';
import { getWorkItemById, saveWorkItem } from '../workItemStore';
import {
  getDownloaderBinaryPath,
  getInstalledEngines,
} from '../downloaderManager';
import { isDownloadableHttpUrl, routeEngines } from '../../../types/download';
import type {
  DownloadConfigSnapshot,
  DownloadEngineChoice,
  DownloadEntry,
  DownloadEntryMeta,
  DownloadQuality,
  DownloaderEngine,
} from '../../../types/download';
import type { WorkItem, WorkItemStatus } from '../../../types/workItem';
import { isLikelyAuthError, isLikelyOutdatedEngineError } from './parsers';
import {
  cleanupCookieTempFile,
  createCookieTempFile,
  isCancelledError,
  shutdownDownloaderProcesses,
} from './engineAdapter';
import { ytDlpAdapter } from './ytDlpAdapter';
import { luxAdapter } from './luxAdapter';
import type { DownloadEngineAdapter } from './engineAdapter';
import {
  resolveDownloadPipeline,
  handoffDownloadEntry,
  downloadPipelineKey,
} from './pipeline';

const ADAPTERS: Record<DownloaderEngine, DownloadEngineAdapter> = {
  'yt-dlp': ytDlpAdapter,
  lux: luxAdapter,
};

const CANCELLED_ERROR = 'CANCELLED';
/** Throttle progress events: <= 2 times/sec per entry */
const PROGRESS_EMIT_INTERVAL_MS = 500;

export interface DownloadEntryEvent {
  workItemId: string;
  entry: DownloadEntry;
}

export interface DownloadSummaryEvent {
  /** At least one download batch is running */
  running: boolean;
  /** Number of entries currently downloading */
  activeCount: number;
  /** Overall progress of running batches (0-100) */
  progress: number;
}

type Emitter = (channel: string, ...args: unknown[]) => void;

let emit: Emitter = () => {};

export function setVideoDownloadEmitter(emitter: Emitter): void {
  emit = emitter;
}

interface QueuedJob {
  workItemId: string;
  entryId: string;
}

interface BatchRuntime {
  cancelled: boolean;
  controllers: Map<string, AbortController>;
}

let queue: QueuedJob[] = [];
const runtimes = new Map<string, BatchRuntime>();
let activeCount = 0;
const lastEmitAt = new Map<string, number>();

function clampConcurrency(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(Math.max(Math.round(n), 1), 5);
}

function getConcurrency(): number {
  try {
    const value = (
      store.get('settings') as { videoDownloadConcurrency?: number }
    )?.videoDownloadConcurrency;
    const clamped = clampConcurrency(value);
    if (clamped !== null) return clamped;
  } catch {
    // fallthrough
  }
  return 2;
}

function ensureRuntime(workItemId: string): BatchRuntime {
  let runtime = runtimes.get(workItemId);
  if (!runtime) {
    runtime = { cancelled: false, controllers: new Map() };
    runtimes.set(workItemId, runtime);
  }
  return runtime;
}

/** Whether any download batch has running or queued entries (external busy check, e.g. before engine update) */
export function isVideoDownloadBusy(): boolean {
  return activeCount > 0 || queue.length > 0;
}

/**
 * App shutdown: clear queue, abort all active entries, and terminate engine child processes (including temp cookie cleanup).
 * Batch state is not persisted here — startup recovery marks running download tasks as interrupted.
 */
export function shutdownVideoDownloads(): void {
  queue = [];
  runtimes.forEach((runtime) => {
    runtime.cancelled = true;
    runtime.controllers.forEach((controller) => controller.abort());
  });
  shutdownDownloaderProcesses();
}

function deriveStatus(entries: DownloadEntry[]): WorkItemStatus {
  if (entries.some((e) => e.status === 'loading')) return 'running';
  if (entries.some((e) => e.status === '')) return 'waiting';
  return entries.some((e) => e.status === 'error') ? 'error' : 'done';
}

/** Update entry based on latest store state and derive task status (returns updated entry) */
function updateEntry(
  workItemId: string,
  entryId: string,
  patch: Partial<DownloadEntry>,
  opts: {
    deriveItemStatus?: boolean;
    forceEmit?: boolean;
    durable?: boolean;
    artifacts?: WorkItem['artifacts'];
  } = {},
): DownloadEntry | null {
  const item = getWorkItemById(workItemId);
  if (!item || item.type !== 'download') return null;
  const entries = (item.downloadEntries || []).map((entry) =>
    entry.id === entryId ? { ...entry, ...patch } : entry,
  );
  const updated = entries.find((e) => e.id === entryId) || null;
  const next: WorkItem = {
    ...item,
    downloadEntries: entries,
    updatedAt: Date.now(),
    ...(opts.artifacts ? { artifacts: opts.artifacts } : {}),
  };
  if (opts.deriveItemStatus) {
    next.status = deriveStatus(entries);
    if (next.status === 'done' || next.status === 'error') {
      next.finishedAt = Date.now();
    }
  }
  saveWorkItem(next, { durable: opts.durable });

  if (updated) {
    const now = Date.now();
    const last = lastEmitAt.get(entryId) || 0;
    if (opts.forceEmit || now - last >= PROGRESS_EMIT_INTERVAL_MS) {
      lastEmitAt.set(entryId, now);
      emit('videoDownload:entryChanged', {
        workItemId,
        entry: updated,
      } satisfies DownloadEntryEvent);
    }
  }
  emitSummary();
  return updated;
}

function emitItemChanged(workItemId: string): void {
  emit('videoDownload:itemChanged', { workItemId });
  emitSummary();
}

let lastSummaryKey = '';

function emitSummary(): void {
  let total = 0;
  let sum = 0;
  let loading = 0;
  runtimes.forEach((_runtime, id) => {
    const item = getWorkItemById(id);
    if (!item || item.type !== 'download') return;
    if (item.status !== 'running' && item.status !== 'waiting') return;
    for (const entry of item.downloadEntries || []) {
      total += 1;
      if (entry.status === 'done') sum += 100;
      else sum += entry.progress || 0;
      if (entry.status === 'loading') loading += 1;
    }
  });
  const summary: DownloadSummaryEvent = {
    running: loading > 0 || queue.length > 0,
    activeCount: loading,
    progress: total > 0 ? Math.round(sum / total) : 0,
  };
  // Broadcast summary only when content changes (consumed by status bar pill, avoids event storms)
  const key = `${summary.running}|${summary.activeCount}|${summary.progress}`;
  if (key === lastSummaryKey) return;
  lastSummaryKey = key;
  emit('videoDownload:summary', summary);
}

export interface StartDownloadPayload {
  autoChain?: {
    recipeId: string;
    cloudUploadConsent?: boolean;
    configKey: string;
  };
  name: string;
  savePath: string;
  quality: DownloadQuality;
  engine: DownloadEngineChoice;
  /** Also download official subtitles (defaults to enabled) */
  writeSubs?: boolean;
  /** Batch concurrency (1-5); persisted here in main process to avoid relying on async renderer settings write timing */
  concurrency?: number;
  entries: Array<{
    url: string;
    meta?: DownloadEntryMeta;
    expandPlaylist?: boolean;
  }>;
}

/**
 * Create a download WorkItem and enqueue it. Playlist entries are expanded here:
 * if preflight returned playlistItems and the user confirmed expansion -> create one entry per item;
 * for un-preflighted playlists -> single entry falling back to engine --yes-playlist.
 */
export function startDownloadBatch(payload: StartDownloadPayload): WorkItem {
  const autoChain = payload.autoChain
    ? resolveDownloadPipeline(
        payload.autoChain.recipeId,
        payload.autoChain.cloudUploadConsent === true,
      )
    : undefined;
  if (
    autoChain &&
    downloadPipelineKey(autoChain) !== payload.autoChain!.configKey
  )
    throw new Error('DOWNLOAD_PIPELINE_CONFIG_CHANGED');
  if (!payload.savePath) throw new Error('savePath is required');
  ensureDirectorySync(payload.savePath);

  const installed = getInstalledEngines();
  if (installed.length === 0) {
    throw new Error('No downloader engine installed');
  }

  const entries: DownloadEntry[] = [];
  for (const input of payload.entries) {
    // Boundary validation: URL is passed as an engine CLI arg (lux has no `--` before positional args), only allow http(s)
    if (!isDownloadableHttpUrl(input.url)) {
      throw new Error(`Invalid download URL: ${String(input.url)}`);
    }
    const routed = routeEngines(input.url, payload.engine, installed);
    const engine = routed[0] || installed[0];
    if (input.expandPlaylist && input.meta?.playlistItems?.length) {
      for (const item of input.meta.playlistItems) {
        if (!isDownloadableHttpUrl(item.url)) {
          throw new Error(`Invalid download URL: ${String(item.url)}`);
        }
        entries.push({
          id: uuidv4(),
          url: item.url,
          engine,
          status: '',
          meta: item.title ? { title: item.title } : undefined,
        });
      }
    } else {
      entries.push({
        id: uuidv4(),
        url: input.url,
        engine,
        status: '',
        meta: input.meta,
        expandPlaylist: input.expandPlaylist,
      });
    }
  }
  if (entries.length === 0) throw new Error('No entries to download');

  // Main process is the primary write point for concurrency: fire-and-forget settings writes from renderer have timing uncertainty (design D6)
  const concurrency = clampConcurrency(payload.concurrency) ?? getConcurrency();
  try {
    const settings = (store.get('settings') || {}) as Record<string, unknown>;
    store.set('settings', {
      ...settings,
      videoDownloadConcurrency: concurrency,
    });
  } catch (error) {
    logMessage(`persist download concurrency failed: ${error}`, 'warning');
  }

  const snapshot: DownloadConfigSnapshot = {
    savePath: payload.savePath,
    quality: payload.quality,
    engine: payload.engine,
    writeSubs: payload.writeSubs !== false,
    concurrency,
    ...(autoChain ? { autoChain } : {}),
  };
  const now = Date.now();
  const item: WorkItem = {
    id: uuidv4(),
    name: payload.name,
    type: 'download',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    downloadEntries: entries,
    configSnapshot: snapshot as unknown as Record<string, unknown>,
    artifacts: [],
  };
  saveWorkItem(item, { durable: true });
  ensureRuntime(item.id).cancelled = false;

  queue.push(...entries.map((e) => ({ workItemId: item.id, entryId: e.id })));
  emitItemChanged(item.id);
  pump();
  return item;
}

/** Resume an interrupted batch: re-enqueue incomplete ('') entries; engines handle breakpoint resume */
export function resumeDownloadBatch(workItemId: string): boolean {
  const item = getWorkItemById(workItemId);
  if (!item || item.type !== 'download') return false;
  const pending = (item.downloadEntries || []).filter((e) => e.status === '');
  if (pending.length === 0) return false;

  const runtime = ensureRuntime(workItemId);
  runtime.cancelled = false;
  saveWorkItem({ ...item, status: 'running', updatedAt: Date.now() });
  const queued = new Set(
    queue.filter((j) => j.workItemId === workItemId).map((j) => j.entryId),
  );
  queue.push(
    ...pending
      .filter((e) => !queued.has(e.id))
      .map((e) => ({ workItemId, entryId: e.id })),
  );
  emitItemChanged(workItemId);
  pump();
  return true;
}

/** Retry a failed entry; updateEngineFirst is handled by the IPC layer beforehand (this function only re-enqueues) */
export function retryDownloadEntry(
  workItemId: string,
  entryId: string,
): boolean {
  const item = getWorkItemById(workItemId);
  if (!item || item.type !== 'download') return false;
  const entry = (item.downloadEntries || []).find((e) => e.id === entryId);
  if (!entry || entry.status === 'loading' || entry.status === 'done') {
    return false;
  }
  ensureRuntime(workItemId).cancelled = false;
  updateEntry(
    workItemId,
    entryId,
    {
      status: '',
      error: undefined,
      progress: 0,
      speed: undefined,
      eta: undefined,
    },
    { deriveItemStatus: true, forceEmit: true },
  );
  const alreadyQueued = queue.some(
    (j) => j.workItemId === workItemId && j.entryId === entryId,
  );
  if (!alreadyQueued) queue.push({ workItemId, entryId });
  const refreshed = getWorkItemById(workItemId);
  if (refreshed && refreshed.status !== 'running') {
    saveWorkItem({ ...refreshed, status: 'running', updatedAt: Date.now() });
  }
  emitItemChanged(workItemId);
  pump();
  return true;
}

/** Cancel a single entry: remove from queue if pending, abort if running; entry ends in error state (retryable) */
export function cancelDownloadEntry(
  workItemId: string,
  entryId: string,
): boolean {
  const entry = getWorkItemById(workItemId)?.downloadEntries?.find(
    (item) => item.id === entryId,
  );
  if (!entry || (entry.status !== '' && entry.status !== 'loading'))
    return false;
  queue = queue.filter(
    (j) => !(j.workItemId === workItemId && j.entryId === entryId),
  );
  const runtime = runtimes.get(workItemId);
  const controller = runtime?.controllers.get(entryId);
  if (controller) {
    controller.abort();
    // Status transition is handled by the cancellation branch in runEntry
    return true;
  }
  updateEntry(
    workItemId,
    entryId,
    { status: 'error', error: CANCELLED_ERROR },
    { deriveItemStatus: true, forceEmit: true },
  );
  emitItemChanged(workItemId);
  return true;
}

/** Cancel entire batch: clear queue + abort running entries; incomplete entries revert to pending, task marked interrupted */
export function cancelDownloadBatch(workItemId: string): boolean {
  const item = getWorkItemById(workItemId);
  if (item && item.type !== 'download') return false;
  const existingRuntime = runtimes.get(workItemId);
  if (!item && !existingRuntime) return false;
  if (
    item &&
    !(item.downloadEntries || []).some(
      (entry) => entry.status === '' || entry.status === 'loading',
    )
  )
    return false;
  queue = queue.filter((j) => j.workItemId !== workItemId);
  const runtime = ensureRuntime(workItemId);
  runtime.cancelled = true;
  runtime.controllers.forEach((controller) => controller.abort());
  // Deletion commits the work item before stopping its outstanding transfers.
  if (!item) return true;

  const entries = (item.downloadEntries || []).map((entry) =>
    entry.status === '' || entry.status === 'loading'
      ? { ...entry, status: '' as const, speed: undefined, eta: undefined }
      : entry,
  );
  saveWorkItem({
    ...getWorkItemById(workItemId)!,
    downloadEntries: entries,
    status: 'interrupted',
    updatedAt: Date.now(),
  });
  emitItemChanged(workItemId);
  return true;
}

function takeNextJob(): QueuedJob | null {
  while (queue.length > 0) {
    const job = queue.shift()!;
    const runtime = runtimes.get(job.workItemId);
    if (runtime?.cancelled) continue;
    const item = getWorkItemById(job.workItemId);
    if (!item || item.type !== 'download') continue;
    const entry = (item.downloadEntries || []).find(
      (e) => e.id === job.entryId,
    );
    if (!entry || entry.status !== '') continue;
    return job;
  }
  return null;
}

function pump(): void {
  const concurrency = getConcurrency();
  while (activeCount < concurrency) {
    const job = takeNextJob();
    if (!job) break;
    activeCount += 1;
    void runEntry(job)
      .catch((error) => {
        logMessage(`Download state update failed: ${error}`, 'error');
      })
      .finally(() => {
        activeCount -= 1;
        lastEmitAt.delete(job.entryId);
        const runtime = runtimes.get(job.workItemId);
        if (
          !runtime?.controllers.size &&
          !queue.some((pending) => pending.workItemId === job.workItemId)
        )
          runtimes.delete(job.workItemId);
        pump();
      });
  }
  emitSummary();
}

async function runEntry(job: QueuedJob): Promise<void> {
  const { workItemId, entryId } = job;
  const item = getWorkItemById(workItemId);
  if (!item || item.type !== 'download') return;
  const entry = (item.downloadEntries || []).find((e) => e.id === entryId);
  if (!entry) return;
  const snapshot = (item.configSnapshot ||
    {}) as unknown as DownloadConfigSnapshot;

  const installed = getInstalledEngines();
  const engineOrder = routeEngines(
    entry.url,
    snapshot.engine || 'auto',
    installed,
  );
  if (engineOrder.length === 0) {
    updateEntry(
      workItemId,
      entryId,
      { status: 'error', error: 'No downloader engine installed' },
      { deriveItemStatus: true, forceEmit: true },
    );
    return;
  }

  const runtime = ensureRuntime(workItemId);
  const controller = new AbortController();
  runtime.controllers.set(entryId, controller);

  const errors: string[] = [];
  let succeeded = false;
  let entryMeta = entry.meta;
  // Generate a temp cookie file matched by entry URL (engine-independent), shared across
  // all engine attempts for this entry (lux metadata backfill + each engine download), cleaned up when done.
  const cookieFilePath = createCookieTempFile(entry.url);
  const hadCookie = Boolean(cookieFilePath);

  try {
    for (let i = 0; i < engineOrder.length; i++) {
      const engine = engineOrder[i];
      const binaryPath = getDownloaderBinaryPath(engine);
      if (!binaryPath) {
        errors.push(`${engine}: not installed`);
        continue;
      }
      const adapter = ADAPTERS[engine];

      updateEntry(
        workItemId,
        entryId,
        {
          status: 'loading',
          engine,
          progress: 0,
          error: undefined,
        },
        { deriveItemStatus: true, forceEmit: true },
      );

      // Backfill metadata for lux entries that skipped preflight: title is used for deterministic -O naming
      // (otherwise batch downloads from the same domain collide and claim the wrong file) and UI display;
      // totalBytes enables progress fallback estimation. Failures do not block (lux uses its own extracted
      // title and claims artifacts via directory diff). Also backfill when a quality tier is specified
      // but stream list is missing (e.g. fallback to lux after yt-dlp preflight) so -f can select a stream.
      const needLuxStreams =
        (snapshot.quality || 'best') !== 'best' &&
        !entry.expandPlaylist &&
        !entryMeta?.luxStreams;
      if (
        engine === 'lux' &&
        (!entryMeta?.title || needLuxStreams) &&
        !controller.signal.aborted
      ) {
        try {
          const meta = await adapter.preflight(binaryPath, {
            url: entry.url,
            cookieFilePath,
          });
          entryMeta = { ...entryMeta, ...meta };
          updateEntry(
            workItemId,
            entryId,
            { meta: entryMeta },
            { forceEmit: true },
          );
        } catch (error) {
          logMessage(
            `lux meta backfill failed (${entry.url}): ${error}`,
            'warning',
          );
        }
      }

      let downloaded = false;
      try {
        const result = await adapter.download(binaryPath, {
          url: entry.url,
          savePath: snapshot.savePath,
          quality: snapshot.quality || 'best',
          expandPlaylist: entry.expandPlaylist,
          // Legacy batch snapshots lack this field; default to enabled (consumed only by yt-dlp adapter)
          writeSubs: snapshot.writeSubs !== false,
          meta: entryMeta,
          cookieFilePath,
          signal: controller.signal,
          onProgress: (p) => {
            updateEntry(workItemId, entryId, {
              progress: p.progress,
              speed: p.speed,
              eta: p.eta,
            });
          },
        });
        downloaded = true;
        if (controller.signal.aborted) throw new Error(CANCELLED_ERROR);

        // Register artifacts: primary path goes to entry, all paths go to artifacts (playlist fallback may yield multiple);
        // also register downloaded subtitles with kind: 'subtitle', deduplicating paths for idempotent retry/resume
        const subtitlePaths = result.subtitlePaths || [];
        const latest = getWorkItemById(workItemId);
        const artifacts = [...(latest?.artifacts || [])];
        if (latest && latest.type === 'download') {
          for (const outputPath of result.outputPaths) {
            if (!artifacts.some((a) => a.path === outputPath)) {
              artifacts.push({ kind: 'video', path: outputPath });
            }
          }
          for (const subtitlePath of subtitlePaths) {
            if (!artifacts.some((a) => a.path === subtitlePath)) {
              artifacts.push({ kind: 'subtitle', path: subtitlePath });
            }
          }
        }
        updateEntry(
          workItemId,
          entryId,
          {
            status: 'done',
            progress: 100,
            speed: undefined,
            eta: undefined,
            outputPath: result.outputPaths[0],
            outputPaths: result.outputPaths,
            subtitlePaths,
          },
          { deriveItemStatus: true, forceEmit: true, durable: true, artifacts },
        );
        succeeded = true;
        try {
          handoffDownloadEntry(workItemId, entryId);
        } catch (error) {
          logMessage(`Download pipeline handoff deferred: ${error}`, 'error');
        }
        break;
      } catch (error) {
        if (isCancelledError(error) || controller.signal.aborted) {
          // Batch cancel: cancelDownloadBatch already reset entry to ''; single-entry cancel: mark CANCELLED
          if (!runtime.cancelled) {
            updateEntry(
              workItemId,
              entryId,
              {
                status: 'error',
                error: CANCELLED_ERROR,
                speed: undefined,
                eta: undefined,
              },
              { deriveItemStatus: true, forceEmit: true },
            );
          }
          runtime.controllers.delete(entryId);
          emitItemChanged(workItemId);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${engine}: ${message}`);
        logMessage(
          `videoDownload entry failed via ${engine} (${entry.url}): ${message}`,
          'warning',
        );
        // A completed transfer must not fall back to another downloader on a disk error.
        if (downloaded) break;
      }
    }
  } finally {
    cleanupCookieTempFile(cookieFilePath);
    runtime.controllers.delete(entryId);
  }

  if (!succeeded) {
    const combined = errors.join(' || ') || 'download failed';
    // Prefix priority: auth failure with cookies is very likely an expired cookie (rather than outdated engine),
    // so MAYBE_COOKIE_EXPIRED takes precedence over MAYBE_OUTDATED.
    let errorValue = combined;
    if (hadCookie && isLikelyAuthError(combined)) {
      errorValue = `MAYBE_COOKIE_EXPIRED::${combined}`;
    } else if (isLikelyOutdatedEngineError(combined)) {
      errorValue = `MAYBE_OUTDATED::${combined}`;
    }
    updateEntry(
      workItemId,
      entryId,
      {
        status: 'error',
        error: errorValue,
        speed: undefined,
        eta: undefined,
      },
      { deriveItemStatus: true, forceEmit: true },
    );
  }
  emitItemChanged(workItemId);
}
