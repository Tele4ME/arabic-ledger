import type { DB } from '../db';
import { idOfRow } from '../db/rowid';
import { RATE_ONE, fxConvert, mulDivRound, parseMoney, parseRate } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { ContactsService } from './contacts.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';
import { mergeLines } from './invoices.service';

export interface PaymentInput {
  kind: 'receipt' | 'payment'; contactId: number; date: string; method: 'cash' | 'bank' | 'card' | 'cheque';
  accountId?: number; currency?: string; fxRate?: string; amount: string;
  allocations?: { invoiceId: string; amount: string }[]; notes?: string;
}
interface PayRow { id: string; kind: 'receipt' | 'payment'; number: string; contact_id: number; pay_date: string; method: string; account_id: number; currency: string; fx_rate_e8: number; amount_minor: number; base_amount_minor: number; status: 'posted' | 'void'; journal_entry_id: string | null; notes: string }
interface InvForPay { id: string; kind: string; contact_id: number; status: string; currency: string; total_minor: number; base_total_minor: number | null }

export class PaymentsService {
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private contacts: ContactsService, private audit: AuditService) {}

  /**
   * Receipt (from a customer) or payment (to a supplier). Allocated amounts settle invoices at the invoice's original rate;
   * the difference against the payment-date rate is booked as realised FX gain/loss. Any unallocated part stays on the
   * AR/AP account as an advance and can be allocated later (base-currency payments only).
   */
  record(i: PaymentInput, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid payment date');
    return inTx(this.db, () => {
      const contact = this.contacts.get(i.contactId);
      const isReceipt = i.kind === 'receipt';
      if (isReceipt && contact.kind === 'supplier') throw bad('Receipts are recorded against customers');
      if (!isReceipt && contact.kind === 'customer') throw bad('Payments are recorded against suppliers');
      const base = this.settings.base();
      const currency = i.currency ?? base.code;
      const mu = this.settings.minorUnits(currency);
      const foreign = currency !== base.code;
      const rate = !foreign ? RATE_ONE : i.fxRate ? parseRate(i.fxRate) : this.settings.rate(currency, i.date);
      const conv = (x: number) => (foreign ? fxConvert(x, mu, base.minorUnits, rate) : x);
      let amount: number;
      try { amount = parseMoney(i.amount, mu); } catch (e) { throw bad((e as Error).message); }
      if (amount <= 0) throw bad('Amount must be greater than zero');
      const cashBase = conv(amount);
      if (cashBase <= 0) throw bad('Amount is too small after conversion');
      const accountId = i.accountId ?? this.settings.accountId(i.method === 'cash' ? 'acc_cash' : 'acc_bank');

      const number = nextNumber(this.db, i.kind, `${isReceipt ? 'RCT' : 'PAY'}-${i.date.slice(0, 4)}`);
      const r = this.db.prepare(
        `INSERT INTO payments(kind,number,contact_id,pay_date,method,account_id,currency,fx_rate_e8,amount_minor,base_amount_minor,notes,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(i.kind, number, i.contactId, i.date, i.method, accountId, currency, rate, amount, cashBase, i.notes ?? '', actor);
      const paymentId = idOfRow(this.db, 'payments', r.lastInsertRowid);

      let allocTotal = 0, relievedBase = 0;
      for (const a of i.allocations ?? []) {
        const amt = parseMoney(a.amount, mu);
        if (amt <= 0) continue;
        const rel = this.allocateRow(paymentId, a.invoiceId, amt, { kind: i.kind, contactId: i.contactId, currency });
        allocTotal += amt; relievedBase += rel;
      }
      if (allocTotal > amount) throw new LedgerError('LEDGER_OVER_ALLOCATED', 'Allocations exceed the payment amount');
      const allocCashBase = conv(allocTotal);
      const advanceBase = cashBase - allocCashBase;
      const fxDiff = allocCashBase - relievedBase;

      const ar = this.settings.accountId(isReceipt ? 'acc_ar' : 'acc_ap');
      const tag: Partial<MinorLine> = foreign ? { origCurrency: currency, origAmountMinor: amount, fxRateE8: rate } : {};
      const lines: MinorLine[] = [];
      if (isReceipt) {
        lines.push({ accountId, debitMinor: cashBase, creditMinor: 0 });
        lines.push({ accountId: ar, debitMinor: 0, creditMinor: relievedBase + advanceBase, ...tag });
        if (fxDiff > 0) lines.push({ accountId: this.settings.accountId('acc_fx_gain'), debitMinor: 0, creditMinor: fxDiff });
        if (fxDiff < 0) lines.push({ accountId: this.settings.accountId('acc_fx_loss'), debitMinor: -fxDiff, creditMinor: 0 });
      } else {
        lines.push({ accountId: ar, debitMinor: relievedBase + advanceBase, creditMinor: 0, ...tag });
        lines.push({ accountId, debitMinor: 0, creditMinor: cashBase });
        if (fxDiff > 0) lines.push({ accountId: this.settings.accountId('acc_fx_loss'), debitMinor: fxDiff, creditMinor: 0 });
        if (fxDiff < 0) lines.push({ accountId: this.settings.accountId('acc_fx_gain'), debitMinor: 0, creditMinor: -fxDiff });
      }
      const entry = this.journal.postNow({ date: i.date, description: `${number} — ${contact.nameAr}`, lines: mergeLines(lines), sourceType: i.kind, sourceId: paymentId }, actor);
      this.db.prepare('UPDATE payments SET journal_entry_id = ? WHERE id = ?').run(entry.id, paymentId);
      this.audit.append(actor, 'payment.record', 'payment', paymentId, { number, amount, currency });
      return this.get(paymentId);
    });
  }

  /** Settle an invoice with part of an existing advance (base-currency only: no FX entry is needed). */
  allocate(paymentId: string, invoiceId: string, amount: string, actor = 'system') {
    return inTx(this.db, () => {
      const p = this.raw(paymentId);
      if (p.status !== 'posted') throw badState('Payment is void');
      if (p.currency !== this.settings.base().code) throw bad('Foreign-currency advances must be allocated when the payment is recorded');
      const amt = parseMoney(amount, this.settings.minorUnits(p.currency));
      this.allocateRow(paymentId, invoiceId, amt, { kind: p.kind, contactId: p.contact_id, currency: p.currency });
      this.audit.append(actor, 'payment.allocate', 'payment', paymentId, { invoiceId, amt });
      return this.get(paymentId);
    });
  }

  private allocateRow(paymentId: string, invoiceId: string, amt: number, ctx: { kind: 'receipt' | 'payment'; contactId: number; currency: string }): number {
    const inv = this.db.prepare('SELECT id, kind, contact_id, status, currency, total_minor, base_total_minor FROM invoices WHERE id = ?').get(invoiceId) as InvForPay | undefined;
    if (!inv) throw notFound(`Invoice ${invoiceId}`);
    if (inv.status !== 'issued') throw badState('Only issued invoices can be settled');
    if (inv.kind !== (ctx.kind === 'receipt' ? 'sales' : 'purchase')) throw bad('Invoice type does not match the payment type');
    if (inv.contact_id !== ctx.contactId) throw bad('Invoice belongs to a different contact');
    if (inv.currency !== ctx.currency) throw bad('Payment currency must equal the invoice currency');
    const bal = this.db.prepare('SELECT paid_minor, credited_minor FROM v_invoice_balances WHERE invoice_id = ?').get(invoiceId) as { paid_minor: number; credited_minor: number };
    const outstanding = inv.total_minor - bal.paid_minor - bal.credited_minor;
    if (amt > outstanding) throw new LedgerError('LEDGER_OVER_ALLOCATED', 'Allocation exceeds the invoice outstanding amount');
    const baseTotal = inv.base_total_minor ?? 0;
    let relieved: number;
    if (amt === outstanding) { // final settlement: relieve exactly what is left so the AR/AP sub-ledger returns to zero
      const prior = (this.db.prepare(`SELECT COALESCE(SUM(a.base_relieved_minor),0) AS s FROM payment_allocations a JOIN payments p ON p.id = a.payment_id AND p.status='posted' WHERE a.invoice_id = ?`).get(invoiceId) as { s: number }).s;
      const credits = (this.db.prepare(`SELECT COALESCE(SUM(base_total_minor),0) AS s FROM invoices WHERE related_invoice_id = ? AND status = 'issued'`).get(invoiceId) as { s: number }).s;
      relieved = baseTotal - prior - credits;
    } else relieved = mulDivRound(amt, baseTotal, inv.total_minor);
    this.db.prepare('INSERT INTO payment_allocations(payment_id,invoice_id,amount_minor,base_relieved_minor) VALUES (?,?,?,?)').run(paymentId, invoiceId, amt, Math.max(relieved, 0));
    return Math.max(relieved, 0);
  }

  void(id: string, actor = 'system', date?: string) {
    return inTx(this.db, () => {
      const p = this.raw(id);
      if (p.status !== 'posted') throw badState('Payment is already void');
      if (p.journal_entry_id) this.journal.reverse(p.journal_entry_id, date ?? p.pay_date, actor);
      this.db.prepare(`UPDATE payments SET status = 'void' WHERE id = ?`).run(id);
      this.audit.append(actor, 'payment.void', 'payment', id, { number: p.number });
      return this.get(id);
    });
  }

  private raw(id: string): PayRow {
    const r = this.db.prepare('SELECT * FROM payments WHERE id = ?').get(id) as PayRow | undefined;
    if (!r) throw notFound(`Payment ${id}`);
    return r;
  }

  get(id: string) {
    const p = this.raw(id);
    const allocs = this.db.prepare(
      `SELECT a.invoice_id, a.amount_minor, i.number FROM payment_allocations a JOIN invoices i ON i.id = a.invoice_id WHERE a.payment_id = ? ORDER BY a.id`
    ).all(id) as { invoice_id: string; amount_minor: number; number: string }[];
    const allocated = allocs.reduce((s, a) => s + a.amount_minor, 0);
    return {
      id: p.id, kind: p.kind, number: p.number, contactId: p.contact_id, contactName: this.contacts.get(p.contact_id).nameAr, date: p.pay_date, method: p.method,
      accountId: p.account_id, currency: p.currency, fxRateE8: p.fx_rate_e8, amountMinor: p.amount_minor, baseAmountMinor: p.base_amount_minor, status: p.status,
      journalEntryId: p.journal_entry_id, notes: p.notes, allocatedMinor: allocated, unallocatedMinor: p.amount_minor - allocated,
      allocations: allocs.map((a) => ({ invoiceId: a.invoice_id, invoiceNumber: a.number, amountMinor: a.amount_minor }))
    };
  }

  list(f: { kind?: 'receipt' | 'payment'; contactId?: number; from?: string; to?: string; limit?: number } = {}) {
    const w: string[] = []; const a: unknown[] = [];
    if (f.kind) { w.push('kind = ?'); a.push(f.kind); }
    if (f.contactId) { w.push('contact_id = ?'); a.push(f.contactId); }
    if (f.from) { w.push('pay_date >= ?'); a.push(f.from); }
    if (f.to) { w.push('pay_date <= ?'); a.push(f.to); }
    const ids = this.db.prepare(`SELECT id FROM payments ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY pay_date DESC, id DESC LIMIT ?`).all(...a, Math.min(f.limit ?? 100, 500)) as { id: string }[];
    return ids.map((r) => this.get(r.id));
  }
}
