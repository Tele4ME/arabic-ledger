import { useEffect, useRef } from 'react';
import { ScanDetector } from '../shared/scanner';

/** Removes the characters a scanner typed into the focused text box (they are not part of what the person was typing). */
function stripTyped(code: string): void {
  const el = document.activeElement;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || !el.value.endsWith(code)) return;
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;       // React tracks the value: go through the native setter
  set?.call(el, el.value.slice(0, -code.length));
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Keyboard-wedge barcode scanner support for a screen: `onScan(code)` fires for a fast burst of keys ending in Enter, wherever the focus is. */
export function useBarcodeScanner(onScan: (code: string) => void, opts: { enabled?: boolean; minLength?: number; maxGapMs?: number } = {}): void {
  const cb = useRef(onScan); cb.current = onScan;
  const { enabled = true, minLength = 4, maxGapMs = 50 } = opts;
  useEffect(() => {
    if (!enabled) return;
    const det = new ScanDetector({ minLength, maxGapMs });
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const code = det.key(e.key, e.timeStamp);
      if (code) { e.preventDefault(); e.stopPropagation(); stripTyped(code); cb.current(code); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled, minLength, maxGapMs]);
}
