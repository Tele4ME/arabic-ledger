import type { DB } from '../db';
import type { Lot } from './inventory.service';
import { idOfRow } from '../db/rowid';
import { RATE_ONE, fxConvert, lineAmounts, mulDivRound, parseMoney, parseRate, toDecimalString } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { InventoryService } from './inventory.service';
import { ContactsService } from './contacts.service';
import { buildPhase1Qr } from './zatca';
import type { VatCategory } from './inventory.service';
import type { PricingService } from './pricing.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { addDays, isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';
import { randomUUID } from 'node:crypto';

export type InvoiceKind = 'sales' | 'purchase' | 'sales_return' | 'purchase_return';
export interface InvoiceLineInput {
  itemId?: number; description?: string; qty: string; unitPrice?: string; discountPct?: string; vatPct?: string; accountId?: number; warehouseId?: number; costCenterId?: number; vatCategory?: VatCategory; lot?: Lot;
}
/** Goods documents (GRN / delivery note) that an invoice can bill instead of moving stock itself. Implemented by WarehouseService. */
export interface DocLinks {
  consumeGrn(invoiceId: string, grnId: number, itemId: number, qtyMilli: number): { valueMinor: number };
  consumeDn(invoiceId: string, dnId: number, itemId: number, qtyMilli: number): { unitCostMinor: number };
  grniAccountId(): number;
  release(invoiceId: string): void;
}
export interface InvoiceInput {
  kind: InvoiceKind; contactId: number; issueDate: string; dueDate?: string; currency?: string; fxRate?: string;
  relatedInvoiceId?: string; notes?: string; lines: InvoiceLineInput[]; sourceGrnId?: number; sourceDnId?: number;
}
export interface PreparedLine {
  itemId: number | null; description: string; qtyMilli: number; unitPriceMinor: number; discountBp: number; vatBp: number;
  accountId: number | null; warehouseId: number | null; costCenterId: number | null; vatCategory: VatCategory; lotJson: string | null; net: number; vat: number; total: number;
}
interface InvRow {
  id: string; kind: InvoiceKind; number: string; contact_id: number; issue_date: string; due_date: string | null; status: 'draft' | 'issued' | 'void';
  currency: string; fx_rate_e8: number; subtotal_minor: number; vat_minor: number; total_minor: number;
  base_subtotal_minor: number | null; base_vat_minor: number | null; base_total_minor: number | null;
  related_invoice_id: string | null; source_grn_id: number | null; source_dn_id: number | null; journal_entry_id: string | null; qr_base64: string | null; notes: string;
}
interface LineRow {
  id: string; line_no: number; item_id: number | null; description: string; qty_milli: number; unit_price_minor: number;
  discount_bp: number; vat_bp: number; net_minor: number; vat_minor: number; total_minor: number;
  account_id: number | null; warehouse_id: number | null; unit_cost_minor: number | null; cost_center_id: number | null; vat_category: VatCategory; lot_json: string | null;
}
const SALES: InvoiceKind[] = ['sales', 'sales_return'];
const PREFIX: Record<InvoiceKind, string> = { sales: 'INV', purchase: 'BILL', sales_return: 'CN', purchase_return: 'DN' };
const SOURCE: Record<InvoiceKind, string> = { sales: 'sales_invoice', purchase: 'purchase_invoice', sales_return: 'sales_return', purchase_return: 'purchase_return' };

export class InvoicesService {
  /** Set by the service container (WarehouseService) — lets an invoice bill a GRN or delivery note. */
  links?: DocLinks;
  constructor(
    private db: DB, private journal: JournalService, private inventory: InventoryService,
    private settings: SettingsService, private contacts: ContactsService, private audit: AuditService, private pricing?: PricingService
  ) {}

  /** Parses decimal-string lines into integer amounts, applying item defaults. Shared with quotations/orders. */
  prepareLines(kind: InvoiceKind | 'quote_sales' | 'quote_purchase', lines: InvoiceLineInput[], currency: string, priceListId?: number | null): PreparedLine[] {
    if (!lines?.length) throw bad('At least one line is required');
    const base = this.settings.base();
    const mu = this.settings.minorUnits(currency);
    const isSales = kind === 'sales' || kind === 'sales_return' || kind === 'quote_sales';
    return lines.map((l, i): PreparedLine => {
      const n = i + 1;
      const item = l.itemId ? this.inventory.getItem(l.itemId) : null;
      let qty: number, price: number, disc = 0, vat: number, vatCategory: VatCategory;
      try {
        qty = parseMoney(l.qty, 3);
        if (l.unitPrice !== undefined && l.unitPrice !== '') price = parseMoney(l.unitPrice, mu);
        else if (item && isSales && currency === base.code) price = this.pricing?.priceFor(priceListId, item.id, qty) ?? item.salePriceMinor;
        else throw new Error('unit price is required');
        if (l.discountPct) disc = parseMoney(l.discountPct, 2);
        vatCategory = l.vatCategory ?? item?.vatCategory ?? 'standard';
        if (vatCategory !== 'standard') {
          if (l.vatPct !== undefined && l.vatPct !== '' && parseMoney(l.vatPct, 2) !== 0) throw new Error(`a ${({ zero: 'zero-rated', exempt: 'exempt', out_of_scope: 'out-of-scope' } as Record<string, string>)[vatCategory]} line cannot carry VAT`);
          vat = 0;
        } else vat = l.vatPct !== undefined && l.vatPct !== '' ? parseMoney(l.vatPct, 2) : item ? item.vatBp : Number(this.settings.get('vat_default_bp') ?? 1500);
      } catch (e) { throw bad(`Line ${n}: ${(e as Error).message}`); }
      if (l.costCenterId != null && !this.db.prepare('SELECT 1 FROM cost_centers WHERE id = ?').get(l.costCenterId)) throw bad(`Line ${n}: cost center not found`);
      if (qty <= 0) throw bad(`Line ${n}: quantity must be greater than zero`);
      if (disc > 10000 || vat > 10000) throw bad(`Line ${n}: percentage out of range`);
      const description = (l.description?.trim() || item?.nameAr) ?? '';
      if (!description) throw bad(`Line ${n}: description or item is required`);
      const a = lineAmounts(qty, price, disc, vat);
      return { itemId: item?.id ?? null, description, qtyMilli: qty, unitPriceMinor: price, discountBp: disc, vatBp: vat,
        accountId: l.accountId ?? null, warehouseId: l.warehouseId ?? null, costCenterId: l.costCenterId ?? null, vatCategory, lotJson: l.lot ? JSON.stringify(l.lot) : null, net: a.net, vat: a.vat, total: a.total };
    });
  }

  // ───────────── drafts ─────────────
  createDraft(input: InvoiceInput, actor = 'system') {
    return inTx(this.db, () => {
      const head = this.prepareHeader(input);
      const r = this.db.prepare(
        `INSERT INTO invoices(kind,number,contact_id,issue_date,due_date,currency,fx_rate_e8,subtotal_minor,vat_minor,total_minor,related_invoice_id,notes,created_by,source_grn_id,source_dn_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(input.kind, `DRAFT-${randomUUID().slice(0, 8)}`, input.contactId, input.issueDate, head.dueDate, head.currency, head.rate,
        head.subtotal, head.vat, head.subtotal + head.vat, input.relatedInvoiceId ?? null, input.notes ?? '', actor, input.sourceGrnId ?? null, input.sourceDnId ?? null);
      const id = idOfRow(this.db, 'invoices', r.lastInsertRowid);
      this.writeLines(id, head.lines);
      this.audit.append(actor, 'invoice.createDraft', 'invoice', id, { kind: input.kind });
      return this.get(id);
    });
  }

  updateDraft(id: string, input: InvoiceInput, actor = 'system') {
    return inTx(this.db, () => {
      const cur = this.raw(id);
      if (cur.status !== 'draft') throw new LedgerError('LEDGER_POSTED_IMMUTABLE', 'Only draft invoices can be edited');
      if (cur.kind !== input.kind) throw bad('Invoice kind cannot change');
      const head = this.prepareHeader(input);
      this.db.prepare(
        `UPDATE invoices SET contact_id=?, issue_date=?, due_date=?, currency=?, fx_rate_e8=?, subtotal_minor=?, vat_minor=?, total_minor=?, related_invoice_id=?, notes=? WHERE id=?`
      ).run(input.contactId, input.issueDate, head.dueDate, head.currency, head.rate, head.subtotal, head.vat, head.subtotal + head.vat, input.relatedInvoiceId ?? null, input.notes ?? '', id);
      this.db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').run(id);
      this.writeLines(id, head.lines);
      this.audit.append(actor, 'invoice.updateDraft', 'invoice', id);
      return this.get(id);
    });
  }

  deleteDraft(id: string, actor = 'system'): void {
    inTx(this.db, () => {
      if (this.raw(id).status !== 'draft') throw new LedgerError('LEDGER_POSTED_IMMUTABLE', 'Issued invoices cannot be deleted — void them');
      this.db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
      this.audit.append(actor, 'invoice.deleteDraft', 'invoice', id);
    });
  }

  private prepareHeader(input: InvoiceInput) {
    if (!isIsoDate(input.issueDate)) throw bad('Invalid issue date');
    const contact = this.contacts.get(input.contactId);
    const isSales = SALES.includes(input.kind);
    if (isSales && contact.kind === 'supplier') throw bad('The selected contact is not a customer');
    if (!isSales && contact.kind === 'customer') throw bad('The selected contact is not a supplier');
    const base = this.settings.base();
    const currency = input.currency ?? base.code;
    this.settings.minorUnits(currency);
    const rate = currency === base.code ? RATE_ONE : input.fxRate ? parseRate(input.fxRate) : this.settings.rate(currency, input.issueDate);
    if (input.relatedInvoiceId != null) {
      const rel = this.raw(input.relatedInvoiceId);
      const expect: InvoiceKind = input.kind === 'sales_return' ? 'sales' : input.kind === 'purchase_return' ? 'purchase' : (null as never);
      if (!expect || rel.kind !== expect || rel.status !== 'issued' || rel.contact_id !== input.contactId) throw bad('Related invoice must be an issued invoice of the same contact and opposite type');
    }
    const lines = this.prepareLines(input.kind, input.lines, currency, isSales ? this.pricing?.contactList(input.contactId) : null);
    const subtotal = lines.reduce((s, l) => s + l.net, 0);
    const vat = lines.reduce((s, l) => s + l.vat, 0);
    const dueDate = input.dueDate ?? (contact.paymentTermsDays ? addDays(input.issueDate, contact.paymentTermsDays) : input.issueDate);
    return { currency, rate, lines, subtotal, vat, dueDate };
  }

  private writeLines(id: string, lines: PreparedLine[]): void {
    const ins = this.db.prepare(
      `INSERT INTO invoice_lines(invoice_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp,vat_bp,net_minor,vat_minor,total_minor,account_id,warehouse_id,cost_center_id,vat_category,lot_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    );
    lines.forEach((l, i) => ins.run(id, i + 1, l.itemId, l.description, l.qtyMilli, l.unitPriceMinor, l.discountBp, l.vatBp, l.net, l.vat, l.total, l.accountId, l.warehouseId, l.costCenterId, l.vatCategory, l.lotJson));
  }

  // ───────────── issue (posts to GL + stock) ─────────────
  issue(id: string, actor = 'system') {
    return inTx(this.db, () => {
      const inv = this.raw(id);
      if (inv.status !== 'draft') throw badState('Only draft invoices can be issued');
      const kind = inv.kind;
      const lines = this.rawLines(id);
      const base = this.settings.base();
      const mu = this.settings.minorUnits(inv.currency);
      const foreign = inv.currency !== base.code;
      const conv = (x: number) => (foreign ? fxConvert(x, mu, base.minorUnits, inv.fx_rate_e8) : x);
      const contact = this.contacts.get(inv.contact_id);

      const bl = lines.map((l) => ({ l, baseNet: conv(l.net_minor), baseVat: conv(l.vat_minor) }));
      const baseSubtotal = bl.reduce((s, x) => s + x.baseNet, 0);
      const baseVat = bl.reduce((s, x) => s + x.baseVat, 0);
      const baseTotal = baseSubtotal + baseVat;
      if (baseTotal <= 0) throw bad('Invoice total must be greater than zero');

      if (kind === 'sales' && contact.creditLimitMinor > 0) {
        const owed = this.contacts.balance(contact.id).receivableMinor;
        if (owed + baseTotal > contact.creditLimitMinor)
          throw new LedgerError('LEDGER_CREDIT_LIMIT', `Credit limit exceeded for ${contact.nameAr}: balance ${toDecimalString(owed, base.minorUnits)} + invoice ${toDecimalString(baseTotal, base.minorUnits)} > limit ${toDecimalString(contact.creditLimitMinor, base.minorUnits)}`);
      }

      const A = {
        ar: this.settings.accountId('acc_ar'), ap: this.settings.accountId('acc_ap'), vatOut: this.settings.accountId('acc_vat_out'),
        vatIn: this.settings.accountId('acc_vat_in'), inv: this.settings.accountId('acc_inventory'), cogs: this.settings.accountId('acc_cogs'),
        sales: this.settings.accountId('acc_sales'), adj: this.settings.accountId('acc_inventory_adjust'), exp: this.settings.accountId('acc_default_expense')
      };
      const number = nextNumber(this.db, `invoice_${kind}`, `${PREFIX[kind]}-${inv.issue_date.slice(0, 4)}`);
      const out: MinorLine[] = [];
      const dr = (accountId: number, amt: number, extra: Partial<MinorLine> = {}) => { if (amt > 0) out.push({ accountId, debitMinor: amt, creditMinor: 0, ...extra }); };
      const cr = (accountId: number, amt: number, extra: Partial<MinorLine> = {}) => { if (amt > 0) out.push({ accountId, debitMinor: 0, creditMinor: amt, ...extra }); };
      const tag: Partial<MinorLine> = foreign ? { origCurrency: inv.currency, origAmountMinor: inv.total_minor, fxRateE8: inv.fx_rate_e8 } : {};
      const defaultWh = this.inventory.defaultWarehouseId();
      const costs: { id: string; unitCost: number }[] = [];

      for (const { l, baseNet } of bl) {
        const item = l.item_id ? this.inventory.getItem(l.item_id) : null;
        const tracked = !!item && item.isStock;
        const mv = { itemId: l.item_id ?? 0, warehouseId: l.warehouse_id ?? defaultWh, qtyMilli: l.qty_milli, date: inv.issue_date, sourceType: 'invoice', sourceId: id, lot: l.lot_json ? (JSON.parse(l.lot_json) as Lot) : undefined };
        const cc = { costCenterId: l.cost_center_id };
        const revenue = l.account_id ?? item?.revenueAccountId ?? A.sales;
        const expense = l.account_id ?? item?.expenseAccountId ?? A.exp;
        if (kind === 'sales') {
          cr(revenue, baseNet, cc);
          if (tracked && inv.source_dn_id && this.links) { const c = this.links.consumeDn(id, inv.source_dn_id, mv.itemId, l.qty_milli); costs.push({ id: l.id, unitCost: c.unitCostMinor }); }   // stock and cost of sales were booked by the delivery note
          else if (tracked) { const o = this.inventory.issue({ ...mv, kind: 'sale' }); dr(A.cogs, o.valueMinor, cc); cr(A.inv, o.valueMinor); costs.push({ id: l.id, unitCost: o.unitCostMinor }); }
        } else if (kind === 'sales_return') {
          dr(revenue, baseNet, cc);
          if (tracked) {
            const rel = inv.related_invoice_id ? (this.db.prepare('SELECT unit_cost_minor FROM invoice_lines WHERE invoice_id = ? AND item_id = ? AND unit_cost_minor IS NOT NULL LIMIT 1').get(inv.related_invoice_id, l.item_id) as { unit_cost_minor: number } | undefined) : undefined;
            const unit = rel?.unit_cost_minor ?? this.inventory.avgUnitCost(mv.itemId);
            const value = mulDivRound(l.qty_milli, unit, 1000);
            this.inventory.receive({ ...mv, valueMinor: value, kind: 'sale_return' });
            dr(A.inv, value); cr(A.cogs, value, cc); costs.push({ id: l.id, unitCost: unit });
          }
        } else if (kind === 'purchase') {
          if (tracked && inv.source_grn_id && this.links) {   // stock was received (and valued) by the GRN: clear the accrual, price difference goes to the adjustment account
            const g = this.links.consumeGrn(id, inv.source_grn_id, mv.itemId, l.qty_milli);
            dr(this.links.grniAccountId(), g.valueMinor); const diff = baseNet - g.valueMinor; if (diff > 0) dr(A.adj, diff); else if (diff < 0) cr(A.adj, -diff);
            costs.push({ id: l.id, unitCost: mulDivRound(g.valueMinor, 1000, l.qty_milli) });
          } else if (tracked) { this.inventory.receive({ ...mv, valueMinor: baseNet, kind: 'purchase' }); dr(A.inv, baseNet); costs.push({ id: l.id, unitCost: mulDivRound(baseNet, 1000, l.qty_milli) }); }
          else dr(expense, baseNet, cc);
        } else {
          if (tracked) {
            const o = this.inventory.issue({ ...mv, kind: 'purchase_return' });
            cr(A.inv, o.valueMinor);
            const diff = baseNet - o.valueMinor;
            if (diff > 0) cr(A.adj, diff); else if (diff < 0) dr(A.adj, -diff);
          } else cr(expense, baseNet, cc);
        }
      }
      if (kind === 'sales') { dr(A.ar, baseTotal, tag); cr(A.vatOut, baseVat); }
      else if (kind === 'sales_return') { cr(A.ar, baseTotal, tag); dr(A.vatOut, baseVat); }
      else if (kind === 'purchase') { cr(A.ap, baseTotal, tag); dr(A.vatIn, baseVat); }
      else { dr(A.ap, baseTotal, tag); cr(A.vatIn, baseVat); }

      for (const c of costs) this.db.prepare('UPDATE invoice_lines SET unit_cost_minor = ? WHERE id = ?').run(c.unitCost, c.id);
      const entry = this.journal.postNow({
        date: inv.issue_date, description: `${number} — ${contact.nameAr}`, lines: mergeLines(out), sourceType: SOURCE[kind], sourceId: id
      }, actor);

      let qr: string | null = null;
      if (SALES.includes(kind) && this.settings.get('einvoice_mode') === 'zatca1' && base.code === 'SAR') {
        const seller = this.settings.get('company_name'); const vatNo = this.settings.get('company_vat');
        if (seller && vatNo) qr = buildPhase1Qr({ sellerName: seller, vatNumber: vatNo, timestampIso: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          totalWithVat: toDecimalString(baseTotal, base.minorUnits), vatAmount: toDecimalString(baseVat, base.minorUnits) });
      }
      this.db.prepare(
        `UPDATE invoices SET number=?, status='issued', base_subtotal_minor=?, base_vat_minor=?, base_total_minor=?, journal_entry_id=?, qr_base64=?,
                issued_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`
      ).run(number, baseSubtotal, baseVat, baseTotal, entry.id, qr, id);
      this.audit.append(actor, 'invoice.issue', 'invoice', id, { number, entryNo: entry.entryNo });
      return this.get(id);
    });
  }

  /** Cancels an issued invoice: reverses the journal entry and the stock movements. Blocked if it has payments or credit notes. */
  void(id: string, actor = 'system', date?: string) {
    return inTx(this.db, () => {
      const inv = this.raw(id);
      if (inv.status !== 'issued') throw badState('Only issued invoices can be voided');
      const b = this.db.prepare('SELECT paid_minor, credited_minor FROM v_invoice_balances WHERE invoice_id = ?').get(id) as { paid_minor: number; credited_minor: number };
      if (b.paid_minor > 0 || b.credited_minor > 0) throw badState('Invoice has payments or credit notes — void or reverse those first');
      const d = date ?? inv.issue_date;
      if (inv.journal_entry_id) this.journal.reverse(inv.journal_entry_id, d, actor);
      this.inventory.reverseMoves('invoice', id, d);
      this.links?.release(id);
      this.db.prepare(`UPDATE invoices SET status = 'void' WHERE id = ?`).run(id);
      this.audit.append(actor, 'invoice.void', 'invoice', id, { number: inv.number });
      return this.get(id);
    });
  }

  // ───────────── queries ─────────────
  private raw(id: string): InvRow {
    const r = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvRow | undefined;
    if (!r) throw notFound(`Invoice ${id}`);
    return r;
  }
  private rawLines(id: string): LineRow[] { return this.db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id) as LineRow[]; }

  get(id: string) {
    const i = this.raw(id);
    const b = this.db.prepare('SELECT paid_minor, credited_minor FROM v_invoice_balances WHERE invoice_id = ?').get(id) as { paid_minor: number; credited_minor: number };
    const contact = this.contacts.get(i.contact_id);
    return {
      id: i.id, kind: i.kind, number: i.number, contactId: i.contact_id, contactName: contact.nameAr, issueDate: i.issue_date, dueDate: i.due_date, status: i.status,
      currency: i.currency, fxRateE8: i.fx_rate_e8, subtotalMinor: i.subtotal_minor, vatMinor: i.vat_minor, totalMinor: i.total_minor, baseTotalMinor: i.base_total_minor,
      relatedInvoiceId: i.related_invoice_id, journalEntryId: i.journal_entry_id, qrBase64: i.qr_base64, notes: i.notes,
      paidMinor: b.paid_minor, creditedMinor: b.credited_minor,
      outstandingMinor: i.status === 'issued' && (i.kind === 'sales' || i.kind === 'purchase') ? i.total_minor - b.paid_minor - b.credited_minor : 0,
      lines: this.rawLines(id).map((l) => ({
        id: l.id, lineNo: l.line_no, itemId: l.item_id, description: l.description, qtyMilli: l.qty_milli, unitPriceMinor: l.unit_price_minor, discountBp: l.discount_bp,
        vatBp: l.vat_bp, netMinor: l.net_minor, vatMinor: l.vat_minor, totalMinor: l.total_minor, accountId: l.account_id, warehouseId: l.warehouse_id, unitCostMinor: l.unit_cost_minor, costCenterId: l.cost_center_id, vatCategory: l.vat_category
      }))
    };
  }

  list(f: { kind?: InvoiceKind; status?: string; contactId?: number; from?: string; to?: string; search?: string; outstandingOnly?: boolean; limit?: number; offset?: number } = {}) {
    const w: string[] = []; const a: unknown[] = [];
    if (f.kind) { w.push('i.kind = ?'); a.push(f.kind); }
    if (f.status) { w.push('i.status = ?'); a.push(f.status); }
    if (f.contactId) { w.push('i.contact_id = ?'); a.push(f.contactId); }
    if (f.from) { w.push('i.issue_date >= ?'); a.push(f.from); }
    if (f.to) { w.push('i.issue_date <= ?'); a.push(f.to); }
    if (f.search) { w.push('(i.number LIKE ? OR c.name_ar LIKE ? OR c.name_en LIKE ?)'); a.push(...Array(3).fill(`%${f.search}%`)); }
    if (f.outstandingOnly) w.push(`i.status = 'issued' AND i.kind IN ('sales','purchase') AND i.total_minor - b.paid_minor - b.credited_minor > 0`);
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const from = `FROM invoices i JOIN contacts c ON c.id = i.contact_id JOIN v_invoice_balances b ON b.invoice_id = i.id ${where}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...a) as { n: number }).n;
    const rows = (this.db.prepare(
      `SELECT i.id, i.kind, i.number, i.issue_date, i.due_date, i.status, i.currency, i.total_minor, i.base_total_minor, c.name_ar AS contact_name, b.paid_minor, b.credited_minor ${from}
        ORDER BY i.issue_date DESC, i.id DESC LIMIT ? OFFSET ?`
    ).all(...a, Math.min(f.limit ?? 100, 500), f.offset ?? 0) as
      { id: string; kind: InvoiceKind; number: string; issue_date: string; due_date: string | null; status: string; currency: string; total_minor: number; base_total_minor: number | null; contact_name: string; paid_minor: number; credited_minor: number }[])
      .map((r) => ({
        id: r.id, kind: r.kind, number: r.number, issueDate: r.issue_date, dueDate: r.due_date, status: r.status, currency: r.currency, totalMinor: r.total_minor,
        baseTotalMinor: r.base_total_minor, contactName: r.contact_name, paidMinor: r.paid_minor, creditedMinor: r.credited_minor,
        outstandingMinor: r.status === 'issued' && (r.kind === 'sales' || r.kind === 'purchase') ? r.total_minor - r.paid_minor - r.credited_minor : 0
      }));
    return { rows, total };
  }
}

/** Merges lines of the same account/side that carry no FX tag, keeping the ledger entry compact. */
export function mergeLines(lines: MinorLine[]): MinorLine[] {
  const out: MinorLine[] = []; const idx = new Map<string, number>();
  for (const l of lines) {
    if (l.origCurrency) { out.push({ ...l }); continue; }
    const key = `${l.accountId}|${l.debitMinor > 0 ? 'd' : 'c'}|${l.memo ?? ''}|${l.costCenterId ?? ''}`;
    const at = idx.get(key);
    if (at === undefined) { idx.set(key, out.length); out.push({ ...l }); }
    else { const t = out[at] as MinorLine; t.debitMinor += l.debitMinor; t.creditMinor += l.creditMinor; }
  }
  return out;
}
