import type { DB } from '../db';
import { mulDivRound, parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService } from './journal.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';

export interface ItemInput {
  sku: string; barcode?: string; nameAr: string; nameEn?: string; unit?: string; isStock?: boolean;
  salePrice?: string; vatPct?: string; vatCategory?: VatCategory; revenueAccountId?: number; expenseAccountId?: number; reorderPoint?: string; isActive?: boolean;
}
/** What a purchase receives into (or a sale picks from): batch, expiry, serial numbers and the bin. */
export interface Lot { batchNo?: string; expiry?: string; serialNos?: string[]; binId?: number }
export interface StockArgs { itemId: number; warehouseId: number; qtyMilli: number; date: string; kind: MoveKind; sourceType?: string; sourceId?: string; lot?: Lot }
/** Implemented by WarehouseService: batch / serial / expiry / FIFO layers and bins sit behind the two stock primitives, so every existing flow (invoices, POS, adjustments) uses them without change. */
export interface StockHooks {
  onReceive(a: StockArgs & { valueMinor: number }): void;
  onIssue(a: StockArgs & { valueMinor?: number }): { valueMinor?: number };
  onTransfer(a: { itemId: number; fromWarehouseId: number; toWarehouseId: number; qtyMilli: number; date: string }): void;
}
export type VatCategory = 'standard' | 'zero' | 'exempt' | 'out_of_scope';
interface ItemRow { id: number; sku: string; barcode: string | null; name_ar: string; name_en: string | null; unit: string; is_stock: number; sale_price_minor: number; vat_bp: number; vat_category: VatCategory; revenue_account_id: number | null; expense_account_id: number | null; reorder_point_milli: number; is_active: number; tracking: 'none' | 'batch' | 'serial'; track_expiry: number; cost_method: 'avg' | 'fifo' }
const mapItem = (r: ItemRow) => ({
  id: r.id, sku: r.sku, barcode: r.barcode, nameAr: r.name_ar, nameEn: r.name_en, unit: r.unit, isStock: !!r.is_stock,
  salePriceMinor: r.sale_price_minor, vatBp: r.vat_bp, vatCategory: r.vat_category, revenueAccountId: r.revenue_account_id, expenseAccountId: r.expense_account_id,
  reorderPointMilli: r.reorder_point_milli, isActive: !!r.is_active, tracking: r.tracking, trackExpiry: !!r.track_expiry, costMethod: r.cost_method
});
export type MoveKind = 'purchase' | 'sale' | 'sale_return' | 'purchase_return' | 'transfer_in' | 'transfer_out' | 'adjustment' | 'reversal';

export class InventoryService {
  hooks?: StockHooks;
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private audit: AuditService) {}

  // ───────────── items & warehouses ─────────────
  listItems(f: { search?: string; includeInactive?: boolean } = {}) {
    const w: string[] = []; const a: unknown[] = [];
    if (!f.includeInactive) w.push('i.is_active = 1');
    if (f.search) { w.push('(i.sku LIKE ? OR i.name_ar LIKE ? OR i.name_en LIKE ? OR i.barcode = ?)'); a.push(`%${f.search}%`, `%${f.search}%`, `%${f.search}%`, f.search); }
    const rows = this.db.prepare(
      `SELECT i.*, COALESCE(s.qty_milli, 0) AS on_hand_milli, COALESCE(s.value_minor, 0) AS stock_value_minor
         FROM items i LEFT JOIN item_stock s ON s.item_id = i.id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY i.name_ar`
    ).all(...a) as (ItemRow & { on_hand_milli: number; stock_value_minor: number })[];
    return rows.map((r) => ({ ...mapItem(r), onHandMilli: r.on_hand_milli, stockValueMinor: r.stock_value_minor }));
  }
  getItem(id: number) {
    const r = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
    if (!r) throw notFound(`Item ${id}`);
    return mapItem(r);
  }
  createItem(i: ItemInput, actor = 'system') {
    if (!i.sku?.trim() || !i.nameAr?.trim()) throw bad('SKU and Arabic name are required');
    return inTx(this.db, () => {
      const r = this.db.prepare(
        `INSERT INTO items(sku,barcode,name_ar,name_en,unit,is_stock,sale_price_minor,vat_bp,vat_category,revenue_account_id,expense_account_id,reorder_point_milli)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(i.sku.trim(), i.barcode || null, i.nameAr.trim(), i.nameEn ?? null, i.unit ?? 'pcs', i.isStock === false ? 0 : 1,
        i.salePrice ? parseMoney(i.salePrice, this.settings.base().minorUnits) : 0,
        i.vatCategory && i.vatCategory !== 'standard' ? 0 : i.vatPct !== undefined && i.vatPct !== '' ? parseMoney(i.vatPct, 2) : Number(this.settings.get('vat_default_bp') ?? 1500), i.vatCategory ?? 'standard',
        i.revenueAccountId ?? null, i.expenseAccountId ?? null, i.reorderPoint ? parseMoney(i.reorderPoint, 3) : 0);
      this.audit.append(actor, 'item.create', 'item', Number(r.lastInsertRowid), { sku: i.sku });
      return this.getItem(Number(r.lastInsertRowid));
    });
  }
  updateItem(id: number, i: Partial<ItemInput>, actor = 'system') {
    return inTx(this.db, () => {
      const c = this.getItem(id);
      if (i.isStock !== undefined && i.isStock !== c.isStock && this.stockOf(id).qtyMilli !== 0) throw badState('Cannot change stock tracking while stock is on hand');
      this.db.prepare(
        `UPDATE items SET sku=?, barcode=?, name_ar=?, name_en=?, unit=?, is_stock=?, sale_price_minor=?, vat_bp=?, vat_category=?, revenue_account_id=?, expense_account_id=?, reorder_point_milli=?, is_active=? WHERE id=?`
      ).run(i.sku ?? c.sku, i.barcode === undefined ? c.barcode : i.barcode || null, i.nameAr ?? c.nameAr, i.nameEn ?? c.nameEn, i.unit ?? c.unit,
        (i.isStock ?? c.isStock) ? 1 : 0, i.salePrice !== undefined && i.salePrice !== '' ? parseMoney(i.salePrice, this.settings.base().minorUnits) : c.salePriceMinor,
        (i.vatCategory ?? c.vatCategory) !== 'standard' ? 0 : i.vatPct !== undefined && i.vatPct !== '' ? parseMoney(i.vatPct, 2) : c.vatBp, i.vatCategory ?? c.vatCategory, i.revenueAccountId ?? c.revenueAccountId, i.expenseAccountId ?? c.expenseAccountId,
        i.reorderPoint !== undefined && i.reorderPoint !== '' ? parseMoney(i.reorderPoint, 3) : c.reorderPointMilli, (i.isActive ?? c.isActive) ? 1 : 0, id);
      this.audit.append(actor, 'item.update', 'item', id);
      return this.getItem(id);
    });
  }
  listWarehouses() {
    return (this.db.prepare('SELECT id, code, name_ar, name_en, is_active FROM warehouses ORDER BY code').all() as { id: number; code: string; name_ar: string; name_en: string | null; is_active: number }[])
      .map((w) => ({ id: w.id, code: w.code, nameAr: w.name_ar, nameEn: w.name_en, isActive: !!w.is_active }));
  }
  createWarehouse(i: { code: string; nameAr: string; nameEn?: string }) {
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Code and Arabic name are required');
    return inTx(this.db, () => ({ id: Number(this.db.prepare('INSERT INTO warehouses(code,name_ar,name_en) VALUES (?,?,?)').run(i.code.trim(), i.nameAr.trim(), i.nameEn ?? null).lastInsertRowid) }));
  }
  defaultWarehouseId(): number {
    const w = this.db.prepare('SELECT id FROM warehouses WHERE is_active = 1 ORDER BY id LIMIT 1').get() as { id: number } | undefined;
    if (!w) throw badState('No active warehouse');
    return w.id;
  }

  // ───────────── valuation core (weighted average) ─────────────
  stockOf(itemId: number): { qtyMilli: number; valueMinor: number } {
    const r = this.db.prepare('SELECT qty_milli, value_minor FROM item_stock WHERE item_id = ?').get(itemId) as { qty_milli: number; value_minor: number } | undefined;
    return { qtyMilli: r?.qty_milli ?? 0, valueMinor: r?.value_minor ?? 0 };
  }
  levelOf(itemId: number, warehouseId: number): number {
    return (this.db.prepare('SELECT qty_milli FROM stock_levels WHERE item_id = ? AND warehouse_id = ?').get(itemId, warehouseId) as { qty_milli: number } | undefined)?.qty_milli ?? 0;
  }
  avgUnitCost(itemId: number): number {
    const s = this.stockOf(itemId);
    return s.qtyMilli > 0 ? mulDivRound(s.valueMinor, 1000, s.qtyMilli) : 0;
  }

  receive(a: { itemId: number; warehouseId: number; qtyMilli: number; valueMinor: number; date: string; kind: MoveKind; sourceType?: string; sourceId?: string; lot?: Lot }): { unitCostMinor: number } {
    if (a.qtyMilli <= 0 || a.valueMinor < 0) throw bad('Invalid stock receipt');
    this.hooks?.onReceive(a);
    this.db.prepare('INSERT OR IGNORE INTO item_stock(item_id) VALUES (?)').run(a.itemId);
    this.db.prepare('UPDATE item_stock SET qty_milli = qty_milli + ?, value_minor = value_minor + ? WHERE item_id = ?').run(a.qtyMilli, a.valueMinor, a.itemId);
    this.db.prepare(
      `INSERT INTO stock_levels(item_id,warehouse_id,qty_milli) VALUES (?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli`
    ).run(a.itemId, a.warehouseId, a.qtyMilli);
    this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(a.itemId, a.warehouseId, a.date, a.kind, a.qtyMilli, a.valueMinor, a.sourceType ?? null, a.sourceId ?? null);
    return { unitCostMinor: mulDivRound(a.valueMinor, 1000, a.qtyMilli) };
  }

  /** Issues at weighted-average cost (or at an explicit value when reversing a known receipt). */
  issue(a: { itemId: number; warehouseId: number; qtyMilli: number; date: string; kind: MoveKind; sourceType?: string; sourceId?: string; valueMinor?: number; lot?: Lot }): { valueMinor: number; unitCostMinor: number } {
    if (a.qtyMilli <= 0) throw bad('Invalid stock issue');
    const item = this.getItem(a.itemId);
    const s = this.stockOf(a.itemId);
    if (this.levelOf(a.itemId, a.warehouseId) < a.qtyMilli || s.qtyMilli < a.qtyMilli)
      throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', `Insufficient stock for ${item.nameAr} (${item.sku})`);
    const h = this.hooks?.onIssue(a);
    const value = a.valueMinor ?? h?.valueMinor ?? (a.qtyMilli === s.qtyMilli ? s.valueMinor : mulDivRound(s.valueMinor, a.qtyMilli, s.qtyMilli));
    this.db.prepare('UPDATE item_stock SET qty_milli = qty_milli - ?, value_minor = value_minor - ? WHERE item_id = ?').run(a.qtyMilli, value, a.itemId);
    this.db.prepare('UPDATE stock_levels SET qty_milli = qty_milli - ? WHERE item_id = ? AND warehouse_id = ?').run(a.qtyMilli, a.itemId, a.warehouseId);
    this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(a.itemId, a.warehouseId, a.date, a.kind, -a.qtyMilli, -value, a.sourceType ?? null, a.sourceId ?? null);
    return { valueMinor: value, unitCostMinor: mulDivRound(value, 1000, a.qtyMilli) };
  }

  /** Undo every stock move of a document (used when an invoice is voided). */
  reverseMoves(sourceType: string, sourceId: string, date: string): void {
    const moves = this.db.prepare(`SELECT * FROM stock_moves WHERE source_type = ? AND source_id = ? ORDER BY id DESC`).all(sourceType, sourceId) as
      { item_id: number; warehouse_id: number; qty_milli: number; value_minor: number }[];
    for (const m of moves) {
      const common = { itemId: m.item_id, warehouseId: m.warehouse_id, date, kind: 'reversal' as const, sourceType: `void:${sourceType}`, sourceId };
      if (m.qty_milli < 0) this.receive({ ...common, qtyMilli: -m.qty_milli, valueMinor: -m.value_minor });
      else this.issue({ ...common, qtyMilli: m.qty_milli, valueMinor: m.value_minor });
    }
  }

  // ───────────── operations ─────────────
  transfer(a: { itemId: number; fromWarehouseId: number; toWarehouseId: number; qty: string; date: string }, actor = 'system') {
    if (a.fromWarehouseId === a.toWarehouseId) throw bad('Source and destination warehouses must differ');
    const qty = parseMoney(a.qty, 3);
    return inTx(this.db, () => {
      if (this.levelOf(a.itemId, a.fromWarehouseId) < qty) throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', 'Insufficient stock in the source warehouse');
      const s = this.stockOf(a.itemId);
      const value = s.qtyMilli > 0 ? mulDivRound(s.valueMinor, qty, s.qtyMilli) : 0; // informational; item-level value is unchanged
      this.hooks?.onTransfer({ ...a, qtyMilli: qty });
      this.db.prepare('UPDATE stock_levels SET qty_milli = qty_milli - ? WHERE item_id = ? AND warehouse_id = ?').run(qty, a.itemId, a.fromWarehouseId);
      this.db.prepare(`INSERT INTO stock_levels(item_id,warehouse_id,qty_milli) VALUES (?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli`).run(a.itemId, a.toWarehouseId, qty);
      const mv = this.db.prepare('INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type) VALUES (?,?,?,?,?,?,?)');
      mv.run(a.itemId, a.fromWarehouseId, a.date, 'transfer_out', -qty, -value, 'transfer');
      mv.run(a.itemId, a.toWarehouseId, a.date, 'transfer_in', qty, value, 'transfer');
      this.audit.append(actor, 'inventory.transfer', 'item', a.itemId, { ...a, qty });
      return { qtyMilli: qty, valueMinor: value };
    });
  }

  /** Stocktake: set the counted quantity; the value difference is booked against the inventory-adjustment account. */
  adjust(a: { itemId: number; warehouseId: number; countedQty: string; date: string; unitCost?: string; reason?: string }, actor = 'system') {
    const counted = parseMoney(a.countedQty, 3);
    const base = this.settings.base();
    return inTx(this.db, () => {
      const item = this.getItem(a.itemId);
      if (!item.isStock) throw bad('Item does not track stock');
      const diff = counted - this.levelOf(a.itemId, a.warehouseId);
      if (diff === 0) return { diffMilli: 0, valueMinor: 0, entryNo: null as string | null };
      const inv = this.settings.accountId('acc_inventory'); const adj = this.settings.accountId('acc_inventory_adjust');
      let value: number;
      if (diff > 0) {
        const unit = a.unitCost ? parseMoney(a.unitCost, base.minorUnits) : this.avgUnitCost(a.itemId);
        if (unit === 0 && !a.unitCost) throw bad('A unit cost is required to add stock to an item with no stock on hand');
        value = mulDivRound(diff, unit, 1000);
        this.receive({ itemId: a.itemId, warehouseId: a.warehouseId, qtyMilli: diff, valueMinor: value, date: a.date, kind: 'adjustment', sourceType: 'stocktake' });
      } else {
        value = this.issue({ itemId: a.itemId, warehouseId: a.warehouseId, qtyMilli: -diff, date: a.date, kind: 'adjustment', sourceType: 'stocktake' }).valueMinor;
      }
      let entryNo: string | null = null;
      if (value > 0) {
        entryNo = this.journal.postNow({
          date: a.date, description: `Stock adjustment — ${item.sku}${a.reason ? ` (${a.reason})` : ''}`, sourceType: 'stock_adjustment', sourceId: String(a.itemId),
          lines: diff > 0
            ? [{ accountId: inv, debitMinor: value, creditMinor: 0 }, { accountId: adj, debitMinor: 0, creditMinor: value }]
            : [{ accountId: adj, debitMinor: value, creditMinor: 0 }, { accountId: inv, debitMinor: 0, creditMinor: value }]
        }, actor).entryNo;
      }
      this.audit.append(actor, 'inventory.adjust', 'item', a.itemId, { diff, value });
      return { diffMilli: diff, valueMinor: diff > 0 ? value : -value, entryNo };
    });
  }

  // ───────────── reports ─────────────
  stockReport(f: { warehouseId?: number; search?: string } = {}) {
    const items = this.listItems({ search: f.search }).filter((i) => i.isStock);
    return items.map((i) => {
      const avg = this.avgUnitCost(i.id);
      const qty = f.warehouseId ? this.levelOf(i.id, f.warehouseId) : i.onHandMilli;
      const value = f.warehouseId ? mulDivRound(qty, avg, 1000) : i.stockValueMinor;
      return { itemId: i.id, sku: i.sku, nameAr: i.nameAr, nameEn: i.nameEn, unit: i.unit, qtyMilli: qty, valueMinor: value, avgCostMinor: avg,
        reorderPointMilli: i.reorderPointMilli, low: i.reorderPointMilli > 0 && i.onHandMilli <= i.reorderPointMilli };
    });
  }
  lowStock() { return this.stockReport().filter((r) => r.low); }
  moves(itemId: number, limit = 200) {
    return (this.db.prepare('SELECT * FROM stock_moves WHERE item_id = ? ORDER BY id DESC LIMIT ?').all(itemId, limit) as
      { id: string; warehouse_id: number; move_date: string; kind: string; qty_milli: number; value_minor: number; source_type: string | null; source_id: string | null }[])
      .map((m) => ({ id: m.id, warehouseId: m.warehouse_id, date: m.move_date, kind: m.kind, qtyMilli: m.qty_milli, valueMinor: m.value_minor, sourceType: m.source_type, sourceId: m.source_id }));
  }
  /** ABC by cost of goods issued by sales in the period: A = first 80 % of value, B = next 15 %, C = rest. */
  abc(from: string, to: string) {
    const rows = this.db.prepare(
      `SELECT m.item_id, i.sku, i.name_ar, -SUM(m.value_minor) AS consumed
         FROM stock_moves m JOIN items i ON i.id = m.item_id
        WHERE m.kind IN ('sale','sale_return') AND m.move_date BETWEEN ? AND ? GROUP BY m.item_id HAVING consumed > 0 ORDER BY consumed DESC`
    ).all(from, to) as { item_id: number; sku: string; name_ar: string; consumed: number }[];
    const total = rows.reduce((s, r) => s + r.consumed, 0);
    let cum = 0;
    return rows.map((r) => {
      const before = total ? (cum / total) * 100 : 0; cum += r.consumed;
      return { itemId: r.item_id, sku: r.sku, nameAr: r.name_ar, consumedMinor: r.consumed, sharePct: total ? Math.round((r.consumed / total) * 1000) / 10 : 0, class: before < 80 ? 'A' : before < 95 ? 'B' : 'C' };
    });
  }
}
