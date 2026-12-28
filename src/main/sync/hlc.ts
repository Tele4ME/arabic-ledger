/**
 * Hybrid Logical Clock. String form `<wall ms hex12>-<counter hex4>-<node>` is fixed-width, so plain string
 * comparison (SQLite ORDER BY, JS <) equals causal order. Never goes backwards, even if the OS clock does.
 */
export interface HlcStore { load(): string | null; save(v: string): void }

export class Hlc {
  private wall = 0; private counter = 0;
  constructor(private node: string, private store: HlcStore, private clock: () => number = Date.now, private maxDriftMs = 24 * 3600_000) {
    const last = store.load();
    if (last) { const p = Hlc.parse(last); this.wall = p.wall; this.counter = p.counter; }
  }
  static parse(s: string) {
    const [w, c, ...n] = s.split('-');
    if (!w || !c || !n.length) throw new Error(`Bad HLC "${s}"`);
    return { wall: parseInt(w, 16), counter: parseInt(c, 16), node: n.join('-') };
  }
  static format(wall: number, counter: number, node: string) { return `${wall.toString(16).padStart(12, '0')}-${counter.toString(16).padStart(4, '0')}-${node}`; }

  /** Local event or send. */
  now(): string {
    const pt = this.clock();
    if (pt > this.wall) { this.wall = pt; this.counter = 0; } else this.counter++;
    return this.persist();
  }
  /** Receive: merge a remote stamp so everything we create afterwards sorts after it. Rejects absurd clocks. */
  observe(remote: string): void {
    const r = Hlc.parse(remote), pt = this.clock();
    if (r.wall - pt > this.maxDriftMs) throw new Error(`Remote HLC is ${Math.round((r.wall - pt) / 3600_000)} h in the future — check that device's clock`);
    const w = Math.max(this.wall, r.wall, pt);
    if (w === this.wall && w === r.wall) this.counter = Math.max(this.counter, r.counter) + 1;
    else if (w === this.wall) this.counter++;
    else if (w === r.wall) this.counter = r.counter + 1;
    else this.counter = 0;
    this.wall = w; this.persist();
  }
  private persist(): string { const v = Hlc.format(this.wall, this.counter, this.node); this.store.save(v); return v; }
}
