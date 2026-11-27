import React from 'react';
import { HelpCircle } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { cn } from 'lib/utils';

/**
 * Focusable help hint icon.
 * Replaces the previous pattern of wrapping a bare HelpCircle directly in TooltipTrigger — which wasn't a button
 * and was unreachable by keyboard and screen readers. Uses a real button with an aria-label instead.
 * Requires a TooltipProvider ancestor.
 */
export function HelpHint({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={text}
          className={cn(
            'inline-flex rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            className,
          )}
        >
          <HelpCircle className="h-4 w-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        <p className="max-w-[260px]">{text}</p>
      </TooltipContent>
    </Tooltip>
  );
}

export default HelpHint;
