import { normalizeDigits } from '../../../shared/money';
import type { DB } from '../../db';
import { currentScope } from '../../db/scope';
import { mulDivRound } from '../../../shared/money';
import { bad, badState, notFound, inTx } from '../../services/errors';
import { nextNumber } from '../../util/sequence';
import { today, isIsoDate } from '../../util/dates';
import type { Services } from '../../services';

type Row = Record<string, any>;
const qtyMilli = (v: string | number, what = 'Quantity'): number => {
  const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(normalizeDigits(String(v)));
  if (!m) throw bad(`${what} is invalid: "${v}"`);
  const q = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0') || '0');
  if (q <= 0) throw bad(`${what} must be positive`);
  return q;
};
const money = (v: string | number | undefined, mu: number): number => {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(normalizeDigits(String(v ?? '0')));
  if (!m || (m[2] ?? '').length > mu) throw bad(`Amount is invalid: "${v}"`);
  return Number(m[1]) * 10 ** mu + Number((m[2] ?? '').padEnd(mu, '0') || '0');
};

/**
 * Manufacturing on top of the factory schema: work centers, bills of materials with a cost roll-up, production orders that
 * issue materials, absorb labour and overhead into work-in-progress (account 1107), and finish into stock at actual or standard cost
 * with the difference posted as a production variance. Everything that moves stock or money is one transaction.
 *
 * WIP identity (tested): balance of 1107 = Σ (material issued net of returns + labour + overhead applied) of the released orders.
 */
export class FactoryService {
  private core!: Services;
  constructor(private db: DB) {}
  attach(core: Services): this { this.core = core; return this; }
  private sc() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private mu() { return this.core.settings.base().minorUnits; }
  private acct(key: string) { return this.core.settings.accountId(key); }
  private date(d?: string): string { const v = d ?? today(); if (!isIsoDate(v)) throw bad('Date must be yyyy-mm-dd'); return v; }

  // ───────────── work centers ─────────────
  saveWorkCenter(i: { code: string; nameAr: string; nameEn?: string; labourRate?: string; overheadRate?: string; isActive?: boolean }) {
    const s = this.sc(); const mu = this.mu();
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Code and name are required');
    const lab = money(i.labourRate ?? '0', mu), oh = money(i.overheadRate ?? '0', mu);
    const ex = this.db.prepare('SELECT id FROM work_centers WHERE company_id = ? AND code = ?').get(s.companyId, i.code.trim()) as { id: number } | undefined;
    if (ex) this.db.prepare('UPDATE work_centers SET name_ar=?, name_en=?, labour_rate_minor=?, overhead_rate_minor=?, is_active=? WHERE id=?').run(i.nameAr, i.nameEn ?? null, lab, oh, i.isActive === false ? 0 : 1, ex.id);
    else this.db.prepare('INSERT INTO work_centers(company_id,code,name_ar,name_en,labour_rate_minor,overhead_rate_minor) VALUES (?,?,?,?,?,?)').run(s.companyId, i.code.trim(), i.nameAr, i.nameEn ?? null, lab, oh);
    return this.db.prepare('SELECT * FROM work_centers WHERE company_id = ? AND code = ?').get(s.companyId, i.code.trim()) as Row;
  }
  workCenters() { return this.db.prepare('SELECT * FROM work_centers WHERE company_id = ? ORDER BY code').all(this.sc().companyId) as Row[]; }

  // ───────────── BOMs ─────────────
  /** Creates a BOM; the new one becomes the active BOM of its item (the previous one is retired, never edited — orders already released keep their snapshot). */
  createBom(i: { code: string; itemId: number; nameAr: string; outputQty?: string; notes?: string; components: { itemId: number; qty: string; scrapPct?: number }[]; operations?: { name: string; workCenterId: number; hours: string }[] }) {
    return inTx(this.db, () => {
      const s = this.sc();
      const fg = this.core.inventory.getItem(i.itemId);
      if (!fg.isStock) throw bad(`${fg.nameAr} must be a stock item to be produced`);
      if (!i.components?.length) throw bad('A BOM needs at least one component');
      this.db.prepare('UPDATE boms SET is_active = 0 WHERE company_id = ? AND item_id = ? AND is_active = 1').run(s.companyId, fg.id);
      let id: number;
      try {
        id = (this.db.prepare('INSERT INTO boms(company_id,code,item_id,name_ar,output_qty_milli,notes) VALUES (?,?,?,?,?,?) RETURNING id').get(s.companyId, i.code, fg.id, i.nameAr, i.outputQty ? qtyMilli(i.outputQty, 'Output quantity') : 1000, i.notes ?? '') as { id: number }).id;
      } catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad(`BOM code ${i.code} already exists`); throw e; }
      let n = 1;
      for (const c of i.components) {
        const it = this.core.inventory.getItem(c.itemId);
        if (!it.isStock) throw bad(`${it.nameAr} is not a stock item`);
        const scrap = Math.round((c.scrapPct ?? 0) * 100);
        if (scrap < 0 || scrap > 10000) throw bad('Scrap % must be between 0 and 100');
        try { this.db.prepare('INSERT INTO bom_components(bom_id,line_no,item_id,qty_milli,scrap_bp) VALUES (?,?,?,?,?)').run(id, n++, it.id, qtyMilli(c.qty), scrap); }
        catch (e) { const m = String((e as Error).message); if (m.includes('UNIQUE')) throw bad('Duplicate component'); if (m.includes('own BOM')) throw bad('An item cannot be a component of its own BOM'); throw e; }
      }
      n = 1;
      for (const o of i.operations ?? []) {
        if (!this.db.prepare('SELECT 1 FROM work_centers WHERE id = ? AND company_id = ?').get(o.workCenterId, s.companyId)) throw notFound('Work center');
        this.db.prepare('INSERT INTO bom_operations(bom_id,line_no,name,work_center_id,hours_milli) VALUES (?,?,?,?,?)').run(id, n++, o.name, o.workCenterId, qtyMilli(o.hours, 'Hours'));
      }
      return this.bom(id);
    });
  }
  bom(id: number) {
    const b = this.db.prepare('SELECT b.*, i.name_ar AS item_name FROM boms b JOIN items i ON i.id = b.item_id WHERE b.id = ? AND b.company_id = ?').get(id, this.sc().companyId) as Row | undefined;
    if (!b) throw notFound('BOM');
    const components = this.db.prepare('SELECT c.*, i.name_ar FROM bom_components c JOIN items i ON i.id = c.item_id WHERE bom_id = ? ORDER BY line_no').all(id) as Row[];
    const operations = this.db.prepare('SELECT o.*, w.name_ar AS work_center FROM bom_operations o JOIN work_centers w ON w.id = o.work_center_id WHERE bom_id = ? ORDER BY line_no').all(id) as Row[];
    return { ...b, components, operations, cost: this.rollUp(b, components, operations) } as Row & { cost: ReturnType<FactoryService["rollUp"]> };
  }
  boms() { return this.db.prepare('SELECT b.id, b.code, b.name_ar, b.is_active, b.output_qty_milli, i.name_ar AS item_name FROM boms b JOIN items i ON i.id = b.item_id WHERE b.company_id = ? ORDER BY b.is_active DESC, b.code').all(this.sc().companyId) as Row[]; }
  private unitCost(itemId: number): number {
    const std = (this.db.prepare('SELECT standard_cost_minor AS v FROM items WHERE id = ?').get(itemId) as { v: number }).v;
    return std > 0 ? std : this.core.inventory.avgUnitCost(itemId);
  }
  /** Cost of ONE batch: materials (with scrap allowance) at standard cost, else average cost; labour and overhead at the work centers' current rates. */
  rollUp(b: Row, comps: Row[], ops: Row[]) {
    let material = 0, labour = 0, overhead = 0;
    for (const c of comps) material += mulDivRound(mulDivRound(c.qty_milli, 10000 + c.scrap_bp, 10000), this.unitCost(c.item_id), 1000);
    for (const o of ops) { const w = this.db.prepare('SELECT labour_rate_minor AS l, overhead_rate_minor AS o FROM work_centers WHERE id = ?').get(o.work_center_id) as { l: number; o: number }; labour += mulDivRound(o.hours_milli, w.l, 1000); overhead += mulDivRound(o.hours_milli, w.o, 1000); }
    const total = material + labour + overhead;
    return { materialMinor: material, labourMinor: labour, overheadMinor: overhead, totalMinor: total, unitMinor: mulDivRound(total, 1000, b.output_qty_milli) };
  }
  /** Writes the BOM's rolled-up unit cost into items.standard_cost_minor (used by standard costing and by later roll-ups). */
  setStandardCostFromBom(bomId: number, actor = 'system') {
    const b = this.bom(bomId);
    this.db.prepare('UPDATE items SET standard_cost_minor = ? WHERE id = ?').run(b.cost.unitMinor, b.item_id);
    this.core.audit.append(actor, 'bom.standardCost', 'bom', bomId, { unit: b.cost.unitMinor });
    return { itemId: b.item_id, standardCostMinor: b.cost.unitMinor };
  }

  // ───────────── production orders ─────────────
  createOrder(i: { bomId: number; qty: string; orderDate?: string; dueDate?: string; warehouseId?: number; materialsWarehouseId?: number; costing?: 'actual' | 'standard'; notes?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc();
      const b = this.db.prepare('SELECT * FROM boms WHERE id = ? AND company_id = ?').get(i.bomId, s.companyId) as Row | undefined;
      if (!b) throw notFound('BOM');
      if (!b.is_active) throw badState('This BOM is retired — use the active BOM of the item');
      const wh = i.warehouseId ?? this.core.inventory.defaultWarehouseId();
      const costing = i.costing ?? (this.core.settings.get('mfg_costing') === 'standard' ? 'standard' : 'actual');
      const number = nextNumber(this.db, 'production_order', 'MO');
      const r = this.db.prepare(`INSERT INTO production_orders(number,bom_id,item_id,planned_qty_milli,costing,order_date,due_date,warehouse_id,materials_warehouse_id,notes,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
        .get(number, b.id, b.item_id, qtyMilli(i.qty), costing, this.date(i.orderDate), i.dueDate ?? null, wh, i.materialsWarehouseId ?? wh, i.notes ?? '', actor) as { id: string };
      this.core.audit.append(actor, 'mo.create', 'production_order', r.id, { number });
      return this.order(r.id);
    });
  }
  private orderRow(id: string): Row {
    const o = this.db.prepare('SELECT * FROM production_orders WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!o) throw notFound('Production order');
    return o;
  }
  /** Freezes the BOM into the order (quantities scaled to the planned quantity, standard costs priced now). */
  release(id: string, actor: string) {
    return inTx(this.db, () => {
      const o = this.orderRow(id);
      if (o.status !== 'draft') throw badState(`Order ${o.number} is ${o.status}`);
      const b = this.db.prepare('SELECT * FROM boms WHERE id = ?').get(o.bom_id) as Row;
      let sm = 0, sl = 0, so = 0, n = 1;
      for (const c of this.db.prepare('SELECT * FROM bom_components WHERE bom_id = ? ORDER BY line_no').all(b.id) as Row[]) {
        const q = mulDivRound(mulDivRound(c.qty_milli, o.planned_qty_milli, b.output_qty_milli), 10000 + c.scrap_bp, 10000);
        if (q <= 0) throw bad('Planned quantity is too small for the BOM');
        const uc = this.unitCost(c.item_id);
        this.db.prepare('INSERT INTO production_order_components(order_id,line_no,item_id,std_qty_milli,std_unit_cost_minor) VALUES (?,?,?,?,?)').run(o.id, n++, c.item_id, q, uc);
        sm += mulDivRound(q, uc, 1000);
      }
      n = 1;
      for (const op of this.db.prepare('SELECT * FROM bom_operations WHERE bom_id = ? ORDER BY line_no').all(b.id) as Row[]) {
        const w = this.db.prepare('SELECT * FROM work_centers WHERE id = ?').get(op.work_center_id) as Row;
        const h = mulDivRound(op.hours_milli, o.planned_qty_milli, b.output_qty_milli);
        if (h <= 0) throw bad('Planned quantity is too small for the BOM operations');
        this.db.prepare('INSERT INTO production_order_operations(order_id,line_no,name,work_center_id,std_hours_milli,std_labour_rate_minor,std_overhead_rate_minor) VALUES (?,?,?,?,?,?,?)').run(o.id, n++, op.name, op.work_center_id, h, w.labour_rate_minor, w.overhead_rate_minor);
        sl += mulDivRound(h, w.labour_rate_minor, 1000); so += mulDivRound(h, w.overhead_rate_minor, 1000);
      }
      this.db.prepare(`UPDATE production_orders SET status='released', std_material_minor=?, std_labour_minor=?, std_overhead_minor=? WHERE id=?`).run(sm, sl, so, o.id);
      this.core.audit.append(actor, 'mo.release', 'production_order', o.id, { number: o.number });
      return this.order(o.id);
    });
  }
  /** Issues materials to the order: named lines, or (no lines) everything still missing against the standard. Value at average cost → WIP. */
  issueMaterials(i: { orderId: string; date?: string; lines?: { itemId: number; qty: string }[] }, actor: string) {
    return inTx(this.db, () => {
      const o = this.orderRow(i.orderId);
      if (o.status !== 'released') throw badState(`Order ${o.number} is ${o.status} — release it first`);
      const comps = this.db.prepare('SELECT * FROM production_order_components WHERE order_id = ?').all(o.id) as Row[];
      const todo = i.lines?.length ? i.lines.map((l) => ({ itemId: l.itemId, q: qtyMilli(l.qty) })) : comps.filter((c) => c.std_qty_milli > c.issued_qty_milli).map((c) => ({ itemId: c.item_id, q: c.std_qty_milli - c.issued_qty_milli }));
      if (!todo.length) throw badState('Nothing to issue');
      return this.doIssue(o, comps, todo, this.date(i.date), actor);
    });
  }
  private doIssue(o: Row, comps: Row[], todo: { itemId: number; q: number }[], date: string, actor: string) {
    let total = 0; const out: { itemId: number; qtyMilli: number; valueMinor: number }[] = [];
    for (const t of todo) {
      const c = comps.find((x) => x.item_id === t.itemId);
      if (!c) throw bad('This item is not a component of the order');
      const r = this.core.inventory.issue({ itemId: t.itemId, warehouseId: o.materials_warehouse_id, qtyMilli: t.q, date, kind: 'production_issue' as never, sourceType: 'production_order', sourceId: o.id });
      this.db.prepare('UPDATE production_order_components SET issued_qty_milli = issued_qty_milli + ?, issued_value_minor = issued_value_minor + ? WHERE id = ?').run(t.q, r.valueMinor, c.id);
      c.issued_qty_milli += t.q;
      total += r.valueMinor; out.push({ itemId: t.itemId, qtyMilli: t.q, valueMinor: r.valueMinor });
    }
    const e = total > 0 ? this.core.journal.postNow({ date, description: `Materials to ${o.number}`, sourceType: 'production_issue', sourceId: o.id, lines: [{ accountId: this.acct('acc_wip'), debitMinor: total, creditMinor: 0 }, { accountId: this.acct('acc_inventory'), debitMinor: 0, creditMinor: total }] }, actor) : null;
    for (const l of out) this.db.prepare('INSERT INTO production_material_log(order_id,item_id,log_date,qty_milli,value_minor,journal_entry_id) VALUES (?,?,?,?,?,?)').run(o.id, l.itemId, date, l.qtyMilli, l.valueMinor, e?.id ?? null);
    this.db.prepare('UPDATE production_orders SET actual_material_minor = actual_material_minor + ? WHERE id = ?').run(total, o.id);
    return { orderId: o.id, issued: out, valueMinor: total };
  }
  /** Sends unused material back to stock at the cost it was issued at. */
  returnMaterials(i: { orderId: string; itemId: number; qty: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const o = this.orderRow(i.orderId);
      if (o.status !== 'released') throw badState(`Order ${o.number} is ${o.status}`);
      const c = this.db.prepare('SELECT * FROM production_order_components WHERE order_id = ? AND item_id = ?').get(o.id, i.itemId) as Row | undefined;
      if (!c) throw bad('This item is not a component of the order');
      const q = qtyMilli(i.qty), date = this.date(i.date);
      if (q > c.issued_qty_milli) throw bad('Cannot return more than was issued');
      const value = q === c.issued_qty_milli ? c.issued_value_minor : mulDivRound(c.issued_value_minor, q, c.issued_qty_milli);
      this.core.inventory.receive({ itemId: i.itemId, warehouseId: o.materials_warehouse_id, qtyMilli: q, valueMinor: value, date, kind: 'production_return' as never, sourceType: 'production_order', sourceId: o.id });
      this.db.prepare('UPDATE production_order_components SET issued_qty_milli = issued_qty_milli - ?, issued_value_minor = issued_value_minor - ? WHERE id = ?').run(q, value, c.id);
      this.db.prepare('UPDATE production_orders SET actual_material_minor = actual_material_minor - ? WHERE id = ?').run(value, o.id);
      const e = value > 0 ? this.core.journal.postNow({ date, description: `Materials returned from ${o.number}`, sourceType: 'production_return', sourceId: o.id, lines: [{ accountId: this.acct('acc_inventory'), debitMinor: value, creditMinor: 0 }, { accountId: this.acct('acc_wip'), debitMinor: 0, creditMinor: value }] }, actor) : null;
      this.db.prepare('INSERT INTO production_material_log(order_id,item_id,log_date,qty_milli,value_minor,journal_entry_id) VALUES (?,?,?,?,?,?)').run(o.id, i.itemId, date, -q, -value, e?.id ?? null);
      return this.order(o.id);
    });
  }
  /** Books worked hours: labour and overhead are absorbed into WIP at the work center's rates (the operation's snapshot rate when the hours belong to a planned operation). */
  logLabour(i: { orderId: string; operationId?: number; workCenterId?: number; hours: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const o = this.orderRow(i.orderId);
      if (o.status !== 'released') throw badState(`Order ${o.number} is ${o.status}`);
      const h = qtyMilli(i.hours, 'Hours'), date = this.date(i.date);
      let wc: number, lr: number, orate: number, opId: number | null = null;
      if (i.operationId != null) {
        const op = this.db.prepare('SELECT * FROM production_order_operations WHERE id = ? AND order_id = ?').get(i.operationId, o.id) as Row | undefined;
        if (!op) throw notFound('Operation');
        wc = op.work_center_id; lr = op.std_labour_rate_minor; orate = op.std_overhead_rate_minor; opId = op.id;
        this.db.prepare('UPDATE production_order_operations SET actual_hours_milli = actual_hours_milli + ? WHERE id = ?').run(h, op.id);
      } else {
        const w = this.db.prepare('SELECT * FROM work_centers WHERE id = ? AND company_id = ?').get(i.workCenterId ?? 0, this.sc().companyId) as Row | undefined;
        if (!w) throw bad('Choose an operation or a work center');
        wc = w.id; lr = w.labour_rate_minor; orate = w.overhead_rate_minor;
      }
      const lab = mulDivRound(h, lr, 1000), oh = mulDivRound(h, orate, 1000);
      let entryId: string | null = null;
      if (lab + oh > 0) entryId = this.core.journal.postNow({ date, description: `Labour & overhead — ${o.number}`, sourceType: 'production_labour', sourceId: o.id,
        lines: [{ accountId: this.acct('acc_wip'), debitMinor: lab + oh, creditMinor: 0 }, ...(lab ? [{ accountId: this.acct('acc_labour_applied'), debitMinor: 0, creditMinor: lab }] : []), ...(oh ? [{ accountId: this.acct('acc_overhead_applied'), debitMinor: 0, creditMinor: oh }] : [])] }, actor).id;
      this.db.prepare('INSERT INTO production_labour_log(order_id,operation_id,work_center_id,log_date,hours_milli,labour_minor,overhead_minor,journal_entry_id) VALUES (?,?,?,?,?,?,?,?)').run(o.id, opId, wc, date, h, lab, oh, entryId);
      this.db.prepare('UPDATE production_orders SET actual_labour_minor = actual_labour_minor + ?, actual_overhead_minor = actual_overhead_minor + ? WHERE id = ?').run(lab, oh, o.id);
      return this.order(o.id);
    });
  }
  /**
   * Finishes the order: receives `producedQty` into stock and clears its WIP.
   * actual costing → finished goods valued at everything charged to the order (no variance);
   * standard costing → valued at the standard cost of the produced quantity, the difference goes to the production-variance account.
   * `backflush` first issues the standard material for the produced quantity that has not been issued yet.
   */
  complete(i: { orderId: string; producedQty: string; scrapQty?: string; date?: string; backflush?: boolean; lot?: { batchNo?: string; expiry?: string } }, actor: string) {
    return inTx(this.db, () => {
      let o = this.orderRow(i.orderId);
      if (o.status !== 'released') throw badState(`Order ${o.number} is ${o.status}`);
      const produced = qtyMilli(i.producedQty, 'Produced quantity'), scrap = i.scrapQty ? qtyMilli(i.scrapQty, 'Scrap quantity') : 0, date = this.date(i.date);
      if (i.backflush) {
        const comps = this.db.prepare('SELECT * FROM production_order_components WHERE order_id = ?').all(o.id) as Row[];
        const todo = comps.map((c) => ({ itemId: c.item_id, q: mulDivRound(c.std_qty_milli, produced, o.planned_qty_milli) - c.issued_qty_milli })).filter((t) => t.q > 0);
        if (todo.length) this.doIssue(o, comps, todo, date, actor);
        o = this.orderRow(o.id);
      }
      const actual = o.actual_material_minor + o.actual_labour_minor + o.actual_overhead_minor;
      const stdTotal = o.std_material_minor + o.std_labour_minor + o.std_overhead_minor;
      const fg = o.costing === 'standard' ? mulDivRound(stdTotal, produced, o.planned_qty_milli) : actual;
      const variance = actual - fg;
      this.core.inventory.receive({ itemId: o.item_id, warehouseId: o.warehouse_id, qtyMilli: produced, valueMinor: fg, date, kind: 'production_receipt' as never, sourceType: 'production_order', sourceId: o.id, lot: i.lot });
      const lines: { accountId: number; debitMinor: number; creditMinor: number }[] = [];
      if (fg > 0) lines.push({ accountId: this.acct('acc_inventory'), debitMinor: fg, creditMinor: 0 });
      if (variance > 0) lines.push({ accountId: this.acct('acc_mfg_variance'), debitMinor: variance, creditMinor: 0 });
      if (variance < 0) lines.push({ accountId: this.acct('acc_mfg_variance'), debitMinor: 0, creditMinor: -variance });
      if (actual > 0) lines.push({ accountId: this.acct('acc_wip'), debitMinor: 0, creditMinor: actual });
      const e = lines.length ? this.core.journal.postNow({ date, description: `Completion of ${o.number}`, sourceType: 'production_completion', sourceId: o.id, lines }, actor) : null;
      this.db.prepare(`UPDATE production_orders SET status='completed', produced_qty_milli=?, scrap_qty_milli=?, fg_value_minor=?, variance_minor=?, completion_entry_id=?, completed_at=? WHERE id=?`)
        .run(produced, scrap, fg, variance, e?.id ?? null, new Date().toISOString(), o.id);
      this.core.audit.append(actor, 'mo.complete', 'production_order', o.id, { produced, fg, variance });
      return this.order(o.id);
    });
  }
  /** Cancels a draft, or a released order that holds no cost (return the materials first; labour that was booked cannot be undone). */
  cancel(i: { orderId: string; reason?: string }, actor: string) {
    return inTx(this.db, () => {
      const o = this.orderRow(i.orderId);
      if (o.status === 'released') {
        const open = this.db.prepare('SELECT COALESCE(SUM(issued_qty_milli),0) AS q FROM production_order_components WHERE order_id = ?').get(o.id) as { q: number };
        if (open.q > 0) throw badState('Return the issued materials before cancelling');
        if (o.actual_labour_minor + o.actual_overhead_minor > 0 || this.db.prepare('SELECT 1 FROM production_labour_log WHERE order_id = ?').get(o.id)) throw badState('Labour was already booked — complete the order instead');
      } else if (o.status !== 'draft') throw badState(`Order ${o.number} is ${o.status}`);
      this.db.prepare(`UPDATE production_orders SET status='cancelled', notes = notes || ? WHERE id = ?`).run(i.reason ? ` [cancelled: ${i.reason}]` : '', o.id);
      this.core.audit.append(actor, 'mo.cancel', 'production_order', o.id);
      return this.order(o.id);
    });
  }

  // ───────────── queries & variances ─────────────
  orders(status?: string) {
    const s = this.sc();
    return this.db.prepare(`SELECT o.id, o.number, o.status, o.costing, o.order_date, o.due_date, o.planned_qty_milli, o.produced_qty_milli, o.actual_material_minor + o.actual_labour_minor + o.actual_overhead_minor AS actual_minor, o.variance_minor, i.name_ar AS item_name
      FROM production_orders o JOIN items i ON i.id = o.item_id WHERE o.company_id = ? AND o.branch_id = ? AND (? IS NULL OR o.status = ?) ORDER BY o.number DESC LIMIT 300`).all(s.companyId, s.branchId, status ?? null, status ?? null) as Row[];
  }
  order(id: string) {
    const o = this.orderRow(id);
    const components = this.db.prepare('SELECT c.*, i.name_ar FROM production_order_components c JOIN items i ON i.id = c.item_id WHERE order_id = ? ORDER BY line_no').all(id) as Row[];
    const operations = this.db.prepare('SELECT p.*, w.name_ar AS work_center FROM production_order_operations p JOIN work_centers w ON w.id = p.work_center_id WHERE order_id = ? ORDER BY line_no').all(id) as Row[];
    return { ...o, item_name: (this.db.prepare('SELECT name_ar FROM items WHERE id = ?').get(o.item_id) as { name_ar: string }).name_ar, components, operations, variances: o.status === 'draft' ? null : this.variances(o, components, operations) };
  }
  /**
   * Standard vs actual, scaled to what was produced (or to the plan while still running):
   * material usage (quantity) and price, labour/overhead efficiency (hours) and rate, plus the yield (produced ÷ planned).
   * Positive = unfavourable (spent more than the standard allows).
   */
  private variances(o: Row, comps: Row[], ops: Row[]) {
    const basis = o.status === 'completed' ? o.produced_qty_milli : o.planned_qty_milli;
    const k = (v: number) => mulDivRound(v, basis, o.planned_qty_milli);
    let usageQty = 0, usageValue = 0, priceValue = 0;
    const materials = comps.map((c) => {
      const stdQty = k(c.std_qty_milli), stdVal = mulDivRound(stdQty, c.std_unit_cost_minor, 1000);
      const qtyVar = c.issued_qty_milli - stdQty;
      const usage = mulDivRound(qtyVar, c.std_unit_cost_minor, 1000);                     // extra quantity at standard price
      const price = c.issued_value_minor - mulDivRound(c.issued_qty_milli, c.std_unit_cost_minor, 1000);   // price paid vs standard on what was actually used
      usageQty += qtyVar; usageValue += usage; priceValue += price;
      return { itemId: c.item_id, name: c.name_ar, stdQtyMilli: stdQty, actualQtyMilli: c.issued_qty_milli, stdValueMinor: stdVal, actualValueMinor: c.issued_value_minor, usageVarianceMinor: usage, priceVarianceMinor: price };
    });
    let stdHours = 0, actHours = 0, effVar = 0, rateVar = 0;
    for (const p of ops) {
      const sh = k(p.std_hours_milli); stdHours += sh; actHours += p.actual_hours_milli;
      effVar += mulDivRound(p.actual_hours_milli - sh, p.std_labour_rate_minor + p.std_overhead_rate_minor, 1000);
    }
    const labLog = this.db.prepare('SELECT COALESCE(SUM(labour_minor + overhead_minor),0) AS v FROM production_labour_log WHERE order_id = ?').get(o.id) as { v: number };
    const planned = ops.reduce((a, p) => a + mulDivRound(p.actual_hours_milli, p.std_labour_rate_minor + p.std_overhead_rate_minor, 1000), 0);
    rateVar = labLog.v - planned;                                                          // unplanned work and rate differences
    const stdTotal = k(o.std_material_minor + o.std_labour_minor + o.std_overhead_minor), actualTotal = o.actual_material_minor + o.actual_labour_minor + o.actual_overhead_minor;
    return {
      basisQtyMilli: basis, yieldBp: o.status === 'completed' ? mulDivRound(o.produced_qty_milli, 10000, o.planned_qty_milli) : null,
      stdTotalMinor: stdTotal, actualTotalMinor: actualTotal, totalVarianceMinor: actualTotal - stdTotal,
      materialUsageVarianceMinor: usageValue, materialPriceVarianceMinor: priceValue, materialQtyVarianceMilli: usageQty,
      stdHoursMilli: stdHours, actualHoursMilli: actHours, efficiencyVarianceMinor: effVar, labourRateVarianceMinor: rateVar, materials
    };
  }
  /** Work in progress: cost accumulated on every released order. Its total equals the balance of the WIP account. */
  wipReport() {
    const rows = this.db.prepare(`SELECT o.id, o.number, i.name_ar AS item_name, o.planned_qty_milli, o.actual_material_minor AS material, o.actual_labour_minor AS labour, o.actual_overhead_minor AS overhead FROM production_orders o JOIN items i ON i.id = o.item_id
      WHERE o.company_id = ? AND o.branch_id = ? AND o.status = 'released' ORDER BY o.number`).all(this.sc().companyId, this.sc().branchId) as Row[];
    const orders = rows.map((r) => ({ ...r, totalMinor: r.material + r.labour + r.overhead }));
    return { orders, totalMinor: orders.reduce((a, r) => a + r.totalMinor, 0) };
  }
  /** Period summary for completed orders: standard vs actual by item. */
  varianceReport(from: string, to: string) {
    return this.db.prepare(`SELECT i.name_ar AS item_name, COUNT(*) AS orders, SUM(o.produced_qty_milli) AS produced_milli, SUM(o.fg_value_minor) AS fg_value_minor, SUM(o.variance_minor) AS variance_minor
      FROM production_orders o JOIN items i ON i.id = o.item_id WHERE o.company_id = ? AND o.branch_id = ? AND o.status = 'completed' AND substr(o.completed_at,1,10) BETWEEN ? AND ? GROUP BY o.item_id ORDER BY ABS(SUM(o.variance_minor)) DESC`)
      .all(this.sc().companyId, this.sc().branchId, from, to) as Row[];
  }
}
