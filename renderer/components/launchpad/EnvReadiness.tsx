import React from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { cn } from 'lib/utils';
import { Check } from 'lucide-react';

export interface EnvRow {
  key: string;
  label: string;
  ready: boolean;
  /** Value text when ready (e.g. engine name / configured count) */
  value: string;
  /** Trailing action text (Manage / Configure) */
  action: string;
  href: string;
}

/**
 * Launchpad right-column "Environment Readiness": aggregates scattered status
 * across Model / GPU / Translation / Dubbing into a persistent gauge, with direct
 * entry links for unconfigured items (part of the unified onboarding flow).
 */
export default function EnvReadiness({
  title,
  readyBadge,
  rows,
  className,
}: {
  title: string;
  readyBadge: string | null;
  rows: EnvRow[];
  className?: string;
}) {
  return (
    <Panel className={className}>
      <PanelHeader
        title={title}
        actions={
          readyBadge ? (
            <Badge className="border-transparent bg-success/10 text-success">
              <Check className="h-3 w-3" />
              {readyBadge}
            </Badge>
          ) : null
        }
      />
      <div className="py-1">
        {rows.map((row) => (
          <Link
            key={row.key}
            href={row.href}
            className="group flex h-[34px] items-center gap-2 px-3 text-[12.5px] transition-colors hover:bg-accent/60"
          >
            <span className="w-16 flex-none text-muted-foreground">
              {row.label}
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
              <span
                className={cn(
                  'h-[7px] w-[7px] flex-none rounded-full',
                  row.ready
                    ? 'bg-success shadow-[0_0_0_3px_hsl(var(--success)/0.15)]'
                    : 'bg-faint/50',
                )}
              />
              <span className="truncate">{row.value}</span>
            </span>
            <span className="flex flex-none items-center gap-0.5 text-[11.5px] text-primary opacity-80 transition-opacity group-hover:opacity-100">
              {row.action}
              <ChevronRight className="h-3 w-3" />
            </span>
          </Link>
        ))}
      </div>
    </Panel>
  );
}
