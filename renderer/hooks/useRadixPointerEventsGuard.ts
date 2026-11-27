import { useEffect } from 'react';

// Whether any Radix overlay that locks body is currently open:
// - Modal dialogs: [role="dialog"|"alertdialog"][data-state="open"]
// - Popper-based overlays (DropdownMenu/Select/Popover, etc.): [data-radix-popper-content-wrapper]
const hasOpenRadixOverlay = (): boolean =>
  !!document.querySelector(
    '[data-state="open"][role="dialog"],' +
      '[data-state="open"][role="alertdialog"],' +
      '[data-radix-popper-content-wrapper]',
  );

/**
 * Fallback fix for a known Radix issue: when opening a Dialog from a DropdownMenu (or rapidly toggling overlays),
 * the `pointer-events: none` lock on body may not be restored after closing, leaving the entire page unclickable until refresh.
 *
 * Without modifying the component library: globally observe changes to body's style / child nodes (overlay portals mount under body) at the app layer,
 * and clear `pointer-events: none` when no overlay is actually open yet the style remains on body.
 * It will not clear it prematurely while an overlay is open (background interaction should remain locked then).
 */
export function useRadixPointerEventsGuard(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const body = document.body;

    const restoreIfStuck = () => {
      if (body.style.pointerEvents !== 'none') return;
      if (hasOpenRadixOverlay()) return; // Overlay still open; keep locked
      body.style.pointerEvents = '';
    };

    // Defer to the next animation frame so Radix finishes its DOM updates before checking, avoiding open/close timing races
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(restoreIfStuck);
    };

    const observer = new MutationObserver(schedule);
    observer.observe(body, {
      attributes: true,
      attributeFilter: ['style'],
      childList: true,
    });

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, []);
}
