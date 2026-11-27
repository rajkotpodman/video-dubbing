import * as React from 'react';

import { cn } from 'lib/utils';

/**
 * Skeleton placeholder: built on the existing `bg-muted` token + Tailwind `animate-pulse`, with no new dependencies.
 * Used when "loading with no cached data" to render a placeholder isomorphic to the final layout, avoiding "centered spinner + layout jump".
 */
function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('animate-pulse rounded-md bg-muted', className)}
      {...props}
    />
  );
}

export { Skeleton };
