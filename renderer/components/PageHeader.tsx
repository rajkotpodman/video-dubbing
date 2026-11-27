import React from 'react';
import { cn } from 'lib/utils';

/**
 * Unified hub page header: title + optional description + optional right-side actions.
 * Work pages (task page / proofreading editor) with the "Back + context title + action group" layout do not use this component.
 */
export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-4', className)}>
      <div className="space-y-0.5 min-w-0">
        <h1 className="text-lg font-semibold leading-tight tracking-tight">
          {title}
        </h1>
        {description ? (
          <p className="text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}

export default PageHeader;
