import type { DB } from '../db';
import { currentScope } from '../db/scope';
import { mulDivRound, parseMoney, toDecimalString } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService } from './journal.service';
import { InvoicesService, type InvoiceLineInput } from './invoices.service';
import { PosService } from './pos.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';

export type Tender = 'cash' | 'card' | 'bank';
export interface Shift {
  id: number; terminalKey: string; cashier: string; status: 'open' | 'closed'; openedAt: string; openingFloatMinor: number;
  closedAt: string | null; closedBy: string | null; expectedCashMinor: number | null; countedCashMinor: number | null; varianceMinor: number | null; notes: string;
}
interface ShiftRow { id: number; terminal_key: string; cashier: string; status: 'open' | 'closed'; opened_at: string; opening_float_minor: number; closed_at: string | null; closed_by: string | null; expected_cash_minor: number | null; counted_cash_minor: number | null; variance_minor: number | null; notes: string; journal_entry_id: string | null }
const toShift = (r: ShiftRow): Shift => ({ id: r.id, terminalKey: r.terminal_key, cashier: r.cashier, status: r.status, openedAt: r.opened_at, openingFloatMinor: r.opening_float_minor, closedAt: r.closed_at, closedBy: r.closed_by, expectedCashMinor: r.expected_cash_minor, countedCashMinor: r.counted_cash_minor, varianceMinor: r.variance_minor, notes: r.notes });

/** Default ceiling for a cashier's line discount (percent). A user holding `pos.discount` may exceed it. */
export const DEFAULT_MAX_DISCOUNT_PCT = 10;

/**
 * Retail workflow on top of PosService: shifts with drawer reconciliation, hold/resume, returns with refund and discount limits.
 * Everything that moves money in one step is one transaction (sale + tenders, return + refund, close + variance entry).
 */
export class StoreService {
  constructor(private db: DB, private settings: SettingsService, private audit: AuditService, private journal: JournalService, private invoices: InvoicesService, private pos: PosService) {}

  private terminalKey(): string { try { return currentScope().terminalId ?? '-'; } catch { return '-'; } }
  private scope() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private mu(): number { return this.settings.base().minorUnits; }
  private requireShift(): boolean { return this.settings.get('store_require_shift') === '1'; }
  maxDiscountPct(): number { const v = Number(this.settings.get('pos_max_discount_pct') ?? DEFAULT_MAX_DISCOUNT_PCT); return Number.isFinite(v) && v >= 0 && v <= 100 ? v : DEFAULT_MAX_DISCOUNT_PCT; }

  // ───────────── shifts ─────────────
  openShift(i: { float?: string; notes?: string }, actor = 'system'): Shift {
    return inTx(this.db, () => {
      const s = this.scope();
      if (this.openRow()) throw badState('A shift is already open on this terminal — close it first');
      let float = 0; try { float = i.float ? parseMoney(i.float, this.mu()) : 0; } catch (e) { throw bad((e as Error).message); }
      if (float < 0) throw bad('Opening float cannot be negative');
      const r = this.db.prepare(`INSERT INTO store_shifts(company_id,branch_id,terminal_key,cashier,opening_float_minor,notes) VALUES (?,?,?,?,?,?)`).run(s.companyId, s.branchId, this.terminalKey(), actor, float, i.notes ?? '');
      this.audit.append(actor, 'shift.open', 'shift', Number(r.lastInsertRowid), { float });
      return this.shift(Number(r.lastInsertRowid));
    });
  }
  private openRow(): ShiftRow | undefined {
    const s = this.scope();
    return this.db.prepare(`SELECT * FROM store_shifts WHERE company_id = ? AND branch_id = ? AND terminal_key = ? AND status = 'open'`).get(s.companyId, s.branchId, this.terminalKey()) as ShiftRow | undefined;
  }
  currentShift(): (Shift & { summary: ShiftSummary }) | null { const r = this.openRow(); return r ? { ...toShift(r), summary: this.summary(r.id) } : null; }
  shift(id: number): Shift {
    const r = this.db.prepare('SELECT * FROM store_shifts WHERE id = ? AND company_id = ?').get(id, this.scope().companyId) as ShiftRow | undefined;
    if (!r) throw notFound(`Shift ${id}`);
    return toShift(r);
  }
  listShifts(limit = 50): Shift[] {
    const s = this.scope();
    return (this.db.prepare('SELECT * FROM store_shifts WHERE company_id = ? AND branch_id = ? ORDER BY id DESC LIMIT ?').all(s.companyId, s.branchId, Math.min(limit, 500)) as ShiftRow[]).map(toShift);
  }

  /** Z-report numbers of one shift. Expected cash = float + cash sales − cash refunds. */
  summary(shiftId: number): ShiftSummary {
    const sh = this.shift(shiftId);
    const rows = this.db.prepare('SELECT kind, method, SUM(amount_minor) AS amt, COUNT(*) AS n FROM store_tenders WHERE shift_id = ? GROUP BY kind, method').all(shiftId) as { kind: 'sale' | 'refund'; method: Tender; amt: number; n: number }[];
    const sum = (k: string, m?: string) => rows.filter((r) => r.kind === k && (!m || r.method === m)).reduce((a, r) => a + r.amt, 0);
    const salesByMethod = { cash: sum('sale', 'cash'), card: sum('sale', 'card'), bank: sum('sale', 'bank') };
    const refundsByMethod = { cash: sum('refund', 'cash'), card: sum('refund', 'card'), bank: sum('refund', 'bank') };
    const invs = (this.db.prepare(`SELECT DISTINCT invoice_id FROM store_tenders WHERE shift_id = ? AND kind = 'sale'`).all(shiftId) as { invoice_id: string }[]).map((r) => r.invoice_id);
    let discountMinor = 0;
    for (const id of invs) for (const l of this.db.prepare('SELECT qty_milli, unit_price_minor, net_minor FROM invoice_lines WHERE invoice_id = ?').all(id) as { qty_milli: number; unit_price_minor: number; net_minor: number }[]) discountMinor += Math.max(0, mulDivRound(l.qty_milli, l.unit_price_minor, 1000) - l.net_minor);
    const returns = this.db.prepare('SELECT COUNT(*) AS n FROM store_refunds WHERE shift_id = ?').get(shiftId) as { n: number };
    return {
      shiftId, openingFloatMinor: sh.openingFloatMinor, salesByMethod, refundsByMethod, salesCount: invs.length, returnsCount: returns.n, discountMinor,
      salesTotalMinor: salesByMethod.cash + salesByMethod.card + salesByMethod.bank, refundsTotalMinor: refundsByMethod.cash + refundsByMethod.card + refundsByMethod.bank,
      expectedCashMinor: sh.openingFloatMinor + salesByMethod.cash - refundsByMethod.cash
    };
  }

  /** Counts the drawer, books any difference to the cash over/short account and closes the shift. A blind count is possible: the UI may hide `expected` until counted. */
  closeShift(i: { shiftId?: number; counted: string; date: string; notes?: string }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const row = i.shiftId != null ? (this.db.prepare('SELECT * FROM store_shifts WHERE id = ? AND company_id = ?').get(i.shiftId, this.scope().companyId) as ShiftRow | undefined) : this.openRow();
      if (!row) throw notFound('Open shift');
      if (row.status !== 'open') throw badState('Shift is already closed');
      let counted: number; try { counted = parseMoney(i.counted, this.mu()); } catch (e) { throw bad((e as Error).message); }
      if (counted < 0) throw bad('Counted cash cannot be negative');
      const sum = this.summary(row.id);
      const variance = counted - sum.expectedCashMinor;
      let entryId: string | null = null;
      if (variance !== 0) {
        const cash = this.settings.accountId('acc_cash'), os = this.overShortAccount();
        const amt = Math.abs(variance);
        const e = this.journal.postNow({
          date: i.date, description: `${variance < 0 ? 'Cash shortage' : 'Cash overage'} — shift #${row.id} (${row.cashier})`, sourceType: 'store_shift', sourceId: String(row.id),
          lines: variance < 0 ? [{ accountId: os, debitMinor: amt, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: amt }] : [{ accountId: cash, debitMinor: amt, creditMinor: 0 }, { accountId: os, debitMinor: 0, creditMinor: amt }]
        }, actor);
        entryId = e.id;
      }
      this.db.prepare(`UPDATE store_shifts SET status = 'closed', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), closed_by = ?, expected_cash_minor = ?, counted_cash_minor = ?, variance_minor = ?, journal_entry_id = ?, notes = ? WHERE id = ?`)
        .run(actor, sum.expectedCashMinor, counted, variance, entryId, i.notes ?? row.notes, row.id);
      this.audit.append(actor, 'shift.close', 'shift', row.id, { expected: sum.expectedCashMinor, counted, variance });
      return { shift: this.shift(row.id), summary: sum, varianceMinor: variance, entryId };
    });
  }
  private overShortAccount(): number {
    const existing = this.settings.get('acc_cash_over_short');
    const cid = this.scope().companyId;
    const find = (code: string) => (this.db.prepare('SELECT id FROM accounts WHERE code = ? AND company_id = ?').get(code, cid) as { id: number } | undefined)?.id;
    if (existing) { const id = find(existing); if (id) return id; }
    let id = find('5211');
    if (!id) {
      const parent = find('5');
      id = Number(this.db.prepare(`INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES ('5211','فروقات الصندوق (عجز وزيادة)','Cash over / short','expense',?,1)`).run(parent ?? null).lastInsertRowid);
    }
    this.settings.set('acc_cash_over_short', '5211');
    return id;
  }

  // ───────────── sale (shift + discount rules around PosService.checkout) ─────────────
  checkout(i: { contactId?: number; date: string; lines: InvoiceLineInput[]; payments: { method: Tender; amount: string }[] }, actor = 'system', opts: { canOverrideDiscount?: boolean } = {}) {
    return inTx(this.db, () => {
      const shift = this.openRow();
      if (!shift && this.requireShift()) throw badState('Open a shift before selling');
      const max = this.maxDiscountPct();
      for (const l of i.lines) {
        const d = l.discountPct ? Number(l.discountPct) : 0;
        if (!Number.isFinite(d) || d < 0 || d > 100) throw bad('Invalid discount');
        if (d > max && !opts.canOverrideDiscount) throw new LedgerError('LEDGER_FORBIDDEN', `Discount ${d}% is above the ${max}% limit — a manager must approve it`);
      }
      const r = this.pos.checkout(i, actor);
      if (shift) {
        let cashLeft = r.invoice.totalMinor;      // what each tender actually settled (change is not income)
        for (const p of r.receipts) { const amt = Math.min(p.amountMinor, cashLeft); cashLeft -= amt; if (amt > 0) this.tender(shift.id, 'sale', p.method as Tender, amt, r.invoice.id); }
      }
      return { ...r, shiftId: shift?.id ?? null };
    });
  }
  private tender(shiftId: number, kind: 'sale' | 'refund', method: Tender, amount: number, invoiceId: string) {
    this.db.prepare('INSERT INTO store_tenders(shift_id,kind,method,amount_minor,invoice_id) VALUES (?,?,?,?,?)').run(shiftId, kind, method, amount, invoiceId);
  }

  // ───────────── hold / resume ─────────────
  hold(i: { label?: string; contactId?: number; lines: { itemId: number; qty: string; discountPct?: string }[] }, actor = 'system') {
    if (!i.lines.length) throw bad('Nothing to hold');
    const s = this.scope();
    const r = this.db.prepare('INSERT INTO store_held_sales(company_id,branch_id,terminal_key,cashier,label,contact_id,payload_json) VALUES (?,?,?,?,?,?,?)')
      .run(s.companyId, s.branchId, this.terminalKey(), actor, (i.label ?? '').slice(0, 80), i.contactId ?? null, JSON.stringify(i.lines));
    this.audit.append(actor, 'pos.hold', 'held_sale', Number(r.lastInsertRowid), { lines: i.lines.length });
    return this.held(Number(r.lastInsertRowid));
  }
  private held(id: number) {
    const r = this.db.prepare('SELECT * FROM store_held_sales WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.scope().companyId, this.scope().branchId) as { id: number; terminal_key: string; cashier: string; label: string; contact_id: number | null; payload_json: string; created_at: string } | undefined;
    if (!r) throw notFound(`Held sale ${id}`);
    return { id: r.id, terminalKey: r.terminal_key, cashier: r.cashier, label: r.label, contactId: r.contact_id, createdAt: r.created_at, lines: JSON.parse(r.payload_json) as { itemId: number; qty: string; discountPct?: string }[] };
  }
  listHeld() {
    const s = this.scope();
    return (this.db.prepare('SELECT id FROM store_held_sales WHERE company_id = ? AND branch_id = ? ORDER BY id').all(s.companyId, s.branchId) as { id: number }[]).map((r) => this.held(r.id));
  }
  /** Returns the cart and removes the hold, so a held sale can be resumed exactly once (on any terminal of the branch). Prices are re-read at checkout. */
  resume(id: number, actor = 'system') {
    return inTx(this.db, () => { const h = this.held(id); this.db.prepare('DELETE FROM store_held_sales WHERE id = ?').run(id); this.audit.append(actor, 'pos.resume', 'held_sale', id, {}); return h; });
  }
  discardHold(id: number, actor = 'system') { this.held(id); this.db.prepare('DELETE FROM store_held_sales WHERE id = ?').run(id); this.audit.append(actor, 'pos.holdDiscard', 'held_sale', id, {}); return true; }

  // ───────────── returns ─────────────
  /** Finds a receipt by invoice number or id and says how much of each line can still be returned. */
  lookupSale(ref: string) {
    const row = this.db.prepare(`SELECT id FROM invoices WHERE (number = ? OR id = ?) AND kind = 'sales' AND status = 'issued' AND company_id = ?`).get(ref, ref, this.scope().companyId) as { id: string } | undefined;
    if (!row) throw notFound(`Sale ${ref}`);
    const inv = this.invoices.get(row.id);
    const done = this.returnedQty(row.id);
    return { ...inv, lines: inv.lines.map((l) => ({ ...l, returnedMilli: l.itemId != null ? done.get(l.itemId) ?? 0 : 0, returnableMilli: l.itemId != null ? l.qtyMilli - (done.get(l.itemId) ?? 0) : 0 })) };
  }
  private returnedQty(invoiceId: string): Map<number, number> {
    const m = new Map<number, number>();
    for (const r of this.db.prepare(`SELECT il.item_id, SUM(il.qty_milli) AS q FROM invoice_lines il JOIN invoices c ON c.id = il.invoice_id WHERE c.related_invoice_id = ? AND c.kind = 'sales_return' AND c.status = 'issued' AND il.item_id IS NOT NULL GROUP BY il.item_id`).all(invoiceId) as { item_id: number; q: number }[]) m.set(r.item_id, r.q);
    return m;
  }

  /** Credit note for part or all of a sale at the price, discount and VAT of the original lines, restock, and the refund to the customer. */
  returnSale(i: { invoiceId: string; lines: { itemId: number; qty: string }[]; method: Tender; date: string; reason?: string }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    if (!i.lines.length) throw bad('Choose what is returned');
    return inTx(this.db, () => {
      const orig = this.invoices.get(i.invoiceId);
      if (orig.kind !== 'sales' || orig.status !== 'issued') throw bad('Only issued sales can be returned');
      if (orig.currency !== this.settings.base().code) throw bad('POS returns support base-currency sales only');
      const shift = this.openRow();
      if (i.method === 'cash' && !shift && this.requireShift()) throw badState('Open a shift before refunding cash');
      const mu = this.mu();
      const done = this.returnedQty(orig.id);
      const lines: InvoiceLineInput[] = [];
      const wanted = new Map<number, number>();
      for (const l of i.lines) { let q: number; try { q = parseMoney(l.qty, 3); } catch { throw bad(`Invalid quantity ${l.qty}`); } if (q <= 0) throw bad('Returned quantity must be positive'); wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + q); }
      for (const [itemId, qty] of wanted) {
        const sold = orig.lines.filter((l) => l.itemId === itemId);
        if (!sold.length) throw bad('Item was not on the original sale');
        const soldQty = sold.reduce((s, l) => s + l.qtyMilli, 0);
        const avail = soldQty - (done.get(itemId) ?? 0);
        if (qty > avail) throw bad(`Return exceeds what was sold: ${toDecimalString(avail, 3)} still returnable`);
        let left = qty;
        for (const l of sold) {
          if (left <= 0) break;
          const q = Math.min(left, l.qtyMilli); left -= q;
          lines.push({ itemId, qty: toDecimalString(q, 3), unitPrice: toDecimalString(l.unitPriceMinor, mu), discountPct: String(l.discountBp / 100), vatPct: String(l.vatBp / 100), warehouseId: l.warehouseId ?? undefined });
        }
      }
      const cn = this.invoices.createDraft({ kind: 'sales_return', contactId: orig.contactId, issueDate: i.date, relatedInvoiceId: orig.id, lines, notes: i.reason ?? '' }, actor);
      const issued = this.invoices.issue(cn.id, actor);
      const amount = issued.totalMinor;
      // refund: the credit note left a credit on the customer's receivable; paying it out clears it
      const ar = this.settings.accountId('acc_ar'), pay = this.settings.accountId(i.method === 'cash' ? 'acc_cash' : 'acc_bank');
      const number = nextNumber(this.db, 'store_refund', `RFD-${i.date.slice(0, 4)}`);
      const e = this.journal.postNow({ date: i.date, description: `${number} — refund ${issued.number}`, sourceType: 'store_refund', sourceId: cn.id, lines: [{ accountId: ar, debitMinor: amount, creditMinor: 0 }, { accountId: pay, debitMinor: 0, creditMinor: amount }] }, actor);
      const s = this.scope();
      const r = this.db.prepare(`INSERT INTO store_refunds(company_id,branch_id,number,return_invoice_id,contact_id,method,amount_minor,refund_date,journal_entry_id,shift_id,reason,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(s.companyId, s.branchId, number, cn.id, orig.contactId, i.method, amount, i.date, e.id, shift?.id ?? null, i.reason ?? '', actor);
      if (shift) this.tender(shift.id, 'refund', i.method, amount, cn.id);
      this.audit.append(actor, 'pos.return', 'invoice', cn.id, { original: orig.number, amount, method: i.method, refund: Number(r.lastInsertRowid) });
      return { creditNote: this.invoices.get(cn.id), refundNumber: number, refundMinor: amount, entryId: e.id };
    });
  }

  /** Printable Z-report of a shift. */
  shiftReportHtml(shiftId: number, lang: 'ar' | 'en'): { html: string; fileName: string } {
    const sh = this.shift(shiftId), sm = this.summary(shiftId), mu = this.mu();
    const t = (ar: string, en: string) => (lang === 'ar' ? ar : en);
    const m = (v: number) => toDecimalString(v, mu);
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
    const row = (a: string, b: string, strong = false) => `<tr${strong ? ' class="b"' : ''}><td>${a}</td><td class="n">${b}</td></tr>`;
    const html = `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><style>body{font-family:sans-serif;font-size:13px;margin:24px}table{border-collapse:collapse;width:100%;max-width:420px}td{padding:4px 6px;border-bottom:1px solid #ddd}.n{text-align:end;direction:ltr}.b td{font-weight:700}h1{font-size:18px}</style></head><body>
<h1>${t('تقرير إغلاق الوردية', 'Shift report (Z)')} #${sh.id}</h1><p>${esc(sh.cashier)} · ${esc(sh.openedAt.slice(0, 16).replace('T', ' '))}${sh.closedAt ? ` → ${esc(sh.closedAt.slice(0, 16).replace('T', ' '))}` : ` (${t('مفتوحة', 'open')})`}</p>
<table>${row(t('عهدة الافتتاح', 'Opening float'), m(sm.openingFloatMinor))}${row(t('مبيعات نقدية', 'Cash sales'), m(sm.salesByMethod.cash))}${row(t('مبيعات بطاقة', 'Card sales'), m(sm.salesByMethod.card))}${row(t('مبيعات تحويل', 'Bank sales'), m(sm.salesByMethod.bank))}
${row(t('مستردات نقدية', 'Cash refunds'), m(-sm.refundsByMethod.cash))}${row(t('مستردات أخرى', 'Other refunds'), m(-(sm.refundsByMethod.card + sm.refundsByMethod.bank)))}${row(t('عدد الفواتير', 'Sales'), String(sm.salesCount))}${row(t('عدد المرتجعات', 'Returns'), String(sm.returnsCount))}${row(t('إجمالي الخصومات', 'Discounts given'), m(sm.discountMinor))}
${row(t('النقد المتوقع', 'Expected cash'), m(sh.expectedCashMinor ?? sm.expectedCashMinor), true)}${sh.countedCashMinor != null ? row(t('النقد المعدود', 'Counted cash'), m(sh.countedCashMinor), true) + row(t('الفرق (سالب = عجز)', 'Difference (negative = short)'), m(sh.varianceMinor ?? 0), true) : ''}</table>
<p style="margin-top:36px">${t('توقيع الكاشير', 'Cashier')}: ________________ &nbsp; ${t('المراجع', 'Checked by')}: ________________</p></body></html>`;
    return { html, fileName: `shift-${sh.id}.pdf` };
  }
}

export interface ShiftSummary {
  shiftId: number; openingFloatMinor: number; salesByMethod: Record<Tender, number>; refundsByMethod: Record<Tender, number>; salesCount: number; returnsCount: number;
  discountMinor: number; salesTotalMinor: number; refundsTotalMinor: number; expectedCashMinor: number;
}
