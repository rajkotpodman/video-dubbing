import React from 'react';
import { cn } from 'lib/utils';

/**
 * Unified icon container to the left of card/section titles.
 * Consolidates the previous inconsistency between "bare icon + mr-2 (unconstrained 24px)" and "icon container".
 * Uses a neutral background (bg-muted) by default; semantic colors (e.g. destructive for danger zones) can be overridden via className.
 */
export function IconChip({
  icon: Icon,
  className,
  iconClassName,
}: {
  icon: React.ComponentType<{ className?: string }>;
  className?: string;
  iconClassName?: string;
}) {
  return (
    <span
      className={cn(
        'flex h-7 w-7 items-center justify-center rounded-md bg-muted text-muted-foreground',
        className,
      )}
    >
      <Icon className={cn('h-4 w-4', iconClassName)} />
    </span>
  );
}

export default IconChip;
