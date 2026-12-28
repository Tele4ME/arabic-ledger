import { normalizeDigits } from '../../../shared/money';
import type { DB } from '../../db';
import { currentScope } from '../../db/scope';
import { mulDivRound, parseMoney, toDecimalString } from '../../../shared/money';
import { LedgerError, bad, badState, notFound, inTx } from '../../services/errors';
import { nextNumber } from '../../util/sequence';
import { today } from '../../util/dates';
import type { Services } from '../../services';

export type Method = 'cash' | 'card' | 'delivery' | 'prepaid';
export type DiscKind = 'discount' | 'comp' | 'staff';
export type LineStatus = 'ordered' | 'sent' | 'ready' | 'served' | 'void';
type Row = Record<string, any>;
const WASTE_REASONS = ['spoilage', 'prep_trim', 'breakage', 'expired', 'theft', 'other'] as const;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/**
 * Restaurant & café on top of the check schema (migrations/plugins/restaurant): floor, menu + modifiers + recipes, checks with kitchen routing,
 * discounts / comps / staff meals with an approval limit, split-free payments (cash, card, delivery platform, gift card), tips, shifts with a
 * gap-free Z-report that books revenue, recipe consumption (COGS), waste and cash over/short, tip distribution and waste logging.
 *
 * Money in the ledger is posted at the Z-report (one balanced entry per shift) except gift cards / deposits, paid-outs, waste and tip payouts,
 * which post immediately. Prices are VAT-exclusive, like everywhere else in the app.
 */
export class RestaurantService {
  private core!: Services;
  constructor(private db: DB) {}
  attach(core: Services): this { this.core = core; return this; }

  // ───────────── helpers ─────────────
  private sc() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private mu() { return this.core.settings.base().minorUnits; }
  private money(v: string | number | undefined, what: string): number {
    if (typeof v === 'number') { if (!Number.isInteger(v) || v < 0) throw bad(`${what} is invalid`); return v; }
    try { return parseMoney(String(v ?? '0'), this.mu()); } catch (e) { throw bad(`${what}: ${(e as Error).message}`); }
  }
  private warehouseId(): number {
    const r = this.db.prepare('SELECT warehouse_id FROM branches WHERE id = ? AND company_id = ?').get(this.sc().branchId, this.sc().companyId) as { warehouse_id: number | null } | undefined;
    return r?.warehouse_id ?? this.core.inventory.defaultWarehouseId();
  }
  private acct(key: string) { return this.core.settings.accountId(key); }
  private canManage(role: string) { return this.core.plugins.can(role, 'restaurant.manage'); }
  private limitBp(): number { const v = Number(this.core.settings.get('rest_discount_limit_bp') ?? 1000); return Number.isFinite(v) ? v : 1000; }

  // ───────────── floor ─────────────
  createSection(i: { code: string; nameAr: string; nameEn?: string }) {
    const s = this.sc();
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Section code and name are required');
    this.db.prepare('INSERT INTO dining_sections(company_id,branch_id,code,name_ar,name_en) VALUES (?,?,?,?,?)').run(s.companyId, s.branchId, i.code.trim(), i.nameAr.trim(), i.nameEn ?? null);
    return this.db.prepare('SELECT * FROM dining_sections WHERE branch_id = ? AND code = ?').get(s.branchId, i.code.trim()) as Row;
  }
  createTable(i: { sectionId: number; number: string; seats?: number }) {
    const s = this.sc();
    if (!i.number?.trim()) throw bad('Table number is required');
    const sec = this.db.prepare('SELECT id FROM dining_sections WHERE id = ? AND branch_id = ?').get(i.sectionId, s.branchId);
    if (!sec) throw notFound('Section');
    try { this.db.prepare('INSERT INTO dining_tables(company_id,branch_id,section_id,number,seats) VALUES (?,?,?,?,?)').run(s.companyId, s.branchId, i.sectionId, i.number.trim(), i.seats ?? 4); }
    catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad(`Table ${i.number} already exists in this branch`); throw e; }
    return this.db.prepare('SELECT * FROM dining_tables WHERE branch_id = ? AND number = ?').get(s.branchId, i.number.trim()) as Row;
  }
  /** Floor plan with the open check (if any) on each table. */
  floor() {
    const s = this.sc();
    const sections = this.db.prepare('SELECT * FROM dining_sections WHERE branch_id = ? AND is_active = 1 ORDER BY code').all(s.branchId) as Row[];
    return sections.map((sec) => ({
      ...sec,
      tables: (this.db.prepare(
        `SELECT t.id, t.number, t.seats, c.id AS check_id, c.check_no, c.waiter, c.total_minor, c.covers FROM dining_tables t
         LEFT JOIN rest_checks c ON c.table_id = t.id AND c.status = 'open' WHERE t.section_id = ? AND t.is_active = 1 ORDER BY t.number`).all(sec.id) as Row[])
    }));
  }

  // ───────────── menu, modifiers, recipes ─────────────
  createCategory(i: { code: string; nameAr: string; nameEn?: string; station?: string; revenueAccountCode?: string }) {
    const s = this.sc();
    let acc: number | null = null;
    if (i.revenueAccountCode) { const a = this.db.prepare('SELECT id FROM accounts WHERE company_id = ? AND code = ?').get(s.companyId, i.revenueAccountCode) as { id: number } | undefined; if (!a) throw bad(`Account ${i.revenueAccountCode} does not exist`); acc = a.id; }
    const st = i.station ?? 'kitchen';
    if (!['kitchen', 'bar', 'cold', 'dessert', 'none'].includes(st)) throw bad('Unknown station');
    try { this.db.prepare('INSERT INTO menu_categories(company_id,code,name_ar,name_en,revenue_account_id,station) VALUES (?,?,?,?,?,?)').run(s.companyId, i.code, i.nameAr, i.nameEn ?? null, acc, st); }
    catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad(`Category ${i.code} already exists`); throw e; }
    return this.db.prepare('SELECT * FROM menu_categories WHERE company_id = ? AND code = ?').get(s.companyId, i.code) as Row;
  }
  categories() { return this.db.prepare('SELECT * FROM menu_categories WHERE company_id = ? AND is_active = 1 ORDER BY sort_order, code').all(this.sc().companyId) as Row[]; }
  setMenuItem(i: { itemId: number; isMenuItem: boolean; categoryId?: number | null }) {
    const it = this.core.inventory.getItem(i.itemId);
    if (i.categoryId != null && !this.db.prepare('SELECT 1 FROM menu_categories WHERE id = ? AND company_id = ?').get(i.categoryId, this.sc().companyId)) throw notFound('Category');
    this.db.prepare('UPDATE items SET is_menu_item = ?, menu_category_id = ? WHERE id = ?').run(i.isMenuItem ? 1 : 0, i.isMenuItem ? i.categoryId ?? null : null, it.id);
    return { itemId: it.id, isMenuItem: i.isMenuItem, categoryId: i.categoryId ?? null };
  }
  menu() {
    const items = this.db.prepare(
      `SELECT i.id, i.name_ar, i.name_en, i.sale_price_minor, i.vat_bp, i.menu_category_id, c.name_ar AS category_ar, c.station FROM items i
       LEFT JOIN menu_categories c ON c.id = i.menu_category_id WHERE i.company_id = ? AND i.is_menu_item = 1 AND i.is_active = 1 ORDER BY c.sort_order, i.name_ar`).all(this.sc().companyId) as Row[];
    const mods = this.db.prepare('SELECT id, item_id, name_ar, price_minor FROM rest_modifiers WHERE company_id = ? AND is_active = 1 ORDER BY id').all(this.sc().companyId) as Row[];
    return { categories: this.categories(), items: items.map((it) => ({ ...it, modifiers: mods.filter((m) => m.item_id === it.id) })) };
  }
  createModifier(i: { itemId: number; nameAr: string; price?: string; ingredientItemId?: number; ingredientQty?: string }) {
    this.core.inventory.getItem(i.itemId);
    if (i.ingredientItemId) this.core.inventory.getItem(i.ingredientItemId);
    const q = i.ingredientQty ? this.qty(i.ingredientQty) : 0;
    try {
      const r = this.db.prepare('INSERT INTO rest_modifiers(company_id,item_id,name_ar,price_minor,ingredient_item_id,ingredient_qty_milli) VALUES (?,?,?,?,?,?) RETURNING id')
        .get(this.sc().companyId, i.itemId, i.nameAr, this.money(i.price ?? '0', 'Price'), i.ingredientItemId ?? null, q) as { id: number };
      return this.db.prepare('SELECT * FROM rest_modifiers WHERE id = ?').get(r.id) as Row;
    } catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad('This option already exists for the dish'); throw e; }
  }
  private qty(v: string): number {
    const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(normalizeDigits(String(v)));
    if (!m) throw bad(`Invalid quantity: "${v}"`);
    const q = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0') || '0');
    if (q <= 0) throw bad('Quantity must be positive');
    return q;
  }
  setRecipe(i: { itemId: number; yieldQty?: string; notes?: string; lines: { ingredientItemId: number; qty: string; wastePct?: number }[] }) {
    return inTx(this.db, () => {
      const dish = this.core.inventory.getItem(i.itemId);
      if (!i.lines?.length) throw bad('A recipe needs at least one ingredient');
      const y = i.yieldQty ? this.qty(i.yieldQty) : 1000;
      this.db.prepare('INSERT INTO recipes(company_id,item_id,yield_milli,notes) VALUES (?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET yield_milli = excluded.yield_milli, notes = excluded.notes').run(this.sc().companyId, dish.id, y, i.notes ?? '');
      const rid = (this.db.prepare('SELECT id FROM recipes WHERE item_id = ?').get(dish.id) as { id: number }).id;
      this.db.prepare('DELETE FROM recipe_lines WHERE recipe_id = ?').run(rid);
      let n = 1;
      for (const l of i.lines) {
        const ing = this.core.inventory.getItem(l.ingredientItemId);
        if (!ing.isStock) throw bad(`${ing.nameAr} is not a stock item`);
        const w = Math.round((l.wastePct ?? 0) * 100);
        if (w < 0 || w > 9000) throw bad('Waste % must be between 0 and 90');
        try { this.db.prepare('INSERT INTO recipe_lines(recipe_id,line_no,ingredient_item_id,qty_milli,waste_bp) VALUES (?,?,?,?,?)').run(rid, n++, ing.id, this.qty(l.qty), w); }
        catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad('Duplicate ingredient in recipe'); throw e; }
      }
      return this.recipe(dish.id)!;
    });
  }
  recipe(itemId: number) {
    const r = this.db.prepare('SELECT * FROM recipes WHERE item_id = ?').get(itemId) as Row | undefined;
    if (!r) return null;
    const lines = this.db.prepare('SELECT rl.*, i.name_ar FROM recipe_lines rl JOIN items i ON i.id = rl.ingredient_item_id WHERE rl.recipe_id = ? ORDER BY line_no').all(r.id) as Row[];
    let cost = 0;
    for (const l of lines) cost += mulDivRound(mulDivRound(this.core.inventory.avgUnitCost(l.ingredient_item_id), l.qty_milli, 1000), 10000 + l.waste_bp, 10000);
    const costPerPortionMinor = mulDivRound(cost, 1000, r.yield_milli);
    const item = this.core.inventory.getItem(itemId);
    return { ...r, lines, costPerPortionMinor, salePriceMinor: item.salePriceMinor, foodCostBp: item.salePriceMinor > 0 ? mulDivRound(costPerPortionMinor, 10000, item.salePriceMinor) : null };
  }

  // ───────────── shifts ─────────────
  private openShiftRow(actor: string): Row | undefined {
    const s = this.sc();
    return this.db.prepare(`SELECT * FROM rest_shifts WHERE company_id = ? AND branch_id = ? AND opened_by = ? AND status = 'open'`).get(s.companyId, s.branchId, actor) as Row | undefined;
  }
  private needShift(actor: string): Row { const r = this.openShiftRow(actor); if (!r) throw badState('Open your shift first'); return r; }
  openShift(i: { float?: string }, actor: string) {
    return inTx(this.db, () => {
      if (this.openShiftRow(actor)) throw badState('You already have an open shift — close it first');
      const s = this.sc();
      const r = this.db.prepare('INSERT INTO rest_shifts(company_id,branch_id,business_date,opened_by,opening_float_minor) VALUES (?,?,?,?,?) RETURNING id')
        .get(s.companyId, s.branchId, today(), actor, this.money(i.float ?? '0', 'Opening float')) as { id: string };
      this.core.audit.append(actor, 'restShift.open', 'rest_shift', r.id);
      return this.shift(r.id);
    });
  }
  shift(id: string): Row {
    const r = this.db.prepare('SELECT * FROM rest_shifts WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!r) throw notFound('Shift');
    return r;
  }
  currentShift(actor: string) { const r = this.openShiftRow(actor); return r ? { ...r, live: this.liveTotals(r) } : null; }
  listShifts(limit = 30) { const s = this.sc(); return this.db.prepare('SELECT id,business_date,opened_by,opened_at,status,closed_at,z_no,over_short_minor,expected_cash_minor,counted_cash_minor FROM rest_shifts WHERE company_id = ? AND branch_id = ? ORDER BY opened_at DESC LIMIT ?').all(s.companyId, s.branchId, Math.min(limit, 200)) as Row[]; }
  cashMovement(i: { kind: 'paid_out' | 'drop'; amount: string; reason?: string; accountCode?: string }, actor: string) {
    return inTx(this.db, () => {
      const sh = this.needShift(actor);
      const amt = this.money(i.amount, 'Amount'); if (amt <= 0) throw bad('Amount must be positive');
      let accId: number | null = null;
      if (i.kind === 'paid_out') {
        accId = i.accountCode ? (this.db.prepare('SELECT id FROM accounts WHERE company_id = ? AND code = ?').get(this.sc().companyId, i.accountCode) as { id: number } | undefined)?.id ?? null : this.acct('acc_default_expense');
        if (!accId) throw bad(`Account ${i.accountCode} does not exist`);
        if (!i.reason?.trim()) throw bad('A reason is required for a paid-out');
        if (amt > this.expectedCash(sh)) throw badState('Paid-out is more than the cash in the drawer');
      } else if (amt > this.expectedCash(sh)) throw badState('Drop is more than the cash in the drawer');
      const s = this.sc();
      const r = this.db.prepare('INSERT INTO rest_cash_movements(company_id,branch_id,shift_id,kind,amount_minor,account_id,reason,created_by) VALUES (?,?,?,?,?,?,?,?) RETURNING id').get(s.companyId, s.branchId, sh.id, i.kind, amt, accId, i.reason ?? '', actor) as { id: string };
      if (i.kind === 'paid_out') this.core.journal.postNow({ date: today(), description: `Drawer paid-out — ${i.reason}`, sourceType: 'rest_paid_out', sourceId: r.id, lines: [{ accountId: accId!, debitMinor: amt, creditMinor: 0 }, { accountId: this.acct('acc_cash'), debitMinor: 0, creditMinor: amt }] }, actor);
      return { id: r.id, expectedCashMinor: this.expectedCash(sh) };
    });
  }
  private expectedCash(sh: Row): number {
    const p = this.db.prepare(`SELECT COALESCE(SUM(amount_minor + tip_minor),0) AS v FROM rest_payments WHERE shift_id = ? AND method = 'cash' AND status = 'ok'`).get(sh.id) as { v: number };
    const g = this.db.prepare(`SELECT COALESCE(SUM(initial_minor),0) AS v FROM rest_prepaid WHERE shift_id = ? AND method = 'cash' AND status = 'active'`).get(sh.id) as { v: number };
    const m = this.db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS v FROM rest_cash_movements WHERE shift_id = ?`).get(sh.id) as { v: number };
    return sh.opening_float_minor + p.v + g.v - m.v;
  }
  private liveTotals(sh: Row) {
    const by = this.db.prepare(`SELECT method, COALESCE(SUM(amount_minor),0) AS amt, COALESCE(SUM(tip_minor),0) AS tips FROM rest_payments WHERE shift_id = ? AND status = 'ok' GROUP BY method`).all(sh.id) as Row[];
    return { expectedCashMinor: this.expectedCash(sh), byMethod: Object.fromEntries(by.map((r) => [r.method, r.amt])), tipsMinor: by.reduce((a, r) => a + r.tips, 0) };
  }

  // ───────────── checks ─────────────
  openCheck(i: { tableId?: number; channel?: string; covers?: number; customerName?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc();
      const channel = i.channel ?? (i.tableId ? 'dine_in' : 'takeaway');
      const ch = this.db.prepare('SELECT * FROM rest_channels WHERE company_id = ? AND code = ?').get(s.companyId, channel) as Row | undefined;
      if (!ch) throw bad(`Unknown channel ${channel}`);
      if (i.tableId != null) {
        if (!this.db.prepare('SELECT 1 FROM dining_tables WHERE id = ? AND branch_id = ? AND is_active = 1').get(i.tableId, s.branchId)) throw notFound('Table');
        if (this.db.prepare(`SELECT 1 FROM rest_checks WHERE table_id = ? AND status = 'open'`).get(i.tableId)) throw badState('This table already has an open check');
      } else if (channel === 'dine_in') throw bad('A dine-in check needs a table');
      const no = ((this.db.prepare('SELECT COALESCE(MAX(check_no),0) AS n FROM rest_checks WHERE company_id = ? AND branch_id = ?').get(s.companyId, s.branchId) as { n: number }).n) + 1;
      const r = this.db.prepare('INSERT INTO rest_checks(company_id,branch_id,check_no,table_id,channel,covers,customer_name,waiter,business_date,service_charge_bp) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id')
        .get(s.companyId, s.branchId, no, i.tableId ?? null, channel, Math.max(0, i.covers ?? 1), i.customerName ?? '', actor, today(), ch.service_charge_bp) as { id: string };
      this.core.audit.append(actor, 'restCheck.open', 'rest_check', r.id, { no });
      return this.check(r.id);
    });
  }
  private checkRow(id: string): Row {
    const r = this.db.prepare('SELECT * FROM rest_checks WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!r) throw notFound('Check');
    return r;
  }
  private openCheckRow(id: string): Row { const c = this.checkRow(id); if (c.status !== 'open') throw badState(`Check #${c.check_no} is ${c.status}`); return c; }
  check(id: string) {
    const c = this.checkRow(id);
    const lines = (this.db.prepare('SELECT * FROM rest_check_lines WHERE check_id = ? ORDER BY line_no').all(id) as Row[]).map((l) => ({ ...l, modifiers: JSON.parse(l.modifiers_json) }));
    const payments = this.db.prepare(`SELECT id, method, amount_minor, tendered_minor, tip_minor, reference, status, created_by FROM rest_payments WHERE check_id = ? ORDER BY created_at`).all(id) as Row[];
    const paid = payments.filter((p) => p.status === 'ok').reduce((a, p) => a + p.amount_minor, 0);
    const table = c.table_id ? (this.db.prepare('SELECT number FROM dining_tables WHERE id = ?').get(c.table_id) as { number: string }).number : null;
    return { ...c, tableNumber: table, lines, payments, paidMinor: paid, dueMinor: c.status === 'open' ? Math.max(0, c.total_minor - paid) : 0 };
  }
  openChecks() {
    const s = this.sc();
    return (this.db.prepare(`SELECT c.id, c.check_no, c.channel, c.waiter, c.total_minor, c.covers, c.opened_at, t.number AS table_number FROM rest_checks c LEFT JOIN dining_tables t ON t.id = c.table_id
      WHERE c.company_id = ? AND c.branch_id = ? AND c.status = 'open' ORDER BY c.check_no`).all(s.companyId, s.branchId)) as Row[];
  }
  addLine(i: { checkId: string; itemId: number; qty?: number; note?: string; modifierIds?: number[] }) {
    return inTx(this.db, () => {
      const c = this.openCheckRow(i.checkId);
      const it = this.db.prepare('SELECT i.*, mc.revenue_account_id AS cat_rev, mc.station AS cat_station FROM items i LEFT JOIN menu_categories mc ON mc.id = i.menu_category_id WHERE i.id = ? AND i.company_id = ?').get(i.itemId, c.company_id) as Row | undefined;
      if (!it) throw notFound('Item');
      if (!it.is_menu_item || !it.is_active) throw bad(`${it.name_ar} is not on the menu`);
      const qty = Math.round((i.qty ?? 1) * 1000);
      if (!(qty > 0) || qty > 999_000) throw bad('Quantity must be between 0.001 and 999');
      const mods: { id: number; name: string; priceMinor: number; itemId: number | null; qtyMilli: number }[] = [];
      for (const mid of [...new Set(i.modifierIds ?? [])]) {
        const m = this.db.prepare('SELECT * FROM rest_modifiers WHERE id = ? AND item_id = ? AND is_active = 1').get(mid, it.id) as Row | undefined;
        if (!m) throw bad('Unknown option for this dish');
        mods.push({ id: m.id, name: m.name_ar, priceMinor: m.price_minor, itemId: m.ingredient_item_id, qtyMilli: m.ingredient_qty_milli });
      }
      const ch = this.db.prepare('SELECT vat_bp FROM rest_channels WHERE company_id = ? AND code = ?').get(c.company_id, c.channel) as { vat_bp: number | null };
      const rev = it.cat_rev ?? it.revenue_account_id ?? this.acct(it.cat_station === 'bar' ? 'acc_beverage_sales' : 'acc_food_sales');
      const n = ((this.db.prepare('SELECT COALESCE(MAX(line_no),0) AS n FROM rest_check_lines WHERE check_id = ?').get(c.id) as { n: number }).n) + 1;
      const price = it.sale_price_minor + mods.reduce((a, m) => a + m.priceMinor, 0);
      this.db.prepare(`INSERT INTO rest_check_lines(check_id,line_no,item_id,description,qty_milli,unit_price_minor,vat_bp,revenue_account_id,station,note,modifiers_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(c.id, n, it.id, it.name_ar + (mods.length ? ` (${mods.map((m) => m.name).join('، ')})` : ''), qty, price, ch.vat_bp ?? it.vat_bp, rev, it.cat_station ?? 'kitchen', (i.note ?? '').slice(0, 200), JSON.stringify(mods));
      this.recalc(c.id);
      return this.check(c.id);
    });
  }
  /** Removes a line. Before it is sent it simply disappears (voided, no trace in stock); after it is sent only a manager may void it, and `waste` says whether the food was already made. */
  voidLine(i: { lineId: number; reason?: string; waste?: boolean }, actor: string, role: string) {
    return inTx(this.db, () => {
      const l = this.db.prepare('SELECT * FROM rest_check_lines WHERE id = ?').get(i.lineId) as Row | undefined;
      if (!l) throw notFound('Line');
      const c = this.openCheckRow(l.check_id);
      if (l.status === 'void') throw badState('Line is already void');
      const sent = l.status !== 'ordered';
      if (sent) {
        if (!this.canManage(role)) throw new LedgerError('LEDGER_FORBIDDEN', 'Voiding a line that was sent to the kitchen needs a manager');
        if (!i.reason?.trim()) throw bad('A reason is required');
      }
      this.db.prepare(`UPDATE rest_check_lines SET status = 'void', void_reason = ?, voided_by = ?, void_waste = ? WHERE id = ?`).run(i.reason ?? '', actor, sent && i.waste ? 1 : 0, l.id);
      if (sent && i.waste) this.recordConsumption(c, l, 'void');
      this.recalc(c.id);
      this.core.audit.append(actor, 'restCheck.voidLine', 'rest_check', c.id, { line: l.line_no, sent, waste: !!i.waste });
      return this.check(c.id);
    });
  }
  /** Sends every not-yet-sent line to its station; returns what was sent (grouped by station) so the caller can print or push it. */
  send(checkId: string, actor: string) {
    return inTx(this.db, () => {
      const c = this.openCheckRow(checkId);
      const lines = this.db.prepare(`SELECT id, line_no, description, qty_milli, station, note FROM rest_check_lines WHERE check_id = ? AND status = 'ordered' ORDER BY line_no`).all(c.id) as Row[];
      if (!lines.length) throw badState('Nothing new to send');
      const now = new Date().toISOString();
      for (const l of lines) this.db.prepare(`UPDATE rest_check_lines SET status = ?, sent_at = ? WHERE id = ?`).run(l.station === 'none' ? 'served' : 'sent', now, l.id);
      this.core.audit.append(actor, 'restCheck.send', 'rest_check', c.id, { lines: lines.length });
      const kitchen = lines.filter((l) => l.station !== 'none');
      const byStation: Record<string, Row[]> = {};
      for (const l of kitchen) (byStation[l.station] ??= []).push(l);
      return { checkId: c.id, checkNo: c.check_no, stations: Object.keys(byStation), byStation };
    });
  }
  /** Discount on the whole check (lineId omitted) or on one line. Comps, staff meals and anything above the configured limit need a manager. */
  discount(i: { checkId: string; lineId?: number; pct: number; kind?: DiscKind; reason?: string }, actor: string, role: string) {
    return inTx(this.db, () => {
      const c = this.openCheckRow(i.checkId);
      const bp = Math.round(i.pct * 100), kind = i.kind ?? 'discount';
      if (!(bp >= 0 && bp <= 10000)) throw bad('Percentage must be between 0 and 100');
      const mgr = this.canManage(role);
      if (bp > 0 && !mgr && (kind !== 'discount' || bp > this.limitBp())) throw new LedgerError('LEDGER_FORBIDDEN', `A manager must approve this ${kind === 'discount' ? `discount (limit ${this.limitBp() / 100}%)` : kind}`);
      if (bp > 0 && !i.reason?.trim()) throw bad('A reason is required');
      const approved = bp > 0 && mgr ? actor : null;
      if (i.lineId != null) {
        const r = this.db.prepare(`UPDATE rest_check_lines SET discount_bp = ?, discount_kind = ?, discount_approved_by = ? WHERE id = ? AND check_id = ? AND status <> 'void'`).run(bp, kind, approved, i.lineId, c.id);
        if (!r.changes) throw notFound('Line');
      } else this.db.prepare('UPDATE rest_checks SET discount_bp = ?, discount_kind = ?, discount_reason = ?, discount_approved_by = ? WHERE id = ?').run(bp, kind, i.reason ?? '', approved, c.id);
      this.recalc(c.id);
      this.core.audit.append(actor, 'restCheck.discount', 'rest_check', c.id, { bp, kind, line: i.lineId ?? null });
      return this.check(c.id);
    });
  }
  setServiceCharge(i: { checkId: string; pct: number }, actor: string) {
    const c = this.openCheckRow(i.checkId);
    const bp = Math.round(i.pct * 100); if (!(bp >= 0 && bp <= 10000)) throw bad('Percentage must be between 0 and 100');
    this.db.prepare('UPDATE rest_checks SET service_charge_bp = ? WHERE id = ?').run(bp, c.id);
    this.recalc(c.id); this.core.audit.append(actor, 'restCheck.serviceCharge', 'rest_check', c.id, { bp });
    return this.check(c.id);
  }
  /** Recomputes the check's money from its live lines. Every rounding is per line, so the ledger entry built from the same numbers always balances. */
  private recalc(checkId: string): void {
    const c = this.db.prepare('SELECT * FROM rest_checks WHERE id = ?').get(checkId) as Row;
    const lines = this.db.prepare(`SELECT * FROM rest_check_lines WHERE check_id = ? AND status <> 'void'`).all(checkId) as Row[];
    let gross = 0, disc = 0, comp = 0, staff = 0, base = 0, vat = 0;
    const bucket = (k: DiscKind, v: number) => { if (k === 'comp') comp += v; else if (k === 'staff') staff += v; else disc += v; };
    for (const l of lines) {
      const g = mulDivRound(l.qty_milli, l.unit_price_minor, 1000);
      const ld = mulDivRound(g, l.discount_bp, 10000);
      const cd = mulDivRound(g - ld, c.discount_bp, 10000);
      const after = g - ld - cd;
      gross += g; base += after; vat += mulDivRound(after, l.vat_bp, 10000);
      bucket(l.discount_kind, ld); bucket(c.discount_kind, cd);
    }
    const sc = mulDivRound(base, c.service_charge_bp, 10000);
    const taxable = this.core.settings.get('rest_service_charge_taxable') !== '0';
    const scVat = taxable && base > 0 ? mulDivRound(sc, vat, base) : 0;
    const total = base + vat + sc + scVat;
    this.db.prepare('UPDATE rest_checks SET gross_minor=?, discount_minor=?, comp_minor=?, staff_minor=?, service_charge_minor=?, vat_minor=?, total_minor=? WHERE id = ?').run(gross, disc, comp, staff, sc, vat + scVat, total, checkId);
  }

  // ───────────── payments & closing ─────────────
  pay(i: { checkId: string; method: Method; amount?: string; tendered?: string; tip?: string; reference?: string; prepaidCode?: string }, actor: string) {
    return inTx(this.db, () => {
      const c = this.openCheckRow(i.checkId);
      const sh = this.needShift(actor);
      const prev = this.db.prepare(`SELECT DISTINCT shift_id FROM rest_payments WHERE check_id = ? AND status = 'ok'`).all(c.id) as { shift_id: string }[];
      if (prev.some((p) => p.shift_id !== sh.id)) throw badState('A check cannot be paid across two shifts');
      const paid = (this.db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS v FROM rest_payments WHERE check_id = ? AND status = 'ok'`).get(c.id) as { v: number }).v;
      const due = c.total_minor - paid;
      if (due <= 0) throw badState('Nothing left to pay');
      const amount = i.amount != null && i.amount !== '' ? this.money(i.amount, 'Amount') : due;
      if (amount <= 0) throw bad('Amount must be positive');
      if (amount > due) throw bad('Amount is more than the amount due — enter the extra as a tip');
      const tip = this.money(i.tip ?? '0', 'Tip');
      let prepaidId: string | null = null, tendered = amount;
      if (i.method === 'cash' && i.tendered) { tendered = this.money(i.tendered, 'Tendered'); if (tendered < amount) throw bad('Tendered cash is less than the amount'); }
      if (i.method === 'prepaid') {
        if (tip > 0) throw bad('A tip cannot be paid from a gift card');
        const p = this.db.prepare('SELECT * FROM rest_prepaid WHERE company_id = ? AND code = ?').get(c.company_id, (i.prepaidCode ?? '').trim()) as Row | undefined;
        if (!p || p.status !== 'active') throw bad('Gift card / deposit not found or void');
        if (p.expires && p.expires < today()) throw badState('Gift card has expired');
        if (p.balance_minor < amount) throw badState(`Balance ${toDecimalString(p.balance_minor, this.mu())} is less than the amount`);
        this.db.prepare('UPDATE rest_prepaid SET balance_minor = balance_minor - ? WHERE id = ?').run(amount, p.id);
        prepaidId = p.id;
      }
      this.db.prepare('INSERT INTO rest_payments(company_id,branch_id,check_id,shift_id,method,amount_minor,tendered_minor,tip_minor,reference,prepaid_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(c.company_id, c.branch_id, c.id, sh.id, i.method, amount, tendered, tip, i.reference ?? '', prepaidId, actor);
      const changeMinor = i.method === 'cash' ? tendered - amount : 0;
      let closed = false;
      if (due - amount === 0) { this.closeCheck(c.id, actor); closed = true; }
      return { check: this.check(c.id), changeMinor, closed };
    });
  }
  /** Closes a fully-paid (or zero-total) check: bill number, shift, recipe consumption. Lines never sent are sent now so the kitchen still sees them. */
  closeCheck(checkId: string, actor: string) {
    return inTx(this.db, () => {
      const c = this.openCheckRow(checkId);
      const sh = this.needShift(actor);
      const live = this.db.prepare(`SELECT COUNT(*) AS n FROM rest_check_lines WHERE check_id = ? AND status <> 'void'`).get(c.id) as { n: number };
      if (!live.n) throw badState('An empty check cannot be closed — void it instead');
      const pays = this.db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS a, COALESCE(SUM(tip_minor),0) AS t FROM rest_payments WHERE check_id = ? AND status = 'ok'`).get(c.id) as { a: number; t: number };
      if (pays.a !== c.total_minor) throw badState(`Check is not fully paid (${toDecimalString(c.total_minor - pays.a, this.mu())} due)`);
      this.db.prepare(`UPDATE rest_check_lines SET status = 'sent', sent_at = ? WHERE check_id = ? AND status = 'ordered' AND station <> 'none'`).run(new Date().toISOString(), c.id);
      this.db.prepare(`UPDATE rest_check_lines SET status = 'served' WHERE check_id = ? AND status = 'ordered' AND station = 'none'`).run(c.id);
      const lines = this.db.prepare(`SELECT * FROM rest_check_lines WHERE check_id = ? AND status <> 'void'`).all(c.id) as Row[];
      for (const l of lines) this.recordConsumption(c, l, 'sale');
      const billNo = nextNumber(this.db, 'rest_bill', 'RB');
      this.db.prepare(`UPDATE rest_checks SET status = 'closed', closed_at = ?, closed_by = ?, bill_no = ?, shift_id = ?, tip_minor = ? WHERE id = ?`).run(new Date().toISOString(), actor, billNo, sh.id, pays.t, c.id);
      this.core.audit.append(actor, 'restCheck.close', 'rest_check', c.id, { billNo, total: c.total_minor });
      return this.check(c.id);
    });
  }
  /** Voids a whole check. Open: sent lines may be wasted. Closed: only before its Z-report; payments are voided and gift-card balances restored. */
  voidCheck(i: { checkId: string; reason: string; waste?: boolean }, actor: string) {
    return inTx(this.db, () => {
      const c = this.checkRow(i.checkId);
      if (c.status === 'void') throw badState('Check is already void');
      if (!i.reason?.trim()) throw bad('A reason is required');
      if (c.status === 'closed') {
        if (c.z_posted) throw badState('This check is already in a Z-report — it cannot be voided');
        for (const p of this.db.prepare(`SELECT * FROM rest_payments WHERE check_id = ? AND status = 'ok'`).all(c.id) as Row[]) {
          this.db.prepare(`UPDATE rest_payments SET status = 'void' WHERE id = ?`).run(p.id);
          if (p.prepaid_id) this.db.prepare('UPDATE rest_prepaid SET balance_minor = balance_minor + ? WHERE id = ?').run(p.amount_minor, p.prepaid_id);
        }
        this.db.prepare(`DELETE FROM rest_consumption WHERE check_id = ? AND posted_shift_id IS NULL AND kind = 'sale'`).run(c.id);
      } else {
        for (const l of this.db.prepare(`SELECT * FROM rest_check_lines WHERE check_id = ? AND status IN ('sent','ready','served')`).all(c.id) as Row[]) {
          this.db.prepare(`UPDATE rest_check_lines SET status = 'void', void_reason = ?, voided_by = ?, void_waste = ? WHERE id = ?`).run(i.reason, actor, i.waste ? 1 : 0, l.id);
          if (i.waste) this.recordConsumption(c, l, 'void');
        }
        this.db.prepare(`UPDATE rest_check_lines SET status = 'void', void_reason = ?, voided_by = ? WHERE check_id = ? AND status = 'ordered'`).run(i.reason, actor, c.id);
      }
      this.db.prepare(`UPDATE rest_checks SET status = 'void', void_reason = ?, voided_by = ? WHERE id = ?`).run(i.reason, actor, c.id);
      this.core.audit.append(actor, 'restCheck.void', 'rest_check', c.id, { reason: i.reason });
      return this.check(c.id);
    });
  }
  private recordConsumption(c: Row, l: Row, kind: 'sale' | 'void'): void {
    const add = (itemId: number, q: number) => { if (q > 0) this.db.prepare('INSERT INTO rest_consumption(company_id,branch_id,check_id,line_id,item_id,qty_milli,kind) VALUES (?,?,?,?,?,?,?)').run(c.company_id, c.branch_id, c.id, l.id, itemId, q, kind); };
    const r = this.db.prepare('SELECT * FROM recipes WHERE item_id = ?').get(l.item_id) as Row | undefined;
    if (r) for (const rl of this.db.prepare('SELECT * FROM recipe_lines WHERE recipe_id = ?').all(r.id) as Row[])
      add(rl.ingredient_item_id, mulDivRound(mulDivRound(l.qty_milli, rl.qty_milli, r.yield_milli), 10000 + rl.waste_bp, 10000));
    else if ((this.db.prepare('SELECT is_stock FROM items WHERE id = ?').get(l.item_id) as { is_stock: number }).is_stock) add(l.item_id, l.qty_milli);   // bottled drinks and the like are sold 1:1 from stock
    for (const m of JSON.parse(l.modifiers_json) as { itemId: number | null; qtyMilli: number }[]) if (m.itemId) add(m.itemId, mulDivRound(l.qty_milli, m.qtyMilli, 1000));
  }

  // ───────────── kitchen display (rest_check_lines) ─────────────
  kds(station?: string) {
    const s = this.sc();
    const rows = this.db.prepare(
      `SELECT l.id, l.check_id, l.line_no, l.description, l.qty_milli, l.note, l.status, l.station, l.sent_at, c.check_no, c.channel, t.number AS table_number
       FROM rest_check_lines l JOIN rest_checks c ON c.id = l.check_id LEFT JOIN dining_tables t ON t.id = c.table_id
       WHERE c.company_id = ? AND c.branch_id = ? AND c.status <> 'void' AND l.status IN ('sent','ready') AND (? IS NULL OR l.station = ?) ORDER BY l.sent_at, l.line_no`).all(s.companyId, s.branchId, station ?? null, station ?? null) as Row[];
    const tickets = new Map<string, Row>();
    for (const r of rows) {
      const k = `${r.check_id}|${r.station}|${r.sent_at}`;
      if (!tickets.has(k)) tickets.set(k, { key: k, checkId: r.check_id, checkNo: r.check_no, table: r.table_number, channel: r.channel, station: r.station, sentAt: r.sent_at, lines: [] });
      tickets.get(k)!.lines.push({ id: r.id, name: r.description, qty: r.qty_milli / 1000, note: r.note, status: r.status });
    }
    return [...tickets.values()];
  }
  setLineStatus(i: { lineId: number; status: 'ready' | 'served' }) {
    const s = this.sc();
    const l = this.db.prepare(`SELECT l.* FROM rest_check_lines l JOIN rest_checks c ON c.id = l.check_id WHERE l.id = ? AND c.branch_id = ? AND c.company_id = ?`).get(i.lineId, s.branchId, s.companyId) as Row | undefined;
    if (!l) throw notFound('Line');
    const ok = (l.status === 'sent' && (i.status === 'ready' || i.status === 'served')) || (l.status === 'ready' && i.status === 'served');
    if (!ok) throw badState(`Line cannot go from ${l.status} to ${i.status}`);
    this.db.prepare('UPDATE rest_check_lines SET status = ?, ready_at = COALESCE(ready_at, ?) WHERE id = ?').run(i.status, i.status === 'ready' ? new Date().toISOString() : null, l.id);
    return { id: l.id, checkId: l.check_id, status: i.status };
  }
  /** Marks every line of one ticket (check + station) ready or served. */
  bump(i: { checkId: string; station?: string; status: 'ready' | 'served' }) {
    return inTx(this.db, () => {
      const c = this.checkRow(i.checkId);
      const ids = (this.db.prepare(`SELECT id FROM rest_check_lines WHERE check_id = ? AND status IN ('sent','ready') AND (? IS NULL OR station = ?)`).all(c.id, i.station ?? null, i.station ?? null) as { id: number }[]).map((r) => r.id);
      for (const id of ids) { try { this.setLineStatus({ lineId: id, status: i.status }); } catch { /* ready→ready is a no-op */ } }
      return { checkId: c.id, lines: ids.length, status: i.status };
    });
  }

  // ───────────── gift cards & deposits, waste ─────────────
  sellPrepaid(i: { kind: 'gift_card' | 'deposit'; code?: string; amount: string; method: 'cash' | 'card'; customerName?: string; eventDate?: string; expires?: string }, actor: string) {
    return inTx(this.db, () => {
      const sh = this.needShift(actor);
      const amt = this.money(i.amount, 'Amount'); if (amt <= 0) throw bad('Amount must be positive');
      const s = this.sc();
      const code = (i.code?.trim() || nextNumber(this.db, 'rest_giftcard', i.kind === 'gift_card' ? 'GC' : 'DP', 5));
      try {
        const r = this.db.prepare('INSERT INTO rest_prepaid(company_id,branch_id,kind,code,customer_name,initial_minor,balance_minor,sold_date,method,shift_id,event_date,expires) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id')
          .get(s.companyId, s.branchId, i.kind, code, i.customerName ?? '', amt, amt, today(), i.method, sh.id, i.eventDate ?? null, i.expires ?? null) as { id: string };
        const e = this.core.journal.postNow({ date: today(), description: `${i.kind === 'gift_card' ? 'Gift card' : 'Deposit'} ${code}`, sourceType: 'rest_prepaid', sourceId: r.id,
          lines: [{ accountId: this.acct(i.method === 'cash' ? 'acc_cash' : 'acc_card_clearing'), debitMinor: amt, creditMinor: 0 }, { accountId: this.acct('acc_prepaid'), debitMinor: 0, creditMinor: amt }] }, actor);
        this.db.prepare('UPDATE rest_prepaid SET entry_id = ? WHERE id = ?').run(e.id, r.id);
        return this.db.prepare('SELECT * FROM rest_prepaid WHERE id = ?').get(r.id) as Row;
      } catch (e) { if (String((e as Error).message).includes('UNIQUE')) throw bad(`Code ${code} is already used`); throw e; }
    });
  }
  prepaid(code: string) {
    const p = this.db.prepare('SELECT * FROM rest_prepaid WHERE company_id = ? AND code = ?').get(this.sc().companyId, code.trim()) as Row | undefined;
    if (!p) throw notFound('Gift card / deposit');
    return p;
  }
  recordWaste(i: { itemId: number; qty: string; reason: (typeof WASTE_REASONS)[number]; note?: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      if (!WASTE_REASONS.includes(i.reason)) throw bad('Unknown waste reason');
      const it = this.core.inventory.getItem(i.itemId);
      const q = this.qty(i.qty), date = i.date ?? today(), s = this.sc();
      const wh = this.warehouseId();
      const out = this.core.inventory.issue({ itemId: it.id, warehouseId: wh, qtyMilli: q, date, kind: 'waste' as never, sourceType: 'rest_waste' });
      const r = this.db.prepare('INSERT INTO rest_waste(company_id,branch_id,item_id,qty_milli,value_minor,reason,waste_date,note,created_by) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id').get(s.companyId, s.branchId, it.id, q, out.valueMinor, i.reason, date, i.note ?? '', actor) as { id: string };
      if (out.valueMinor > 0) {
        const e = this.core.journal.postNow({ date, description: `Waste — ${it.nameAr} (${i.reason})`, sourceType: 'rest_waste', sourceId: r.id,
          lines: [{ accountId: this.acct('acc_waste'), debitMinor: out.valueMinor, creditMinor: 0 }, { accountId: this.acct('acc_inventory'), debitMinor: 0, creditMinor: out.valueMinor }] }, actor);
        this.db.prepare('UPDATE rest_waste SET entry_id = ? WHERE id = ?').run(e.id, r.id);
      }
      return { id: r.id, valueMinor: out.valueMinor };
    });
  }
  wasteLog(from?: string, to?: string) {
    const s = this.sc();
    return this.db.prepare(`SELECT w.*, i.name_ar FROM rest_waste w JOIN items i ON i.id = w.item_id WHERE w.company_id = ? AND w.branch_id = ? AND w.waste_date BETWEEN ? AND ? ORDER BY w.waste_date DESC, w.id`).all(s.companyId, s.branchId, from ?? '0000-01-01', to ?? '9999-12-31') as Row[];
  }

  // ───────────── Z-report ─────────────
  /** Closes the caller's shift: consumption → stock & COGS/waste, one revenue entry for the shift's closed checks, cash over/short, gap-free Z number. */
  closeShift(i: { countedCash: string; allowOpenChecks?: boolean; notes?: string }, actor: string) {
    return inTx(this.db, () => {
      const sh = this.needShift(actor), s = this.sc();
      const counted = this.money(i.countedCash, 'Counted cash');
      const open = this.db.prepare(`SELECT c.id, c.check_no, (SELECT COUNT(*) FROM rest_payments p WHERE p.check_id = c.id AND p.status = 'ok') AS pays FROM rest_checks c WHERE c.company_id = ? AND c.branch_id = ? AND c.status = 'open'`).all(s.companyId, s.branchId) as Row[];
      if (open.some((c) => c.pays > 0)) throw badState('A check with a partial payment is still open — finish or void it before closing the shift');
      if (open.length && !i.allowOpenChecks) throw badState(`${open.length} open check(s) — settle them or close the shift with "carry over open checks"`);
      const date = sh.business_date;
      // 1. stock usage from recipes → COGS and waste
      const { cogs, waste, shortfalls } = this.postConsumption(sh, date, actor);
      // 2. revenue for the checks closed in this shift
      const checks = this.db.prepare(`SELECT * FROM rest_checks WHERE shift_id = ? AND status = 'closed' AND z_posted = 0`).all(sh.id) as Row[];
      const pays = this.db.prepare(`SELECT p.method, SUM(p.amount_minor) AS amt, SUM(p.tip_minor) AS tips FROM rest_payments p JOIN rest_checks c ON c.id = p.check_id WHERE c.shift_id = ? AND c.status = 'closed' AND c.z_posted = 0 AND p.status = 'ok' GROUP BY p.method`).all(sh.id) as Row[];
      const revBy = this.db.prepare(`SELECT l.revenue_account_id AS acc, SUM(CAST(ROUND(l.qty_milli * l.unit_price_minor / 1000.0) AS INTEGER)) AS g FROM rest_check_lines l JOIN rest_checks c ON c.id = l.check_id WHERE c.shift_id = ? AND c.status = 'closed' AND c.z_posted = 0 AND l.status <> 'void' GROUP BY l.revenue_account_id`).all(sh.id) as Row[];
      const sum = (k: string) => checks.reduce((a, c) => a + c[k], 0);
      const gross = sum('gross_minor'), disc = sum('discount_minor'), comp = sum('comp_minor'), staff = sum('staff_minor'), sc = sum('service_charge_minor'), vat = sum('vat_minor'), total = sum('total_minor'), tips = pays.reduce((a, r) => a + r.tips, 0);
      let revEntryId: string | null = null;
      if (checks.length) {
        const lines = new Map<string, { accountId: number; d: number; c: number }>();
        const put = (accountId: number, d: number, c: number) => { if (!d && !c) return; const k = String(accountId); const x = lines.get(k) ?? { accountId, d: 0, c: 0 }; x.d += d; x.c += c; lines.set(k, x); };
        const MACC: Record<string, string> = { cash: 'acc_cash', card: 'acc_card_clearing', delivery: 'acc_delivery_recv', prepaid: 'acc_prepaid' };
        for (const p of pays) put(this.acct(MACC[p.method]!), p.amt + p.tips, 0);
        put(this.acct('acc_discounts'), disc, 0); put(this.acct('acc_comps'), comp, 0); put(this.acct('acc_staff_meals'), staff, 0);
        // revenue per account is recomputed from line rounding; the header gross is the same sum, so a difference can only be rounding of a 0.5 tie — absorbed in the first account
        let revSum = 0; for (const r of revBy) revSum += r.g;
        const drift = gross - revSum;
        revBy.forEach((r, idx) => put(r.acc, 0, r.g + (idx === 0 ? drift : 0)));
        put(this.acct(this.core.settings.get('rest_service_charge_as') === 'revenue' ? 'acc_service_revenue' : 'acc_tips_payable'), 0, sc);
        put(this.acct('acc_vat_out'), 0, vat); put(this.acct('acc_tips_payable'), 0, tips);
        const e = this.core.journal.postNow({ date, description: `Z-report — ${checks.length} checks`, sourceType: 'rest_z', sourceId: sh.id, lines: [...lines.values()].map((x) => ({ accountId: x.accountId, debitMinor: x.d, creditMinor: x.c })) }, actor);
        revEntryId = e.id;
        this.db.prepare(`UPDATE rest_checks SET z_posted = 1 WHERE shift_id = ? AND status = 'closed' AND z_posted = 0`).run(sh.id);
      }
      // 3. drawer
      const expected = this.expectedCash(sh);
      const over = counted - expected;
      if (over !== 0) {
        const os = this.overShortAccountId();
        this.core.journal.postNow({ date, description: `Cash ${over > 0 ? 'over' : 'short'} — shift`, sourceType: 'rest_over_short', sourceId: sh.id,
          lines: over > 0 ? [{ accountId: this.acct('acc_cash'), debitMinor: over, creditMinor: 0 }, { accountId: os, debitMinor: 0, creditMinor: over }] : [{ accountId: os, debitMinor: -over, creditMinor: 0 }, { accountId: this.acct('acc_cash'), debitMinor: 0, creditMinor: -over }] }, actor);
      }
      // 4. numbering + freeze
      const zn = ((this.db.prepare(`SELECT COUNT(*) AS n FROM rest_shifts WHERE company_id = ? AND branch_id = ? AND z_no IS NOT NULL`).get(s.companyId, s.branchId) as { n: number }).n) + 1;
      const zNo = `Z-${String(zn).padStart(6, '0')}`;
      const voided = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total_minor),0) AS v FROM rest_checks WHERE company_id = ? AND branch_id = ? AND status = 'void' AND business_date = ?`).get(s.companyId, s.branchId, date) as Row;
      const net = gross - disc - comp - staff;
      const zjson = {
        zNo, businessDate: date, openedBy: sh.opened_by, checks: checks.length, covers: sum('covers'), grossMinor: gross, discountMinor: disc, compMinor: comp, staffMinor: staff, netSalesMinor: net,
        serviceChargeMinor: sc, vatMinor: vat, totalMinor: total, tipsMinor: tips, byMethod: Object.fromEntries(pays.map((p) => [p.method, p.amt])), cogsMinor: cogs, wasteMinor: waste,
        foodCostBp: net > 0 ? mulDivRound(cogs, 10000, net) : null, voidedChecks: voided.n, voidedMinor: voided.v, shortfalls,
        openingFloatMinor: sh.opening_float_minor, expectedCashMinor: expected, countedCashMinor: counted, overShortMinor: over
      };
      this.db.prepare(`UPDATE rest_shifts SET status='closed', closed_by=?, closed_at=?, counted_cash_minor=?, expected_cash_minor=?, over_short_minor=?, z_no=?, z_entry_id=?, cogs_minor=?, waste_minor=?, z_json=?, notes=? WHERE id=?`)
        .run(actor, new Date().toISOString(), counted, expected, over, zNo, revEntryId, cogs, waste, JSON.stringify(zjson), i.notes ?? '', sh.id);
      this.core.audit.append(actor, 'restShift.close', 'rest_shift', sh.id, { zNo, over });
      return this.zReport(sh.id);
    });
  }
  private overShortAccountId(): number {
    const code = this.core.settings.get('acc_cash_over_short') ?? '5216';
    const a = this.db.prepare('SELECT id FROM accounts WHERE company_id = ? AND code = ?').get(this.sc().companyId, code) as { id: number } | undefined;
    if (!a) throw bad(`Cash over/short account ${code} does not exist`);
    return a.id;
  }
  private postConsumption(sh: Row, date: string, actor: string): { cogs: number; waste: number; shortfalls: { itemId: number; qtyMilli: number }[] } {
    const s = this.sc(), wh = this.warehouseId();
    const rows = this.db.prepare(`SELECT item_id, kind, SUM(qty_milli) AS q FROM rest_consumption WHERE company_id = ? AND branch_id = ? AND posted_shift_id IS NULL GROUP BY item_id, kind ORDER BY item_id, kind`).all(s.companyId, s.branchId) as Row[];
    let cogs = 0, waste = 0; const shortfalls: { itemId: number; qtyMilli: number }[] = [];
    for (const r of rows) {
      const avail = Math.min(r.q, this.core.inventory.levelOf(r.item_id, wh), this.core.inventory.stockOf(r.item_id).qtyMilli);
      if (avail > 0) {
        const out = this.core.inventory.issue({ itemId: r.item_id, warehouseId: wh, qtyMilli: avail, date, kind: (r.kind === 'sale' ? 'restaurant_usage' : 'waste') as never, sourceType: 'rest_z', sourceId: sh.id });
        if (r.kind === 'sale') cogs += out.valueMinor; else waste += out.valueMinor;
      }
      if (r.q > avail) {                                                                  // sold without stock on hand: never blocks the till, but it is reported
        const short = r.q - avail;
        this.db.prepare('INSERT INTO rest_usage_shortfalls(shift_id,item_id,qty_milli,est_value_minor) VALUES (?,?,?,?)').run(sh.id, r.item_id, short, mulDivRound(this.core.inventory.avgUnitCost(r.item_id), short, 1000));
        shortfalls.push({ itemId: r.item_id, qtyMilli: short });
      }
    }
    this.db.prepare('UPDATE rest_consumption SET posted_shift_id = ? WHERE company_id = ? AND branch_id = ? AND posted_shift_id IS NULL').run(sh.id, s.companyId, s.branchId);
    if (cogs + waste > 0) {
      const lines: { accountId: number; debitMinor: number; creditMinor: number }[] = [];
      if (cogs) lines.push({ accountId: this.acct('acc_cogs'), debitMinor: cogs, creditMinor: 0 });
      if (waste) lines.push({ accountId: this.acct('acc_waste'), debitMinor: waste, creditMinor: 0 });
      lines.push({ accountId: this.acct('acc_inventory'), debitMinor: 0, creditMinor: cogs + waste });
      const e = this.core.journal.postNow({ date, description: 'Recipe consumption (Z-report)', sourceType: 'rest_cogs', sourceId: sh.id, lines }, actor);
      this.db.prepare('UPDATE rest_shifts SET cogs_entry_id = ? WHERE id = ?').run(e.id, sh.id);
    }
    return { cogs, waste, shortfalls };
  }
  zReport(shiftId: string) {
    const sh = this.shift(shiftId);
    return { shiftId: sh.id, status: sh.status, zNo: sh.z_no, z: sh.z_json ? JSON.parse(sh.z_json) : null, live: sh.status === 'open' ? this.liveTotals(sh) : null };
  }
  zReportHtml(shiftId: string): string {
    const r = this.zReport(shiftId); if (!r.z) throw badState('The shift is still open');
    const z = r.z, mu = this.mu(), m = (v: number) => esc(toDecimalString(v, mu));
    const row = (a: string, v: string) => `<tr><td>${esc(a)}</td><td class="n">${v}</td></tr>`;
    return `<!doctype html><html dir="rtl" lang="ar"><meta charset="utf-8"><title>${esc(z.zNo)}</title><style>body{font-family:sans-serif;max-width:420px;margin:16px auto}table{width:100%;border-collapse:collapse}td{padding:3px 0;border-bottom:1px solid #ddd}.n{text-align:left;direction:ltr}h2{text-align:center}</style>
<h2>تقرير Z · ${esc(z.zNo)}</h2><p>${esc(z.businessDate)} — ${esc(z.openedBy)}</p><table>
${row('عدد الفواتير', String(z.checks))}${row('المبيعات الإجمالية', m(z.grossMinor))}${row('خصومات', m(z.discountMinor))}${row('مجاملات', m(z.compMinor))}${row('وجبات موظفين', m(z.staffMinor))}${row('صافي المبيعات', m(z.netSalesMinor))}
${row('رسوم الخدمة', m(z.serviceChargeMinor))}${row('الضريبة', m(z.vatMinor))}${row('الإجمالي المحصّل', m(z.totalMinor))}${row('إكراميات', m(z.tipsMinor))}
${Object.entries(z.byMethod as Record<string, number>).map(([k, v]) => row(`دفع: ${k}`, m(v))).join('')}
${row('تكلفة المواد', m(z.cogsMinor))}${row('هالك', m(z.wasteMinor))}${row('نسبة تكلفة الطعام', z.foodCostBp == null ? '—' : `${(z.foodCostBp / 100).toFixed(1)}%`)}
${row('عهدة الافتتاح', m(z.openingFloatMinor))}${row('المتوقع في الصندوق', m(z.expectedCashMinor))}${row('المعدود', m(z.countedCashMinor))}${row('زيادة/عجز', m(z.overShortMinor))}</table></html>`;
  }

  // ───────────── tips ─────────────
  /** Splits the shift's tip pool (tips, plus the service charge when it is held as a liability for staff) by points. */
  distributeTips(i: { shiftId: string; shares: { employeeId: number; points: number }[] }, actor: string) {
    return inTx(this.db, () => {
      const sh = this.shift(i.shiftId);
      if (sh.status !== 'closed') throw badState('Close the shift first');
      if (this.db.prepare(`SELECT 1 FROM rest_tip_distributions WHERE shift_id = ? AND status = 'paid'`).get(sh.id)) throw badState('Tips of this shift were already paid');
      if (!i.shares?.length) throw bad('At least one employee is required');
      const z = JSON.parse(sh.z_json);
      const pool = z.tipsMinor + (this.core.settings.get('rest_service_charge_as') === 'revenue' ? 0 : z.serviceChargeMinor);
      const totalPts = i.shares.reduce((a, x) => a + x.points, 0);
      if (!i.shares.every((x) => Number.isInteger(x.points) && x.points > 0) || new Set(i.shares.map((x) => x.employeeId)).size !== i.shares.length) throw bad('Points must be positive integers and each employee appears once');
      this.db.prepare(`DELETE FROM rest_tip_distributions WHERE shift_id = ?`).run(sh.id);
      let left = pool;
      i.shares.forEach((x, idx) => {
        if (!this.db.prepare('SELECT 1 FROM employees WHERE id = ? AND company_id = ?').get(x.employeeId, this.sc().companyId)) throw notFound('Employee');
        const amt = idx === i.shares.length - 1 ? left : mulDivRound(pool, x.points, totalPts);
        left -= amt;
        this.db.prepare('INSERT INTO rest_tip_distributions(shift_id,employee_id,points,amount_minor) VALUES (?,?,?,?)').run(sh.id, x.employeeId, x.points, amt);
      });
      this.core.audit.append(actor, 'restTips.distribute', 'rest_shift', sh.id, { pool });
      return this.tips(sh.id);
    });
  }
  tips(shiftId: string) { return this.db.prepare('SELECT d.*, e.name_ar FROM rest_tip_distributions d JOIN employees e ON e.id = d.employee_id WHERE d.shift_id = ? ORDER BY d.id').all(shiftId) as Row[]; }
  payTips(i: { shiftId: string; method: 'cash' | 'bank' }, actor: string) {
    return inTx(this.db, () => {
      const rows = this.db.prepare(`SELECT * FROM rest_tip_distributions WHERE shift_id = ? AND status = 'pending'`).all(i.shiftId) as Row[];
      if (!rows.length) throw badState('No pending tip distribution');
      const total = rows.reduce((a, r) => a + r.amount_minor, 0);
      let entryId: string | null = null;
      if (total > 0) entryId = this.core.journal.postNow({ date: today(), description: `Tip payout — ${this.shift(i.shiftId).z_no}`, sourceType: 'rest_tips', sourceId: i.shiftId,
        lines: [{ accountId: this.acct('acc_tips_payable'), debitMinor: total, creditMinor: 0 }, { accountId: this.acct(i.method === 'cash' ? 'acc_cash' : 'acc_bank'), debitMinor: 0, creditMinor: total }] }, actor).id;
      this.db.prepare(`UPDATE rest_tip_distributions SET status = 'paid', paid_entry_id = ?, paid_at = ? WHERE shift_id = ? AND status = 'pending'`).run(entryId, new Date().toISOString(), i.shiftId);
      return { paidMinor: total, entryId };
    });
  }

  // ───────────── reports ─────────────
  salesReport(from: string, to: string) {
    const s = this.sc();
    const by = (col: string) => this.db.prepare(`SELECT ${col} AS k, COUNT(*) AS checks, COALESCE(SUM(gross_minor - discount_minor - comp_minor - staff_minor),0) AS net, COALESCE(SUM(total_minor),0) AS total FROM rest_checks WHERE company_id = ? AND branch_id = ? AND status = 'closed' AND business_date BETWEEN ? AND ? GROUP BY ${col} ORDER BY net DESC`).all(s.companyId, s.branchId, from, to) as Row[];
    const top = this.db.prepare(`SELECT l.description, SUM(l.qty_milli) AS qty_milli FROM rest_check_lines l JOIN rest_checks c ON c.id = l.check_id WHERE c.company_id = ? AND c.branch_id = ? AND c.status = 'closed' AND c.business_date BETWEEN ? AND ? AND l.status <> 'void' GROUP BY l.item_id ORDER BY qty_milli DESC LIMIT 10`).all(s.companyId, s.branchId, from, to) as Row[];
    return { byChannel: by('channel'), byDay: by('business_date'), topItems: top };
  }
}
