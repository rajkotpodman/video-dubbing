import React, { useEffect, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { ExternalLink, Info, ShieldAlert } from 'lucide-react';
import { cn, openUrl } from 'lib/utils';
import { LEGACY_CPU_PACK_URL, canUseLegacyCpuPack } from 'lib/legacyCpuPack';
import type { CpuAdvisory } from '../../../types/cpuAdvisory';

interface Notice {
  key: string;
  /** warn = warning about potential crash; info = status note already handled */
  tone: 'warn' | 'info';
  title: string;
  description: string;
  /** Additional explanation (workaround using the legacy compatibility pack) */
  extra?: string;
  action?: { label: string; url: string };
}

/** Custom acceleration pack path currently configured by the user; treat as unset if unreadable. */
async function readCustomAddonPath(): Promise<string | null> {
  try {
    const path = await window.ipc.invoke('get-custom-addon-path');
    return typeof path === 'string' && path ? path : null;
  } catch {
    return null;
  }
}

/**
 * CPU instruction set advisory: the built-in speech recognition precompiled
 * acceleration pack requires instruction sets such as AVX2 and will crash on
 * load or transcription if missing. Shown only when explicitly missing or when
 * the x64 build runs under ARM translation; stays silent when undetectable
 * (unknown). Informational only and does not block any operation.
 *
 * Windows / Linux machines lacking AVX2 but still having AVX have an
 * experimental workaround: the legacy CPU compatibility pack. Download and
 * import instructions are on its release page; only a link is placed here.
 * Once the user imports a custom acceleration pack, this notice turns into a
 * status note instead of prompting to download.
 */
const CpuAdvisoryNotice: React.FC<{ className?: string }> = ({ className }) => {
  const { t } = useTranslation('common');
  const [state, setState] = useState<{
    advisory: CpuAdvisory;
    customAddonPath: string | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      window.ipc.invoke('get-cpu-advisory') as Promise<CpuAdvisory | null>,
      readCustomAddonPath(),
    ])
      .then(([advisory, customAddonPath]) => {
        if (!cancelled && advisory) setState({ advisory, customAddonPath });
      })
      .catch(() => {
        // Treat as unavailable if unreadable: this is only an advisory and does not affect usage
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // When the adjacent "Custom acceleration pack" file is selected or cleared, the GPU card broadcasts this event: refresh accordingly so stale notices do not remain
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void readCustomAddonPath().then((customAddonPath) => {
        if (cancelled) return;
        setState((prev) => (prev ? { ...prev, customAddonPath } : prev));
      });
    };
    window.addEventListener('gpu-settings-changed', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('gpu-settings-changed', refresh);
    };
  }, []);

  if (!state) return null;
  const { advisory, customAddonPath } = state;

  const notices: Notice[] = [];
  if (advisory.missing.length > 0) {
    const features = advisory.missing
      .map((feature) => feature.toUpperCase())
      .join(', ');
    const legacyPack = canUseLegacyCpuPack(advisory);
    if (legacyPack && customAddonPath) {
      notices.push({
        key: 'missing',
        tone: 'info',
        title: t('cpuAdvisory.missing.customAddon.title'),
        description: t('cpuAdvisory.missing.customAddon.description', {
          features,
        }),
      });
    } else {
      notices.push({
        key: 'missing',
        tone: 'warn',
        title: t('cpuAdvisory.missing.title'),
        description: t('cpuAdvisory.missing.description', { features }),
        ...(legacyPack
          ? {
              extra: t('cpuAdvisory.missing.legacyPack.description'),
              action: {
                label: t('cpuAdvisory.missing.legacyPack.action'),
                url: LEGACY_CPU_PACK_URL,
              },
            }
          : {}),
      });
    }
  }
  if (advisory.translated) {
    notices.push({
      key: 'translated',
      tone: 'warn',
      title: t('cpuAdvisory.translated.title'),
      description: t(
        advisory.platform === 'darwin'
          ? 'cpuAdvisory.translated.descriptionMac'
          : 'cpuAdvisory.translated.descriptionOther',
      ),
    });
  }
  if (notices.length === 0) return null;

  return (
    <div data-testid="cpu-advisory" className={cn('space-y-2', className)}>
      {notices.map((notice) => {
        const info = notice.tone === 'info';
        const Icon = info ? Info : ShieldAlert;
        const action = notice.action;
        return (
          <div
            key={notice.key}
            role="note"
            className={cn(
              'flex items-start gap-2 rounded-md border p-3',
              info
                ? 'border-border bg-muted/50'
                : 'border-amber-500/40 bg-amber-500/5',
            )}
          >
            <Icon
              className={cn(
                'mt-0.5 h-4 w-4 shrink-0',
                info ? 'text-muted-foreground' : 'text-amber-600',
              )}
            />
            <div className="space-y-1">
              <p className="text-sm font-medium">{notice.title}</p>
              <p className="text-xs text-muted-foreground">
                {notice.description}
              </p>
              {notice.extra && (
                <p className="text-xs text-muted-foreground">{notice.extra}</p>
              )}
              {action && (
                <button
                  type="button"
                  onClick={() => openUrl(action.url)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer"
                >
                  <ExternalLink className="h-3 w-3" />
                  {action.label}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default CpuAdvisoryNotice;
