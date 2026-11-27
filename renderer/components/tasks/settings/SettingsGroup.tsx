import React from 'react';
import { cn } from 'lib/utils';

/**
 * A group of settings in "More Settings": title + divider + a column of setting items.
 * Replaces the previous tiny all-caps subheadings: groups are the primary navigation on this page, so titles need to be legible.
 */
export default function SettingsGroup({
  title,
  testId,
  className,
  children,
}: {
  title: string;
  testId?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section data-testid={testId} className={cn('space-y-3', className)}>
      <h3 className="border-b pb-1.5 text-xs font-semibold text-foreground">
        {title}
      </h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}
