import React from 'react';
import { FormItem, FormLabel } from '@/components/ui/form';
import ConfigItemHint from '@/components/tasks/ConfigItemHint';
import { cn } from 'lib/utils';

interface SettingRowProps {
  label: React.ReactNode;
  /** Long description: tucked into the info (i) tooltip next to the label so it takes no layout space. */
  hint?: string;
  /** Small badge or adornment next to the label (e.g., runtime readiness status, path info trigger). */
  adornment?: React.ReactNode;
  /** Place the control below the label instead of on the right: for full-width controls like sliders, text inputs, and naming templates. */
  stacked?: boolean;
  /** Only applies when `stacked` is true: content at the right end of the label row, such as the slider's current value. */
  trailing?: React.ReactNode;
  className?: string;
  testId?: string;
  /** The control itself; callers should wrap it in `FormControl` so the label associates with it. */
  children: React.ReactNode;
}

/**
 * One setting per row: label (with optional info icon) on the left, control on the right.
 * Because the panel is only 420px wide, the old "label on top, control in the middle, description at the bottom"
 * layout took three lines per item and required constant scrolling; a single-row layout makes the first few groups
 * on the Common tab fit above the fold even at the minimum window size. Must be used inside `FormField`'s `render`.
 */
export default function SettingRow({
  label,
  hint,
  adornment,
  stacked = false,
  trailing,
  className,
  testId,
  children,
}: SettingRowProps) {
  const heading = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      <FormLabel className="min-w-0 text-[13px] font-normal leading-snug">
        {label}
      </FormLabel>
      {adornment}
      {hint && <ConfigItemHint text={hint} testId="setting-hint" />}
    </div>
  );

  return (
    <FormItem className={cn('space-y-0', className)} data-testid={testId}>
      {stacked ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            {heading}
            {trailing}
          </div>
          {children}
        </div>
      ) : (
        <div className="flex min-h-8 items-center justify-between gap-3">
          {heading}
          <div className="flex-none">{children}</div>
        </div>
      )}
    </FormItem>
  );
}
