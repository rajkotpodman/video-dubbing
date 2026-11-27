import React from 'react';
import { cn } from 'lib/utils';

interface SectionHeaderProps {
  /** Left icon placed in a primary-tinted rounded container for consistent header styling across Resource Center tabs */
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  /** Right-side action slot (buttons, switches, dropdowns, etc.) */
  actions?: React.ReactNode;
  className?: string;
}

/**
 * Unified section header for Resource Center tabs: icon container + title + description + right-side actions.
 * Consolidates the previous per-tab headers to avoid visual inconsistency.
 */
const SectionHeader: React.FC<SectionHeaderProps> = ({
  icon: Icon,
  title,
  description,
  actions,
  className,
}) => (
  <div className={cn('flex items-start justify-between gap-3', className)}>
    <div className="flex min-w-0 items-start gap-3">
      {Icon && (
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Icon className="h-5 w-5" />
        </div>
      )}
      <div className="min-w-0">
        <h2 className="text-lg font-semibold leading-tight">{title}</h2>
        {description && (
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        )}
      </div>
    </div>
    {actions && (
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {actions}
      </div>
    )}
  </div>
);

export default SectionHeader;
