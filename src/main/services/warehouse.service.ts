import type { DB } from '../db';
import { currentScope } from '../db/scope';
import { mulDivRound, parseMoney, toDecimalString } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService } from './journal.service';
import { InventoryService, type Lot, type StockArgs, type StockHooks } from './inventory.service';
import { InvoicesService, type DocLinks } from './invoices.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';

interface Layer { id: number; item_id: number; warehouse_id: number; batch_no: string; serial_no: string; expiry_date: string | null; received_date: string; qty_milli: number; value_minor: number }
export interface Piece { batchNo: string; serialNo: string; expiry: string | null; receivedDate: string; qtyMilli: number; valueMinor: number }
type ItemT = ReturnType<InventoryService['getItem']>;
const insufficient = (item: ItemT, why = '') => new LedgerError('LEDGER_INSUFFICIENT_STOCK', `Insufficient stock for ${item.nameAr} (${item.sku})${why}`);

/**
 * Warehouse management on top of the stock primitives.
 *  - Layers (batch / serial / expiry and FIFO cost) and bins hang off InventoryService.receive/issue through StockHooks, so invoices, POS, stocktake and returns all use them unchanged.
 *  - GRN and delivery notes move stock before the invoice exists; the invoice then bills them (DocLinks) instead of moving stock a second time.
 *  - Stocktake sheets and in-transit transfers are documents with their own numbers.
 */
export class WarehouseService implements StockHooks, DocLinks {
  constructor(private db: DB, private settings: SettingsService, private audit: AuditService, private journal: JournalService, private inventory: InventoryService, private invoices: InvoicesService) {
    inventory.hooks = this; invoices.links = this;
  }
  private cid() { return currentScope().companyId; }
  private mu() { return this.settings.base().minorUnits; }
  private needsLayers(i: ItemT) { return i.isStock && (i.tracking !== 'none' || i.costMethod === 'fifo'); }
  private qty(v: string, what = 'quantity') { let q: number; try { q = parseMoney(v, 3); } catch { throw bad(`Invalid ${what}`); } if (q <= 0) throw bad(`${what[0]!.toUpperCase()}${what.slice(1)} must be positive`); return q; }
  private ensureAccount(settingKey: string, code: string, ar: string, en: string, type: 'asset' | 'liability' | 'expense', parent: string): number {
    const cid = this.cid(); const find = (c: string) => (this.db.prepare('SELECT id FROM accounts WHERE code = ? AND company_id = ?').get(c, cid) as { id: number } | undefined)?.id;
    const cur = this.settings.get(settingKey); if (cur) { const id = find(cur); if (id) return id; }
    const id = find(code) ?? Number(this.db.prepare('INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES (?,?,?,?,?,1)').run(code, ar, en, type, find(parent) ?? null).lastInsertRowid);
    this.settings.set(settingKey, code); return id;
  }
  grniAccountId() { return this.ensureAccount('acc_grni', '2108', 'بضاعة مستلمة لم تُفوتر', 'Goods received not invoiced', 'liability', '21'); }

  // ───────────── item tracking ─────────────
  /** Turns batch/serial/expiry/FIFO on for an item. Stock already on hand becomes an OPENING layer per warehouse (at the current average cost) so nothing is orphaned. */
  configureItem(itemId: number, c: { tracking: 'none' | 'batch' | 'serial'; trackExpiry?: boolean; costMethod?: 'avg' | 'fifo' }, actor = 'system') {
    return inTx(this.db, () => {
      const item = this.inventory.getItem(itemId);
      if (!item.isStock) throw bad('Only stock items can be tracked');
      const live = (this.db.prepare('SELECT COUNT(*) AS n FROM stock_layers WHERE item_id = ? AND qty_milli > 0').get(itemId) as { n: number }).n;
      const wasLayered = this.needsLayers(item);
      this.db.prepare('UPDATE items SET tracking = ?, track_expiry = ?, cost_method = ? WHERE id = ?').run(c.tracking, c.trackExpiry ? 1 : 0, c.costMethod ?? 'avg', itemId);
      const now = this.inventory.getItem(itemId);
      if (this.needsLayers(now) && !wasLayered && live === 0) {
        const avg = this.inventory.avgUnitCost(itemId);
        for (const lv of this.db.prepare('SELECT warehouse_id, qty_milli FROM stock_levels WHERE item_id = ? AND qty_milli > 0').all(itemId) as { warehouse_id: number; qty_milli: number }[]) {
          if (now.tracking === 'serial') {
            if (lv.qty_milli % 1000) throw bad('Serial-tracked items need whole units on hand');
            const units = lv.qty_milli / 1000;
            for (let n = 1; n <= units; n++) this.db.prepare(`INSERT INTO stock_layers(item_id,warehouse_id,batch_no,serial_no,received_date,orig_qty_milli,qty_milli,value_minor,source_type) VALUES (?,?,?,?,?,?,?,?,'opening')`)
              .run(itemId, lv.warehouse_id, 'OPENING', `OPENING-${lv.warehouse_id}-${n}`, '1900-01-01', 1000, 1000, mulDivRound(avg, 1000, 1000));
          } else this.db.prepare(`INSERT INTO stock_layers(item_id,warehouse_id,batch_no,received_date,orig_qty_milli,qty_milli,value_minor,source_type) VALUES (?,?,'OPENING','1900-01-01',?,?,?,'opening')`)
            .run(itemId, lv.warehouse_id, lv.qty_milli, lv.qty_milli, mulDivRound(avg, lv.qty_milli, 1000));
        }
      }
      this.audit.append(actor, 'item.tracking', 'item', itemId, c);
      return this.inventory.getItem(itemId);
    });
  }
  /** Layers with stock left; expired / expiring soon flagged. */
  layers(f: { itemId?: number; warehouseId?: number; asOf?: string; withinDays?: number } = {}) {
    const asOf = f.asOf ?? new Date().toISOString().slice(0, 10);
    const horizon = f.withinDays != null ? new Date(Date.parse(asOf) + f.withinDays * 86400000).toISOString().slice(0, 10) : null;
    const rows = this.db.prepare(`SELECT l.*, i.sku, i.name_ar FROM stock_layers l JOIN items i ON i.id = l.item_id WHERE l.company_id = ? AND l.qty_milli > 0 AND (? IS NULL OR l.item_id = ?) AND (? IS NULL OR l.warehouse_id = ?) ORDER BY COALESCE(l.expiry_date,'9999'), l.received_date, l.id LIMIT 2000`)
      .all(this.cid(), f.itemId ?? null, f.itemId ?? null, f.warehouseId ?? null, f.warehouseId ?? null) as (Layer & { sku: string; name_ar: string })[];
    return rows.map((r) => ({ id: r.id, itemId: r.item_id, sku: r.sku, nameAr: r.name_ar, warehouseId: r.warehouse_id, batchNo: r.batch_no, serialNo: r.serial_no, expiry: r.expiry_date, receivedDate: r.received_date, qtyMilli: r.qty_milli, valueMinor: r.value_minor,
      expired: !!r.expiry_date && r.expiry_date < asOf, expiringSoon: !!r.expiry_date && r.expiry_date >= asOf && !!horizon && r.expiry_date <= horizon }))
      .filter((r) => horizon == null || r.expired || r.expiringSoon);
  }
  /** Stock of one item per batch (sum of layers). */
  batches(itemId: number, warehouseId?: number) {
    const m = new Map<string, { batchNo: string; expiry: string | null; qtyMilli: number; valueMinor: number }>();
    for (const l of this.layers({ itemId, warehouseId })) { const k = l.batchNo; const c = m.get(k) ?? { batchNo: k, expiry: l.expiry, qtyMilli: 0, valueMinor: 0 }; c.qtyMilli += l.qtyMilli; c.valueMinor += l.valueMinor; m.set(k, c); }
    return [...m.values()];
  }

  // ───────────── StockHooks ─────────────
  onReceive(a: StockArgs & { valueMinor: number }): void {
    const item = this.inventory.getItem(a.itemId);
    if (!item.isStock) return;
    if (a.kind === 'reversal' && a.sourceType?.startsWith('void:')) { if (this.restore(a.sourceType.slice(5), a.sourceId ?? '', a.itemId, a.warehouseId)) return; }
    if (a.lot?.binId != null) this.binAdd(a.itemId, a.lot.binId, a.warehouseId, a.qtyMilli);
    if (!this.needsLayers(item)) return;
    if (item.tracking === 'serial') {
      const sn = a.lot?.serialNos ?? [];
      if (a.qtyMilli % 1000 || sn.length !== a.qtyMilli / 1000 || new Set(sn).size !== sn.length || sn.some((x) => !x.trim()))
        throw bad(`${item.sku}: ${a.qtyMilli / 1000} unit(s) received — enter exactly that many different serial numbers`);
      const per = mulDivRound(a.valueMinor, 1000, a.qtyMilli); let left = a.valueMinor;
      sn.forEach((s, i) => {
        if (this.db.prepare('SELECT 1 FROM stock_layers WHERE item_id = ? AND serial_no = ? AND qty_milli > 0').get(a.itemId, s.trim())) throw bad(`Serial number ${s} is already in stock`);
        const v = i === sn.length - 1 ? left : per; left -= v;
        this.db.prepare('INSERT INTO stock_layers(item_id,warehouse_id,batch_no,serial_no,expiry_date,received_date,orig_qty_milli,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(a.itemId, a.warehouseId, a.lot?.batchNo ?? '', s.trim(), a.lot?.expiry ?? null, a.date, 1000, 1000, v, a.sourceType ?? null, a.sourceId ?? null);
      });
      return;
    }
    let batch = a.lot?.batchNo?.trim() ?? '';
    if (item.tracking === 'batch' && !batch) batch = `AUTO-${a.date.replaceAll('-', '')}`;
    if (item.trackExpiry && !a.lot?.expiry && item.tracking !== 'none' && a.kind !== 'sale_return') throw bad(`${item.sku}: an expiry date is required`);
    const expiry = a.lot?.expiry ?? null;
    if (expiry && !isIsoDate(expiry)) throw bad('Invalid expiry date');
    if (batch) { const ex = this.db.prepare('SELECT expiry_date FROM stock_layers WHERE item_id = ? AND batch_no = ? AND expiry_date IS NOT NULL LIMIT 1').get(a.itemId, batch) as { expiry_date: string } | undefined; if (ex && expiry && ex.expiry_date !== expiry) throw bad(`Batch ${batch} already exists with expiry ${ex.expiry_date}`); }
    this.db.prepare('INSERT INTO stock_layers(item_id,warehouse_id,batch_no,expiry_date,received_date,orig_qty_milli,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(a.itemId, a.warehouseId, batch, expiry, a.date, a.qtyMilli, a.qtyMilli, a.valueMinor, a.sourceType ?? null, a.sourceId ?? null);
  }

  onIssue(a: StockArgs & { valueMinor?: number }): { valueMinor?: number } {
    const item = this.inventory.getItem(a.itemId);
    if (!item.isStock) return {};
    this.binTake(a.itemId, a.warehouseId, a.qtyMilli, a.lot?.binId);
    if (!this.needsLayers(item)) return {};
    // voiding a purchase: take back exactly the layers it created
    if (a.kind === 'reversal' && a.sourceType?.startsWith('void:') && a.sourceId) {
      const own = this.db.prepare('SELECT * FROM stock_layers WHERE item_id = ? AND warehouse_id = ? AND source_type = ? AND source_id = ? AND qty_milli > 0').all(a.itemId, a.warehouseId, a.sourceType.slice(5), a.sourceId) as Layer[];
      let need = a.qtyMilli, value = 0;
      for (const l of own) { if (need <= 0) break; const t = Math.min(l.qty_milli, need); const v = t === l.qty_milli ? l.value_minor : mulDivRound(l.value_minor, t, l.qty_milli); this.takeFrom(l, t, v); need -= t; value += v; }
      if (need > 0) throw insufficient(item, ' — part of the received goods has already been sold');
      return { valueMinor: item.costMethod === 'fifo' ? value : undefined };
    }
    const pieces = this.take(item, a.warehouseId, a.qtyMilli, a.lot, a.date, a.kind, a.sourceType, a.sourceId);
    return { valueMinor: item.costMethod === 'fifo' ? pieces.reduce((s, p) => s + p.valueMinor, 0) : undefined };
  }
  onTransfer(a: { itemId: number; fromWarehouseId: number; toWarehouseId: number; qtyMilli: number; date: string }): void {
    const item = this.inventory.getItem(a.itemId);
    this.binTake(a.itemId, a.fromWarehouseId, a.qtyMilli);
    if (this.needsLayers(item)) this.attach(a.itemId, a.toWarehouseId, this.detach(a.itemId, a.fromWarehouseId, a.qtyMilli, a.date));
  }

  /** Picks layers: explicit batch / serials first, otherwise FEFO (expiry-tracked) or FIFO; expired stock is never picked for a sale. */
  private take(item: ItemT, warehouseId: number, qtyMilli: number, lot: Lot | undefined, date: string, kind: string, sourceType?: string, sourceId?: string): Piece[] {
    const all = this.db.prepare('SELECT * FROM stock_layers WHERE item_id = ? AND warehouse_id = ? AND qty_milli > 0 ORDER BY COALESCE(expiry_date, \'9999-12-31\'), received_date, id').all(item.id, warehouseId) as Layer[];
    const fifoOnly = !item.trackExpiry; if (fifoOnly) all.sort((x, y) => (x.received_date === y.received_date ? x.id - y.id : x.received_date < y.received_date ? -1 : 1));
    const sale = kind === 'sale';
    let cand = all;
    if (lot?.serialNos?.length) { cand = all.filter((l) => lot.serialNos!.includes(l.serial_no)); if (cand.length !== lot.serialNos.length) throw bad(`${item.sku}: a chosen serial number is not in stock here`); }
    else if (lot?.batchNo) { cand = all.filter((l) => l.batch_no === lot.batchNo); if (!cand.length) throw insufficient(item, ` — batch ${lot.batchNo} not found here`); }
    const explicit = !!(lot?.serialNos?.length || lot?.batchNo);
    if (sale) { const ok = cand.filter((l) => !l.expiry_date || l.expiry_date >= date); if (explicit && ok.length < cand.length) throw bad(`${item.sku}: the chosen ${lot?.serialNos?.length ? 'serial' : 'batch'} is expired`); cand = ok; }
    const total = cand.reduce((s, l) => s + l.qty_milli, 0);
    if (total < qtyMilli) throw insufficient(item, sale && all.length && total < all.reduce((s, l) => s + l.qty_milli, 0) ? ' — the rest is expired' : '');
    if (item.tracking === 'serial' && qtyMilli % 1000) throw bad(`${item.sku}: serial-tracked items are issued in whole units`);
    const out: Piece[] = []; let need = qtyMilli;
    for (const l of cand) {
      if (need <= 0) break;
      const t = Math.min(l.qty_milli, need); const v = t === l.qty_milli ? l.value_minor : mulDivRound(l.value_minor, t, l.qty_milli);
      this.takeFrom(l, t, v); need -= t;
      out.push({ batchNo: l.batch_no, serialNo: l.serial_no, expiry: l.expiry_date, receivedDate: l.received_date, qtyMilli: t, valueMinor: v });
      if (sourceType && sourceId) this.db.prepare('INSERT INTO layer_allocations(source_type,source_id,item_id,warehouse_id,layer_id,qty_milli,value_minor) VALUES (?,?,?,?,?,?,?)').run(sourceType, sourceId, item.id, warehouseId, l.id, t, v);
    }
    return out;
  }
  private takeFrom(l: Layer, qty: number, value: number) { this.db.prepare('UPDATE stock_layers SET qty_milli = qty_milli - ?, value_minor = value_minor - ? WHERE id = ?').run(qty, value, l.id); }
  private restore(sourceType: string, sourceId: string, itemId: number, warehouseId: number): boolean {
    const al = this.db.prepare('SELECT * FROM layer_allocations WHERE source_type = ? AND source_id = ? AND item_id = ? AND warehouse_id = ?').all(sourceType, sourceId, itemId, warehouseId) as { id: number; layer_id: number; qty_milli: number; value_minor: number }[];
    if (!al.length) return false;
    for (const x of al) { this.db.prepare('UPDATE stock_layers SET qty_milli = qty_milli + ?, value_minor = value_minor + ? WHERE id = ?').run(x.qty_milli, x.value_minor, x.layer_id); this.db.prepare('DELETE FROM layer_allocations WHERE id = ?').run(x.id); }
    return true;
  }
  /** Takes layers out of a warehouse and returns them as pieces (for a transfer in transit). */
  detach(itemId: number, warehouseId: number, qtyMilli: number, date: string, lot?: Lot): Piece[] { return this.take(this.inventory.getItem(itemId), warehouseId, qtyMilli, lot, date, 'transfer_out'); }
  attach(itemId: number, warehouseId: number, pieces: Piece[]) {
    for (const p of pieces) this.db.prepare('INSERT INTO stock_layers(item_id,warehouse_id,batch_no,serial_no,expiry_date,received_date,orig_qty_milli,qty_milli,value_minor,source_type) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(itemId, warehouseId, p.batchNo, p.serialNo, p.expiry, p.receivedDate, p.qtyMilli, p.qtyMilli, p.valueMinor, 'transfer');
  }

  // ───────────── bins ─────────────
  createBin(i: { warehouseId: number; code: string; name?: string }) {
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(i.code ?? '')) throw bad('Bin code: letters, digits and . _ - (max 20)');
    if (!this.db.prepare('SELECT 1 FROM warehouses WHERE id = ?').get(i.warehouseId)) throw notFound('Warehouse');
    try { return Number(this.db.prepare('INSERT INTO warehouse_bins(company_id,warehouse_id,code,name) VALUES (?,?,?,?)').run(this.cid(), i.warehouseId, i.code, i.name ?? '').lastInsertRowid); }
    catch (e) { if (/UNIQUE/.test((e as Error).message)) throw bad(`Bin ${i.code} already exists in this warehouse`); throw e; }
  }
  listBins(warehouseId?: number) {
    return (this.db.prepare(`SELECT b.id, b.warehouse_id, b.code, b.name, b.is_active, COALESCE((SELECT SUM(qty_milli) FROM bin_stock s WHERE s.bin_id = b.id),0) AS qty FROM warehouse_bins b WHERE b.company_id = ? AND (? IS NULL OR b.warehouse_id = ?) ORDER BY b.warehouse_id, b.code`).all(this.cid(), warehouseId ?? null, warehouseId ?? null) as Record<string, any>[])
      .map((r) => ({ id: r.id, warehouseId: r.warehouse_id, code: r.code, name: r.name, isActive: !!r.is_active, totalQtyMilli: r.qty }));
  }
  binContents(binId: number) {
    return (this.db.prepare('SELECT s.item_id, s.qty_milli, i.sku, i.name_ar FROM bin_stock s JOIN items i ON i.id = s.item_id WHERE s.bin_id = ? AND s.qty_milli > 0 ORDER BY i.sku').all(binId) as { item_id: number; qty_milli: number; sku: string; name_ar: string }[])
      .map((r) => ({ itemId: r.item_id, sku: r.sku, nameAr: r.name_ar, qtyMilli: r.qty_milli }));
  }
  private bin(id: number, warehouseId: number) {
    const b = this.db.prepare('SELECT warehouse_id, is_active FROM warehouse_bins WHERE id = ? AND company_id = ?').get(id, this.cid()) as { warehouse_id: number; is_active: number } | undefined;
    if (!b) throw notFound(`Bin ${id}`); if (b.warehouse_id !== warehouseId) throw bad('That bin belongs to another warehouse'); if (!b.is_active) throw badState('The bin is inactive');
  }
  private binAdd(itemId: number, binId: number, warehouseId: number, qty: number) {
    this.bin(binId, warehouseId);
    this.db.prepare('INSERT INTO bin_stock(item_id,bin_id,qty_milli) VALUES (?,?,?) ON CONFLICT(item_id,bin_id) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli').run(itemId, binId, qty);
  }
  /** Stock that sits in no bin is "unassigned"; an issue without a bin takes unassigned stock first, then the fullest bins. */
  private binTake(itemId: number, warehouseId: number, qty: number, binId?: number) {
    if (binId != null) {
      this.bin(binId, warehouseId);
      const cur = (this.db.prepare('SELECT qty_milli FROM bin_stock WHERE item_id = ? AND bin_id = ?').get(itemId, binId) as { qty_milli: number } | undefined)?.qty_milli ?? 0;
      if (cur < qty) throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', `Not enough of the item in bin ${binId}`);
      this.db.prepare('UPDATE bin_stock SET qty_milli = qty_milli - ? WHERE item_id = ? AND bin_id = ?').run(qty, itemId, binId); return;
    }
    const bins = this.db.prepare('SELECT s.bin_id, s.qty_milli FROM bin_stock s JOIN warehouse_bins b ON b.id = s.bin_id WHERE s.item_id = ? AND b.warehouse_id = ? AND s.qty_milli > 0 ORDER BY s.qty_milli DESC').all(itemId, warehouseId) as { bin_id: number; qty_milli: number }[];
    if (!bins.length) return;
    const level = this.inventory.levelOf(itemId, warehouseId); const unassigned = level - bins.reduce((s, b) => s + b.qty_milli, 0);
    let need = qty - Math.max(0, unassigned);
    for (const b of bins) { if (need <= 0) break; const t = Math.min(b.qty_milli, need); this.db.prepare('UPDATE bin_stock SET qty_milli = qty_milli - ? WHERE item_id = ? AND bin_id = ?').run(t, itemId, b.bin_id); need -= t; }
  }
  /** Moves stock between bins (or from "unassigned" when fromBinId is omitted). Quantity in the warehouse does not change. */
  putaway(i: { itemId: number; warehouseId: number; fromBinId?: number; toBinId: number; qty: string }, actor = 'system') {
    const q = this.qty(i.qty);
    return inTx(this.db, () => {
      this.inventory.getItem(i.itemId);
      if (i.fromBinId != null) this.binTake(i.itemId, i.warehouseId, q, i.fromBinId);
      else {
        const assigned = (this.db.prepare('SELECT COALESCE(SUM(s.qty_milli),0) AS n FROM bin_stock s JOIN warehouse_bins b ON b.id = s.bin_id WHERE s.item_id = ? AND b.warehouse_id = ?').get(i.itemId, i.warehouseId) as { n: number }).n;
        if (this.inventory.levelOf(i.itemId, i.warehouseId) - assigned < q) throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', 'Not enough unassigned stock to put away');
      }
      this.binAdd(i.itemId, i.toBinId, i.warehouseId, q);
      this.audit.append(actor, 'warehouse.putaway', 'item', i.itemId, { ...i, qty: q }); return true;
    });
  }

  // ───────────── GRN and delivery notes ─────────────
  private parseLot(j: string | null): Lot | undefined { return j ? (JSON.parse(j) as Lot) : undefined; }
  createGrn(i: { contactId: number; warehouseId: number; date: string; reference?: string; notes?: string; lines: { itemId: number; qty: string; unitCost: string; lot?: Lot }[] }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date'); if (!i.lines?.length) throw bad('A receipt needs at least one line');
    return inTx(this.db, () => {
      const number = nextNumber(this.db, 'grn', `GRN-${i.date.slice(0, 4)}`);
      const id = Number(this.db.prepare('INSERT INTO goods_receipts(company_id,number,contact_id,warehouse_id,doc_date,reference,notes,created_by) VALUES (?,?,?,?,?,?,?,?)').run(this.cid(), number, i.contactId, i.warehouseId, i.date, i.reference ?? '', i.notes ?? '', actor).lastInsertRowid);
      i.lines.forEach((l, n) => {
        if (!this.inventory.getItem(l.itemId).isStock) throw bad('Only stock items can be received');
        let cost: number; try { cost = parseMoney(l.unitCost, this.mu()); } catch { throw bad('Invalid unit cost'); }
        this.db.prepare('INSERT INTO goods_receipt_lines(grn_id,line_no,item_id,qty_milli,unit_cost_minor,lot_json) VALUES (?,?,?,?,?,?)').run(id, n + 1, l.itemId, this.qty(l.qty), cost, l.lot ? JSON.stringify(l.lot) : null);
      });
      this.audit.append(actor, 'grn.create', 'grn', id, { number }); return this.getGrn(id);
    });
  }
  private grnRaw(id: number) { const r = this.db.prepare('SELECT * FROM goods_receipts WHERE id = ? AND company_id = ?').get(id, this.cid()) as Record<string, any> | undefined; if (!r) throw notFound(`GRN ${id}`); return r; }
  getGrn(id: number) {
    const g = this.grnRaw(id);
    const lines = (this.db.prepare('SELECT * FROM goods_receipt_lines WHERE grn_id = ? ORDER BY line_no').all(id) as Record<string, any>[]).map((l) => ({ id: l.id, itemId: l.item_id, qtyMilli: l.qty_milli, unitCostMinor: l.unit_cost_minor, lot: this.parseLot(l.lot_json), invoicedQtyMilli: l.invoiced_qty_milli }));
    return { id: g.id, number: g.number, contactId: g.contact_id, warehouseId: g.warehouse_id, date: g.doc_date, status: g.status as 'draft' | 'posted' | 'cancelled', reference: g.reference, notes: g.notes, lines };
  }
  listGrn() { return (this.db.prepare('SELECT id FROM goods_receipts WHERE company_id = ? ORDER BY id DESC LIMIT 300').all(this.cid()) as { id: number }[]).map((r) => this.getGrn(r.id)); }
  /** Receives the goods into stock at the GRN cost and accrues the liability (Dr inventory / Cr goods received not invoiced). */
  postGrn(id: number, actor = 'system') {
    return inTx(this.db, () => {
      const g = this.getGrn(id); if (g.status !== 'draft') throw badState('Only a draft receipt can be posted');
      let total = 0;
      for (const l of g.lines) {
        const value = mulDivRound(l.qtyMilli, l.unitCostMinor, 1000); total += value;
        this.inventory.receive({ itemId: l.itemId, warehouseId: g.warehouseId, qtyMilli: l.qtyMilli, valueMinor: value, date: g.date, kind: 'purchase', sourceType: 'grn', sourceId: String(id), lot: l.lot });
      }
      let entry: string | null = null;
      if (total > 0) entry = this.journal.postNow({ date: g.date, description: `${g.number} — goods received`, sourceType: 'grn', sourceId: String(id),
        lines: [{ accountId: this.settings.accountId('acc_inventory'), debitMinor: total, creditMinor: 0 }, { accountId: this.grniAccountId(), debitMinor: 0, creditMinor: total }] }, actor).id;
      this.db.prepare(`UPDATE goods_receipts SET status = 'posted', journal_entry_id = ? WHERE id = ?`).run(entry, id);
      this.audit.append(actor, 'grn.post', 'grn', id, { total }); return this.getGrn(id);
    });
  }
  /** Purchase-invoice draft that bills what is still un-invoiced on a posted GRN. Issuing it clears the accrual instead of receiving stock again. */
  grnToInvoice(id: number, date: string, actor = 'system') {
    const g = this.getGrn(id); if (g.status !== 'posted') throw badState('Post the receipt first');
    const open = g.lines.filter((l) => l.qtyMilli > l.invoicedQtyMilli); if (!open.length) throw badState('Everything on this receipt is already invoiced');
    const mu = this.mu();
    return this.invoices.createDraft({ kind: 'purchase', contactId: g.contactId, issueDate: date, notes: g.number, sourceGrnId: id,
      lines: open.map((l) => ({ itemId: l.itemId, qty: toDecimalString(l.qtyMilli - l.invoicedQtyMilli, 3), unitPrice: toDecimalString(l.unitCostMinor, mu), warehouseId: g.warehouseId })) }, actor);
  }
  consumeGrn(invoiceId: string, grnId: number, itemId: number, qtyMilli: number) {
    let need = qtyMilli, value = 0;
    for (const l of this.db.prepare('SELECT * FROM goods_receipt_lines WHERE grn_id = ? AND item_id = ? ORDER BY line_no').all(grnId, itemId) as { id: number; qty_milli: number; unit_cost_minor: number; invoiced_qty_milli: number }[]) {
      const t = Math.min(need, l.qty_milli - l.invoiced_qty_milli); if (t <= 0) continue;
      this.db.prepare('UPDATE goods_receipt_lines SET invoiced_qty_milli = invoiced_qty_milli + ? WHERE id = ?').run(t, l.id);
      this.db.prepare(`INSERT INTO doc_invoice_links(invoice_id,kind,line_id,qty_milli) VALUES (?,'grn',?,?)`).run(invoiceId, l.id, t);
      value += mulDivRound(t, l.unit_cost_minor, 1000); need -= t;
    }
    if (need > 0) throw bad('The invoice bills more than was received on the goods receipt');
    return { valueMinor: value };
  }

  createDn(i: { contactId: number; warehouseId: number; date: string; reference?: string; notes?: string; lines: { itemId: number; qty: string; unitPrice?: string; lot?: Lot }[] }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date'); if (!i.lines?.length) throw bad('A delivery note needs at least one line');
    return inTx(this.db, () => {
      const number = nextNumber(this.db, 'dn', `DLV-${i.date.slice(0, 4)}`);
      const id = Number(this.db.prepare('INSERT INTO delivery_notes(company_id,number,contact_id,warehouse_id,doc_date,reference,notes,created_by) VALUES (?,?,?,?,?,?,?,?)').run(this.cid(), number, i.contactId, i.warehouseId, i.date, i.reference ?? '', i.notes ?? '', actor).lastInsertRowid);
      i.lines.forEach((l, n) => {
        if (!this.inventory.getItem(l.itemId).isStock) throw bad('Only stock items can be delivered');
        let price = this.inventory.getItem(l.itemId).salePriceMinor; if (l.unitPrice) { try { price = parseMoney(l.unitPrice, this.mu()); } catch { throw bad('Invalid price'); } }
        this.db.prepare('INSERT INTO delivery_note_lines(dn_id,line_no,item_id,qty_milli,unit_price_minor,lot_json) VALUES (?,?,?,?,?,?)').run(id, n + 1, l.itemId, this.qty(l.qty), price, l.lot ? JSON.stringify(l.lot) : null);
      });
      this.audit.append(actor, 'dn.create', 'delivery_note', id, { number }); return this.getDn(id);
    });
  }
  private dnRaw(id: number) { const r = this.db.prepare('SELECT * FROM delivery_notes WHERE id = ? AND company_id = ?').get(id, this.cid()) as Record<string, any> | undefined; if (!r) throw notFound(`Delivery note ${id}`); return r; }
  getDn(id: number) {
    const g = this.dnRaw(id);
    const lines = (this.db.prepare('SELECT * FROM delivery_note_lines WHERE dn_id = ? ORDER BY line_no').all(id) as Record<string, any>[]).map((l) => ({ id: l.id, itemId: l.item_id, qtyMilli: l.qty_milli, unitPriceMinor: l.unit_price_minor, lot: this.parseLot(l.lot_json), costMinor: l.cost_minor, invoicedQtyMilli: l.invoiced_qty_milli }));
    return { id: g.id, number: g.number, contactId: g.contact_id, warehouseId: g.warehouse_id, date: g.doc_date, status: g.status as 'draft' | 'posted' | 'cancelled', reference: g.reference, notes: g.notes, lines };
  }
  listDn() { return (this.db.prepare('SELECT id FROM delivery_notes WHERE company_id = ? ORDER BY id DESC LIMIT 300').all(this.cid()) as { id: number }[]).map((r) => this.getDn(r.id)); }
  /** Issues the goods and books the cost of sales now (Dr COGS / Cr inventory); the later invoice only books revenue. */
  postDn(id: number, actor = 'system') {
    return inTx(this.db, () => {
      const d = this.getDn(id); if (d.status !== 'draft') throw badState('Only a draft delivery note can be posted');
      let total = 0;
      for (const l of d.lines) {
        const o = this.inventory.issue({ itemId: l.itemId, warehouseId: d.warehouseId, qtyMilli: l.qtyMilli, date: d.date, kind: 'sale', sourceType: 'delivery_note', sourceId: String(id), lot: l.lot });
        this.db.prepare('UPDATE delivery_note_lines SET cost_minor = ? WHERE id = ?').run(o.valueMinor, l.id); total += o.valueMinor;
      }
      let entry: string | null = null;
      if (total > 0) entry = this.journal.postNow({ date: d.date, description: `${d.number} — goods delivered`, sourceType: 'delivery_note', sourceId: String(id),
        lines: [{ accountId: this.settings.accountId('acc_cogs'), debitMinor: total, creditMinor: 0 }, { accountId: this.settings.accountId('acc_inventory'), debitMinor: 0, creditMinor: total }] }, actor).id;
      this.db.prepare(`UPDATE delivery_notes SET status = 'posted', journal_entry_id = ? WHERE id = ?`).run(entry, id);
      this.audit.append(actor, 'dn.post', 'delivery_note', id, { total }); return this.getDn(id);
    });
  }
  dnToInvoice(id: number, date: string, actor = 'system') {
    const d = this.getDn(id); if (d.status !== 'posted') throw badState('Post the delivery note first');
    const open = d.lines.filter((l) => l.qtyMilli > l.invoicedQtyMilli); if (!open.length) throw badState('Everything on this delivery note is already invoiced');
    const mu = this.mu();
    return this.invoices.createDraft({ kind: 'sales', contactId: d.contactId, issueDate: date, notes: d.number, sourceDnId: id,
      lines: open.map((l) => ({ itemId: l.itemId, qty: toDecimalString(l.qtyMilli - l.invoicedQtyMilli, 3), unitPrice: toDecimalString(l.unitPriceMinor, mu), warehouseId: d.warehouseId })) }, actor);
  }
  consumeDn(invoiceId: string, dnId: number, itemId: number, qtyMilli: number) {
    let need = qtyMilli, cost = 0;
    for (const l of this.db.prepare('SELECT * FROM delivery_note_lines WHERE dn_id = ? AND item_id = ? ORDER BY line_no').all(dnId, itemId) as { id: number; qty_milli: number; cost_minor: number; invoiced_qty_milli: number }[]) {
      const t = Math.min(need, l.qty_milli - l.invoiced_qty_milli); if (t <= 0) continue;
      this.db.prepare('UPDATE delivery_note_lines SET invoiced_qty_milli = invoiced_qty_milli + ? WHERE id = ?').run(t, l.id);
      this.db.prepare(`INSERT INTO doc_invoice_links(invoice_id,kind,line_id,qty_milli) VALUES (?,'dn',?,?)`).run(invoiceId, l.id, t);
      cost += mulDivRound(l.cost_minor, t, l.qty_milli); need -= t;
    }
    if (need > 0) throw bad('The invoice bills more than was delivered on the delivery note');
    return { unitCostMinor: mulDivRound(cost, 1000, qtyMilli) };
  }
  release(invoiceId: string) {
    for (const x of this.db.prepare('SELECT * FROM doc_invoice_links WHERE invoice_id = ?').all(invoiceId) as { id: number; kind: 'grn' | 'dn'; line_id: number; qty_milli: number }[]) {
      this.db.prepare(`UPDATE ${x.kind === 'grn' ? 'goods_receipt_lines' : 'delivery_note_lines'} SET invoiced_qty_milli = invoiced_qty_milli - ? WHERE id = ?`).run(x.qty_milli, x.line_id);
      this.db.prepare('DELETE FROM doc_invoice_links WHERE id = ?').run(x.id);
    }
  }

  // ───────────── stocktake sheets ─────────────
  /** Snapshot of the system quantities of a warehouse (or the chosen items) to be counted. */
  startStocktake(i: { warehouseId: number; date: string; itemIds?: number[]; notes?: string }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const items = i.itemIds?.length ? i.itemIds : (this.db.prepare('SELECT item_id FROM stock_levels WHERE warehouse_id = ? AND qty_milli > 0').all(i.warehouseId) as { item_id: number }[]).map((r) => r.item_id);
      if (!items.length) throw bad('There is no stock to count in this warehouse');
      const number = nextNumber(this.db, 'stocktake', `CNT-${i.date.slice(0, 4)}`);
      const id = Number(this.db.prepare('INSERT INTO stocktakes(company_id,number,warehouse_id,count_date,notes,created_by) VALUES (?,?,?,?,?,?)').run(this.cid(), number, i.warehouseId, i.date, i.notes ?? '', actor).lastInsertRowid);
      for (const it of items) { if (!this.inventory.getItem(it).isStock) continue; this.db.prepare('INSERT OR IGNORE INTO stocktake_lines(stocktake_id,item_id,system_qty_milli) VALUES (?,?,?)').run(id, it, this.inventory.levelOf(it, i.warehouseId)); }
      this.audit.append(actor, 'stocktake.start', 'stocktake', id, { number, lines: items.length }); return this.getStocktake(id);
    });
  }
  private stRaw(id: number) { const r = this.db.prepare('SELECT * FROM stocktakes WHERE id = ? AND company_id = ?').get(id, this.cid()) as Record<string, any> | undefined; if (!r) throw notFound(`Stocktake ${id}`); return r; }
  getStocktake(id: number) {
    const s = this.stRaw(id);
    const lines = (this.db.prepare('SELECT l.*, i.sku, i.name_ar, i.tracking FROM stocktake_lines l JOIN items i ON i.id = l.item_id WHERE l.stocktake_id = ? ORDER BY i.sku').all(id) as Record<string, any>[])
      .map((l) => ({ id: l.id, itemId: l.item_id, sku: l.sku, nameAr: l.name_ar, tracking: l.tracking, systemQtyMilli: l.system_qty_milli, countedQtyMilli: l.counted_qty_milli as number | null, diffMilli: l.counted_qty_milli == null ? null : l.counted_qty_milli - l.system_qty_milli }));
    return { id: s.id, number: s.number, warehouseId: s.warehouse_id, date: s.count_date, status: s.status as 'counting' | 'posted' | 'cancelled', notes: s.notes, lines };
  }
  listStocktakes() { return (this.db.prepare('SELECT id FROM stocktakes WHERE company_id = ? ORDER BY id DESC LIMIT 100').all(this.cid()) as { id: number }[]).map((r) => this.getStocktake(r.id)); }
  setCount(stocktakeId: number, itemId: number, counted: string | null) {
    if (this.stRaw(stocktakeId).status !== 'counting') throw badState('The count is closed');
    const q = counted === null || counted === '' ? null : (() => { try { const v = parseMoney(counted, 3); if (v < 0) throw 0; return v; } catch { throw bad('Invalid counted quantity'); } })();
    if (!this.db.prepare('UPDATE stocktake_lines SET counted_qty_milli = ? WHERE stocktake_id = ? AND item_id = ?').run(q, stocktakeId, itemId).changes) throw notFound('Stocktake line');
    return this.getStocktake(stocktakeId);
  }
  /** Books the variances. The adjustment is counted − snapshot, applied to what is on hand NOW, so sales made while counting are not undone. */
  postStocktake(id: number, actor = 'system') {
    return inTx(this.db, () => {
      const st = this.getStocktake(id); if (st.status !== 'counting') throw badState('The count is closed');
      const results: { itemId: number; diffMilli: number; valueMinor: number }[] = [];
      for (const l of st.lines) {
        if (l.countedQtyMilli == null || l.diffMilli === 0) continue;
        const target = Math.max(0, this.inventory.levelOf(l.itemId, st.warehouseId) + (l.diffMilli as number));
        const r = this.inventory.adjust({ itemId: l.itemId, warehouseId: st.warehouseId, countedQty: toDecimalString(target, 3), date: st.date, reason: `stocktake ${st.number}` }, actor);
        results.push({ itemId: l.itemId, diffMilli: r.diffMilli, valueMinor: r.valueMinor });
      }
      this.db.prepare(`UPDATE stocktakes SET status = 'posted' WHERE id = ?`).run(id);
      this.audit.append(actor, 'stocktake.post', 'stocktake', id, { adjusted: results.length }); return { stocktake: this.getStocktake(id), adjustments: results, netValueMinor: results.reduce((s, r) => s + r.valueMinor, 0) };
    });
  }
  cancelStocktake(id: number) { if (this.stRaw(id).status !== 'counting') throw badState('The count is closed'); this.db.prepare(`UPDATE stocktakes SET status = 'cancelled' WHERE id = ?`).run(id); return this.getStocktake(id); }
  /** Printable count sheet: system quantity may be hidden (blind count). */
  stocktakeSheetHtml(id: number, lang: 'ar' | 'en', blind = false) {
    const st = this.getStocktake(id); const t = (a: string, e: string) => (lang === 'ar' ? a : e);
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
    const rows = st.lines.map((l) => `<tr><td>${esc(l.sku)}</td><td>${esc(l.nameAr)}</td>${blind ? '' : `<td class="n">${toDecimalString(l.systemQtyMilli, 3)}</td>`}<td class="c"></td></tr>`).join('');
    return { fileName: `${st.number}.pdf`, html: `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><style>body{font-family:sans-serif;font-size:12px;margin:20px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:5px}.n{text-align:end}.c{width:110px}</style></head><body><h1>${t('ورقة جرد', 'Stocktake sheet')} ${esc(st.number)}</h1><p>${esc(st.date)}</p><table><tr><th>SKU</th><th>${t('الصنف', 'Item')}</th>${blind ? '' : `<th>${t('الكمية الدفترية', 'System qty')}</th>`}<th>${t('الكمية المعدودة', 'Counted')}</th></tr>${rows}</table><p style="margin-top:30px">${t('العدّاد', 'Counted by')}: ____________ ${t('المراجع', 'Checked by')}: ____________</p></body></html>` };
  }

  // ───────────── in-transit transfers ─────────────
  /** Dispatch: stock leaves the source warehouse now but stays in the company's inventory value (no journal) until the destination receives it. */
  dispatch(i: { fromWarehouseId: number; toWarehouseId: number; date: string; notes?: string; lines: { itemId: number; qty: string }[] }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date'); if (i.fromWarehouseId === i.toWarehouseId) throw bad('Source and destination warehouses must differ'); if (!i.lines?.length) throw bad('Nothing to transfer');
    return inTx(this.db, () => {
      const number = nextNumber(this.db, 'stock_transfer', `TRF-${i.date.slice(0, 4)}`);
      const id = Number(this.db.prepare('INSERT INTO stock_transfers(company_id,number,from_warehouse_id,to_warehouse_id,dispatch_date,notes,created_by) VALUES (?,?,?,?,?,?,?)').run(this.cid(), number, i.fromWarehouseId, i.toWarehouseId, i.date, i.notes ?? '', actor).lastInsertRowid);
      for (const l of i.lines) {
        const item = this.inventory.getItem(l.itemId); if (!item.isStock) throw bad('Only stock items can be transferred');
        const q = this.qty(l.qty);
        if (this.inventory.levelOf(l.itemId, i.fromWarehouseId) < q) throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', `Insufficient stock for ${item.nameAr} (${item.sku}) in the source warehouse`);
        const s = this.inventory.stockOf(l.itemId); const value = s.qtyMilli > 0 ? mulDivRound(s.valueMinor, q, s.qtyMilli) : 0;
        this.binTake(l.itemId, i.fromWarehouseId, q);
        const pieces = this.needsLayers(item) ? this.detach(l.itemId, i.fromWarehouseId, q, i.date) : [];
        this.db.prepare('UPDATE stock_levels SET qty_milli = qty_milli - ? WHERE item_id = ? AND warehouse_id = ?').run(q, l.itemId, i.fromWarehouseId);
        this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?)').run(l.itemId, i.fromWarehouseId, i.date, 'transfer_out', -q, -value, 'stock_transfer', String(id));
        this.db.prepare('INSERT INTO stock_transfer_lines(transfer_id,item_id,qty_milli,pieces_json) VALUES (?,?,?,?)').run(id, l.itemId, q, JSON.stringify(pieces));
      }
      this.audit.append(actor, 'transfer.dispatch', 'stock_transfer', id, { number }); return this.getTransfer(id);
    });
  }
  private trRaw(id: number) { const r = this.db.prepare('SELECT * FROM stock_transfers WHERE id = ? AND company_id = ?').get(id, this.cid()) as Record<string, any> | undefined; if (!r) throw notFound(`Transfer ${id}`); return r; }
  getTransfer(id: number) {
    const t = this.trRaw(id);
    const lines = (this.db.prepare('SELECT * FROM stock_transfer_lines WHERE transfer_id = ? ORDER BY id').all(id) as Record<string, any>[]).map((l) => ({ id: l.id, itemId: l.item_id, qtyMilli: l.qty_milli, receivedQtyMilli: l.received_qty_milli as number | null }));
    return { id: t.id, number: t.number, fromWarehouseId: t.from_warehouse_id, toWarehouseId: t.to_warehouse_id, status: t.status as 'in_transit' | 'received' | 'cancelled', dispatchDate: t.dispatch_date, receivedDate: t.received_date as string | null, notes: t.notes, lines };
  }
  listTransfers(status?: string) { return (this.db.prepare('SELECT id FROM stock_transfers WHERE company_id = ? AND (? IS NULL OR status = ?) ORDER BY id DESC LIMIT 300').all(this.cid(), status ?? null, status ?? null) as { id: number }[]).map((r) => this.getTransfer(r.id)); }
  /** Receipt at the destination. `received` per item defaults to everything; a shortfall is written off against the adjustment account. */
  receiveTransfer(id: number, date: string, received: { itemId: number; qty: string }[] = [], actor = 'system') {
    if (!isIsoDate(date)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const t = this.getTransfer(id); if (t.status !== 'in_transit') throw badState('Only a transfer in transit can be received');
      const rawLines = this.db.prepare('SELECT * FROM stock_transfer_lines WHERE transfer_id = ?').all(id) as { id: number; item_id: number; qty_milli: number; pieces_json: string }[];
      let lossTotal = 0;
      for (const l of rawLines) {
        const given = received.find((r) => r.itemId === l.item_id); const got = given ? this.qty0(given.qty) : l.qty_milli;
        if (got > l.qty_milli) throw bad('Cannot receive more than was dispatched');
        if (got > 0) {
          const s = this.inventory.stockOf(l.item_id); const value = s.qtyMilli > 0 ? mulDivRound(s.valueMinor, got, s.qtyMilli) : 0;
          this.db.prepare(`INSERT INTO stock_levels(item_id,warehouse_id,qty_milli) VALUES (?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli`).run(l.item_id, t.toWarehouseId, got);
          this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?)').run(l.item_id, t.toWarehouseId, date, 'transfer_in', got, value, 'stock_transfer', String(id));
          const pieces = JSON.parse(l.pieces_json) as Piece[]; let need = got; const keep: Piece[] = [];
          for (const p of pieces) { if (need <= 0) break; const q = Math.min(p.qtyMilli, need); keep.push({ ...p, qtyMilli: q, valueMinor: q === p.qtyMilli ? p.valueMinor : mulDivRound(p.valueMinor, q, p.qtyMilli) }); need -= q; }
          if (keep.length) this.attach(l.item_id, t.toWarehouseId, keep);
        }
        const lost = l.qty_milli - got;
        if (lost > 0) {   // never arrived: leaves the company's stock
          const s = this.inventory.stockOf(l.item_id); const value = s.qtyMilli > 0 ? mulDivRound(s.valueMinor, lost, s.qtyMilli) : 0;
          this.db.prepare('UPDATE item_stock SET qty_milli = qty_milli - ?, value_minor = value_minor - ? WHERE item_id = ?').run(lost, value, l.item_id);
          this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?)').run(l.item_id, t.fromWarehouseId, date, 'adjustment', -lost, -value, 'stock_transfer', String(id));
          lossTotal += value;
        }
        this.db.prepare('UPDATE stock_transfer_lines SET received_qty_milli = ? WHERE id = ?').run(got, l.id);
      }
      if (lossTotal > 0) this.journal.postNow({ date, description: `${t.number} — transfer shortage`, sourceType: 'stock_transfer', sourceId: String(id),
        lines: [{ accountId: this.settings.accountId('acc_inventory_adjust'), debitMinor: lossTotal, creditMinor: 0 }, { accountId: this.settings.accountId('acc_inventory'), debitMinor: 0, creditMinor: lossTotal }] }, actor);
      this.db.prepare(`UPDATE stock_transfers SET status = 'received', received_date = ? WHERE id = ?`).run(date, id);
      this.audit.append(actor, 'transfer.receive', 'stock_transfer', id, { loss: lossTotal }); return { transfer: this.getTransfer(id), lossMinor: lossTotal };
    });
  }
  private qty0(v: string) { try { const q = parseMoney(v, 3); if (q < 0) throw 0; return q; } catch { throw bad('Invalid received quantity'); } }
}
