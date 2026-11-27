import React from 'react';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Skeleton placeholder matching `WorkItemList` row layout while loading projects (home / recent-tasks),
 * avoiding a flash of empty state before the list appears. Presentational only, aria-hidden.
 */
export default function WorkItemRowsSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="rounded-lg border divide-y" aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5">
          <Skeleton className="h-2 w-2 flex-shrink-0 rounded-full" />
          <Skeleton className="h-4 w-1/3 min-w-0 flex-1" />
          <Skeleton className="hidden h-4 w-16 flex-shrink-0 sm:block" />
          <Skeleton className="h-4 w-12 flex-shrink-0" />
          <Skeleton className="hidden h-4 w-16 flex-shrink-0 md:block" />
          <Skeleton className="h-4 w-10 flex-shrink-0" />
        </div>
      ))}
    </div>
  );
}
