/**
 * "Engines and models" right column: Overview panel (Default floor view)——local/Concept card of two types of sources in the cloud
 * + ready state + Recommended starting path. and dubbing services page TtsOverviewPanel isomorphism,
 * Unify three configuration pages (engine/Translate/sound) landing line.
 */
import React from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { ArrowRight, Check, Cloud, HardDrive } from 'lucide-react';
import { cn } from 'lib/utils';
import type { LocalEngineView } from 'lib/engineViews';

function ReadyDot({ ready }: { ready: boolean }) {
  return (
    <span
      className={cn(
        'h-2 w-2 shrink-0 rounded-full',
        ready ? 'bg-success' : 'bg-muted-foreground/40',
      )}
    />
  );
}

export interface EngineOverviewProps {
  /** Local engine readiness number (tone === 'ready') */
  localReadyCount: number;
  localTotal: number;
  /** Number of configured instances in the cloud */
  cloudConfiguredCount: number;
  cloudTotal: number;
  /** builtin Is there already a model available? (Recommended starting path 1 of ready state) */
  builtinReady: boolean;
  /** First configured cloud entry viewId (If none, it is the first cloud entry, used to jump) */
  firstCloudViewId: string | null;
  anyCloudConfigured: boolean;
  onOpenView: (viewId: string) => void;
}

export default function EngineOverviewPanel({
  localReadyCount,
  localTotal,
  cloudConfiguredCount,
  cloudTotal,
  builtinReady,
  firstCloudViewId,
  anyCloudConfigured,
  onOpenView,
}: EngineOverviewProps) {
  const { t } = useTranslation('resources');

  const cards = [
    {
      key: 'local',
      icon: <HardDrive className="h-4 w-4" />,
      title: t('engines.groups.local'),
      desc: t('engines.overview.localDesc'),
      ready: localReadyCount > 0,
      stat: t('engines.overview.statLocalReady', {
        ready: localReadyCount,
        total: localTotal,
      }),
      action: t('engines.overview.viewLocal'),
      onGo: () => onOpenView('builtin'),
    },
    {
      key: 'cloud',
      icon: <Cloud className="h-4 w-4" />,
      title: t('engines.groups.cloud'),
      desc: t('engines.overview.cloudDesc'),
      ready: cloudConfiguredCount > 0,
      stat: t('engines.overview.statCloudConfigured', {
        configured: cloudConfiguredCount,
        total: cloudTotal,
      }),
      action: t('engines.overview.viewCloud'),
      onGo: firstCloudViewId ? () => onOpenView(firstCloudViewId) : undefined,
    },
  ];

  const paths = [
    {
      key: 'builtin',
      title: t('engines.overview.pathBuiltinTitle'),
      desc: t('engines.overview.pathBuiltinDesc'),
      action: t('engines.overview.pathBuiltinAction'),
      ready: builtinReady,
      onGo: () => onOpenView('builtin'),
    },
    {
      key: 'cloud',
      title: t('engines.overview.pathCloudTitle'),
      desc: t('engines.overview.pathCloudDesc'),
      action: t('engines.overview.pathCloudAction'),
      ready: anyCloudConfigured,
      onGo: firstCloudViewId ? () => onOpenView(firstCloudViewId) : undefined,
    },
  ];

  return (
    <div className="space-y-4">
      <div className="rounded-lg bg-primary/5 p-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('engines.overview.intro')}
        </p>
      </div>

      {/* Two types of sources concept card */}
      <div className="grid gap-3 md:grid-cols-2">
        {cards.map((card) => (
          <div
            key={card.key}
            className="flex flex-col gap-2 rounded-lg bg-card p-4"
          >
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                {card.icon}
              </span>
              <p className="min-w-0 flex-1 truncate text-[13px] font-semibold">
                {card.title}
              </p>
            </div>
            <p className="flex-1 text-xs leading-relaxed text-muted-foreground">
              {card.desc}
            </p>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ReadyDot ready={card.ready} />
              {card.stat}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              disabled={!card.onGo}
              onClick={card.onGo}
            >
              {card.action}
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>

      {/* Recommended starting path */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          {t('engines.overview.quickStart')}
        </p>
        <div className="divide-y rounded-lg bg-card">
          {paths.map((path, i) => (
            <div key={path.key} className="flex items-center gap-3 px-3 py-2.5">
              <span className="tnum flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
                {i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px]">{path.title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {path.desc}
                </p>
              </div>
              {path.ready ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-success hover:text-success"
                  onClick={path.onGo}
                >
                  <Check className="h-3.5 w-3.5" />
                  {t('engines.overview.ready')}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={!path.onGo}
                  onClick={path.onGo}
                >
                  {path.action}
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
