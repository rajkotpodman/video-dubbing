import { useCallback } from 'react';
import { useTranslation } from 'next-i18next';
import { toast } from 'sonner';

/**
 * Unified interaction for destructive actions: execute immediately + 5-second undo toast (Linear/Notion pattern).
 *
 * Callers should snapshot the previous state and apply the change first, then invoke this function to provide an undo entry point:
 *
 *   const confirmOrUndo = useConfirmOrUndo();
 *   const prev = files;
 *   setFiles([]);
 *   confirmOrUndo(t('listCleared'), () => setFiles(prev));
 */
export function useConfirmOrUndo() {
  const { t } = useTranslation('common');

  return useCallback(
    (message: string, undo: () => void) => {
      toast(message, {
        action: {
          label: t('undo'),
          onClick: undo,
        },
        duration: 5000,
      });
    },
    [t],
  );
}
