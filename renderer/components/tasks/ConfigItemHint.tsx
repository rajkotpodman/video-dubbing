import React from 'react';
import { Info } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';

/**
 * ⓘ hint beside a label: tucks descriptive text into a hover/focus tooltip without taking vertical space.
 * The icon button matches the label height (h-4 = text-xs line height), so its presence never stretches the label row.
 * The button's accessible name is the tooltip text itself, so screen reader users can hear it without hovering.
 *
 * Shared by the toolbar (`InlineConfigBar`) and "More Settings" (`SettingRow`); each uses its own
 * `testId` so e2e tests looking for a hint icon in the toolbar don't match one inside the open panel.
 */
export default function ConfigItemHint({
  text,
  testId = 'config-item-hint',
}: {
  text: string;
  testId?: string;
}) {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={text}
            data-testid={testId}
            className="inline-flex h-4 w-4 flex-none items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Info className="h-3 w-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          className="max-w-[260px] text-xs leading-relaxed"
        >
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
