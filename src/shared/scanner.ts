/**
 * Keyboard-wedge barcode scanners "type" the code very fast and finish with Enter (some with Tab). A person cannot type 8 characters
 * with < 50 ms between them, so a burst of fast keys ending in Enter/Tab is a scan, and anything slower is ordinary typing.
 * Pure and clock-injected so it is tested without a browser.
 */
export interface ScanOptions { minLength: number; maxGapMs: number }
export class ScanDetector {
  private buf = ''; private last = 0; private fast = true;
  constructor(private o: ScanOptions = { minLength: 4, maxGapMs: 50 }) {}
  /** Feed every keydown. Returns the scanned code when this key completes a scan, else null. */
  key(key: string, t: number): string | null {
    if (key === 'Enter' || key === 'Tab') {
      const code = this.buf, ok = this.fast && code.length >= this.o.minLength;
      this.reset();
      return ok ? code : null;
    }
    if (key.length !== 1) return null;                         // Shift, arrows, F-keys… do not break a burst
    if (this.buf && t - this.last > this.o.maxGapMs) this.reset();   // a pause: whatever came before was a person typing
    if (this.buf) this.fast = this.fast && t - this.last <= this.o.maxGapMs;
    this.buf += key; this.last = t;
    return null;
  }
  /** Characters of the burst typed so far (lets the UI remove them from a focused text box once a scan completes). */
  get pending(): string { return this.buf; }
  reset(): void { this.buf = ''; this.fast = true; this.last = 0; }
}
