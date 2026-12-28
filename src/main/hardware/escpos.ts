/** The few ESC/POS bytes the application needs. Receipts themselves are printed as HTML (correct Arabic shaping); ESC/POS is only for the drawer pulse and a cut. */
export const ESC = 0x1b, GS = 0x1d;

/** ESC p m t1 t2 — pulse pin `m` (0 = pin 2, 1 = pin 5) for t1×2 ms on, t2×2 ms off. 50 ms / 500 ms suits most cash drawers. */
export function drawerKick(pin: 0 | 1 = 0, onMs = 50, offMs = 500): Buffer {
  const u = (ms: number) => Math.max(1, Math.min(255, Math.round(ms / 2)));
  return Buffer.from([ESC, 0x70, pin, u(onMs), u(offMs)]);
}
export const initPrinter = (): Buffer => Buffer.from([ESC, 0x40]);
/** GS V 66 n — feed to the cut position and make a partial cut. */
export const partialCut = (feed = 3): Buffer => Buffer.from([GS, 0x56, 66, feed]);
