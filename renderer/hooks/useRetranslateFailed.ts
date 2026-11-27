/**
 * Batch re-translation for failed subtitles: calls main process retranslateSubtitles (same translation pipeline as normal tasks),
 * supports progress display and cancellation; after completion/cancellation, performs one-shot backfill by id+timestamp (single undo command).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'next-i18next';
import { Subtitle } from './useSubtitles';

export interface RetranslateControl {
  running: boolean;
  cancelling: boolean;
  done: number;
  total: number;
  start: () => void;
  cancel: () => void;
}

interface UseRetranslateFailedOptions {
  documentKey?: string;
  projectId?: string;
  /** Read the latest subtitle array (avoids using a stale snapshot after async completion) */
  getSubtitles: () => Subtitle[];
  getFailedTranslationIndices: () => number[];
  /** One-shot backfill application (internally generates a single undo command) */
  updateSubtitles: (subtitles: Subtitle[]) => void;
  sourceLanguage?: string;
  targetLanguage?: string;
  proofreadDataFile?: string;
}

export function useRetranslateFailed({
  documentKey,
  projectId,
  getSubtitles,
  getFailedTranslationIndices,
  updateSubtitles,
  sourceLanguage,
  targetLanguage,
  proofreadDataFile,
}: UseRetranslateFailedOptions): RetranslateControl {
  const { t } = useTranslation('home');
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const batchIdRef = useRef<string | null>(null);
  const contextKey = JSON.stringify([
    documentKey,
    projectId,
    sourceLanguage,
    targetLanguage,
  ]);
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  useEffect(() => {
    setRunning(false);
    setCancelling(false);
    setDone(0);
    setTotal(0);
    return () => {
      const batchId = batchIdRef.current;
      batchIdRef.current = null;
      if (batchId)
        void window.ipc
          .invoke('cancelProofreadBatch', { batchId })
          .catch(() => {});
    };
  }, [contextKey]);

  // Latest dependency refs to keep start/cancel references stable
  const latestRef = useRef({
    projectId,
    getSubtitles,
    getFailedTranslationIndices,
    updateSubtitles,
    sourceLanguage,
    targetLanguage,
    proofreadDataFile,
  });
  latestRef.current = {
    projectId,
    getSubtitles,
    getFailedTranslationIndices,
    updateSubtitles,
    sourceLanguage,
    targetLanguage,
    proofreadDataFile,
  };

  // Progress events (filtered by batchId)
  useEffect(() => {
    const cleanup = window.ipc.on(
      'retranslateProgress',
      (data: {
        batchId?: string;
        done?: number;
        total?: number;
        fallback?: { fromName: string; toName: string };
      }) => {
        if (!batchIdRef.current || data?.batchId !== batchIdRef.current) return;
        if (typeof data.done === 'number') setDone(data.done);
        if (typeof data.total === 'number') setTotal(data.total);
        if (data.fallback) {
          toast.info(
            t('retranslateProviderFallback', {
              from: data.fallback.fromName,
              to: data.fallback.toName,
            }),
          );
        }
      },
    );
    return cleanup;
  }, [t]);

  const start = useCallback(async () => {
    if (batchIdRef.current) return;
    const {
      getSubtitles: getSubs,
      getFailedTranslationIndices: getFailed,
      sourceLanguage: from,
      targetLanguage: to,
      projectId: contextProjectId,
      proofreadDataFile: sidecarFile,
    } = latestRef.current;

    const current = getSubs();
    const requestContext = contextRef.current;
    const failedIndices = getFailed();
    if (failedIndices.length === 0) return;

    const payload = failedIndices
      .map((i) => current[i])
      .filter(Boolean)
      .map((row) => ({
        id: row.id,
        startEndTime: row.startEndTime,
        content: (row.sourceContent || '').split('\n'),
      }));

    const batchId = `retranslate-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const snapshots = new Map(
      failedIndices.map((index) => [index, JSON.stringify(current[index])]),
    );
    const structure = JSON.stringify(
      current.map((row) => [row.id, row.startEndTime]),
    );
    const isCurrent = () =>
      batchIdRef.current === batchId && contextRef.current === requestContext;
    batchIdRef.current = batchId;
    setRunning(true);
    setCancelling(false);
    setDone(0);
    setTotal(payload.length);

    try {
      const result = await window.ipc.invoke('retranslateSubtitles', {
        projectId: contextProjectId,
        subtitles: payload,
        sourceLanguage: from,
        targetLanguage: to,
        batchId,
        proofreadDataFile: sidecarFile,
      });
      if (!isCurrent()) return;

      if (!result?.success && result?.error === 'NO_DEFAULT_PROVIDER') {
        toast.error(t('retranslateNoProvider'));
        return;
      }

      const results: Array<{
        id: string;
        startEndTime: string;
        targetContent: string;
      }> = result?.data || [];

      if (!result?.success && results.length === 0) {
        toast.error(result?.error || t('retranslateFailed'));
        return;
      }

      // Backfill by id+timestamp; skip if the user modified the structure or timestamp alignment during execution
      const resultMap = new Map<string, string>();
      results.forEach((r) => {
        if (r.targetContent && r.targetContent.trim()) {
          resultMap.set(`${r.id}|${r.startEndTime}`, r.targetContent);
        }
      });

      let applied = 0;
      if (resultMap.size > 0) {
        const latest = latestRef.current.getSubtitles();
        if (
          JSON.stringify(latest.map((row) => [row.id, row.startEndTime])) !==
          structure
        )
          return;
        const next = latest.map((row, index) => {
          const hit = resultMap.get(`${row.id}|${row.startEndTime}`);
          // Only backfill rows that are still empty/failed to avoid overwriting user edits made during re-translation
          if (
            hit &&
            snapshots.get(index) === JSON.stringify(row) &&
            (row.translationStatus === 'failed' ||
              !row.targetContent ||
              !row.targetContent.trim() ||
              /^\[Translation failed:/.test(row.targetContent.trim()))
          ) {
            applied += 1;
            return {
              ...row,
              targetContent: hit,
              translationStatus: 'success' as const,
              translationError: undefined,
            };
          }
          return row;
        });
        if (applied > 0) {
          latestRef.current.updateSubtitles(next);
        }
      }

      if (result?.cancelled) {
        toast.info(
          t('retranslateCancelledPartial', { count: applied }) ||
            `Cancelled, backfilled ${applied} item(s)`,
        );
      } else if (applied > 0) {
        toast.success(
          t('retranslateDone', { count: applied }) ||
            `Re-translation completed, backfilled ${applied} item(s)`,
        );
      } else {
        toast.warning(t('retranslateNoResult'));
      }
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Retranslate error:', error);
      toast.error(t('retranslateFailed'));
    } finally {
      if (isCurrent()) {
        setRunning(false);
        setCancelling(false);
        batchIdRef.current = null;
      }
    }
  }, [t]);

  const cancel = useCallback(async () => {
    if (!batchIdRef.current) return;
    setCancelling(true);
    try {
      await window.ipc.invoke('cancelProofreadBatch', {
        batchId: batchIdRef.current,
      });
    } catch (error) {
      console.error('Cancel retranslate error:', error);
    }
  }, []);

  return { running, cancelling, done, total, start, cancel };
}
