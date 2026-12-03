import { useEffect, useRef } from 'react';
import { useTranslation } from 'next-i18next';
import { toast } from 'sonner';
import type { PreviousRunNotice } from '../../../types/diagnostics';
import { suppressedBackendLabel } from '../settings/gpu/gpuUtils';

/** The toast includes an "Export diagnostics bundle" button; give the user enough time to see and click it. */
const NOTICE_DURATION_MS = 30000;

/** Description of backends automatically disabled due to this crash; returns an empty string if none were disabled. */
function suppressedLine(
  notice: PreviousRunNotice,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const list = notice.suppressed ?? [];
  if (list.length === 0) return '';
  if (list.some((item) => item.scope === 'family')) {
    return t('diagnostics.previousRun.suppressedFamily');
  }
  const backends = Array.from(
    new Set(list.map((item) => suppressedBackendLabel(item.key))),
  ).join(t('diagnostics.previousRun.listSeparator'));
  return t('diagnostics.previousRun.suppressedBackends', { backends });
}

/**
 * When the previous run terminated abnormally and the main process found crash
 * evidence, show a one-time toast guiding the user to export a diagnostics
 * bundle. When there is no evidence (force kill, installer shutdown, power
 * loss), the main process provides no notice and nothing is shown here.
 *
 * Pull-based: actively requests from the main process on mount to avoid
 * missing pushes if the main process is ready before the window. Immediately
 * notifies the main process as "shown" once retrieved so page reloads or
 * language switches do not trigger it again.
 */
export function PreviousRunNoticeToast() {
  const { t } = useTranslation('common');
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const ipc = window.ipc;
    if (!ipc) return;

    let cancelled = false;
    ipc
      .invoke('crash:previous-run-notice')
      .then((notice: PreviousRunNotice | null) => {
        // In dev mode the component mounts twice: the cancelled mount must not consume the notice
        if (cancelled || !notice) return;
        const detail = [notice.label, notice.faultModule]
          .filter(Boolean)
          .join(' · ');
        const translate = tRef.current;
        const base = detail
          ? translate('diagnostics.previousRun.descriptionDetail', { detail })
          : translate('diagnostics.previousRun.description');
        const extra = suppressedLine(notice, translate);
        toast.warning(translate('diagnostics.previousRun.title'), {
          description: extra ? `${base}\n${extra}` : base,
          // Render line breaks when an extra "disabled backends" line is present
          ...(extra
            ? { classNames: { description: 'whitespace-pre-line' } }
            : {}),
          duration: NOTICE_DURATION_MS,
          action: {
            label: translate('diagnostics.previousRun.action'),
            onClick: () =>
              window.dispatchEvent(new CustomEvent('app-open-diagnostics')),
          },
        });
        return ipc.invoke('crash:dismiss-previous-run-notice');
      })
      .catch(() => {
        // Failing to fetch the notice does not affect normal usage
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}
