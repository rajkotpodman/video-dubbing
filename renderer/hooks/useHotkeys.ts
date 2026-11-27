import { useEffect, useRef } from 'react';

export interface HotkeyBinding {
  /** Key combo: 'mod+s' / 'shift+mod+z' / 'space' / 'arrowup' / '?' / 'escape' / 'mod+enter' */
  combo: string;
  handler: (e: KeyboardEvent) => void;
  /** Whether the binding remains active when focus is in an input/textarea/editable element (default false; recommended for combos with modifiers) */
  allowInInput?: boolean;
  /** Whether to call preventDefault after a match (default true) */
  preventDefault?: boolean;
  allowInOverlay?: boolean;
  allowRepeat?: boolean;
  when?: (e: KeyboardEvent) => boolean;
}

/** Platform adaptation for the mod key: Cmd on macOS, Ctrl elsewhere (also used when rendering ⌘/Ctrl hints in the UI) */
export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' &&
  /mac/i.test(navigator.platform || navigator.userAgent);

export const isEditableTarget = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable ||
    !!el.closest('[contenteditable]:not([contenteditable="false"])')
  );
};

interface ParsedCombo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

const parseCombo = (combo: string): ParsedCombo => {
  const parts = combo.toLowerCase().split('+');
  const key = parts[parts.length - 1];
  return {
    key: key === 'space' ? ' ' : key,
    mod: parts.includes('mod'),
    shift: parts.includes('shift'),
    alt: parts.includes('alt'),
  };
};

const comboMatches = (
  e: KeyboardEvent,
  p: ParsedCombo,
  isMac: boolean,
): boolean => {
  if (e.key.toLowerCase() !== p.key) return false;
  const modPressed = isMac ? e.metaKey : e.ctrlKey;
  const otherMod = isMac ? e.ctrlKey : e.metaKey;
  if (p.mod !== modPressed) return false;
  if (otherMod) return false;
  // For keys like '?' that require shift to type, matching by e.key is enough; skip checking shift
  if (p.key !== '?' && p.shift !== e.shiftKey) return false;
  if (p.alt !== e.altKey) return false;
  return true;
};

/**
 * Register a set of keyboard shortcuts and clean them up automatically on unmount.
 * The binding table is read via a ref on each event so handlers can safely close over the latest state.
 */
export function useHotkeys(bindings: HotkeyBinding[]): void {
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  useEffect(() => {
    const isMac = isMacPlatform();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      for (const binding of bindingsRef.current) {
        if (!comboMatches(e, parseCombo(binding.combo), isMac)) continue;
        if (e.repeat && !binding.allowRepeat) continue;
        if (
          !binding.allowInOverlay &&
          document.querySelector(
            '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"]), [role="listbox"]:not([data-state="closed"])',
          )
        )
          continue;
        if (!binding.allowInInput && isEditableTarget(e.target)) continue;
        // Preserve native activation/navigation on buttons, sliders and media controls.
        if (
          !binding.allowInInput &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          (e.target as HTMLElement | null)?.closest?.(
            'button, a, summary, video, audio, [role="button"], [role="slider"], [role="switch"], [role="checkbox"], [role="combobox"]',
          )
        )
          continue;
        if (binding.when && !binding.when(e)) continue;
        if (binding.preventDefault !== false) e.preventDefault();
        binding.handler(e);
        return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
