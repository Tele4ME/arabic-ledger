import type { DB } from '../db';
import { parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { bad, notFound, inTx } from './errors';

export interface ContactInput {
  kind: 'customer' | 'supplier' | 'both'; code?: string; nameAr: string; nameEn?: string; vatNumber?: string;
  phone?: string; email?: string; address?: string; creditLimit?: string; paymentTermsDays?: number; isActive?: boolean;
}
interface Row { id: number; kind: string; code: string; name_ar: string; name_en: string | null; vat_number: string | null; phone: string | null; email: string | null; address: string | null; credit_limit_minor: number; payment_terms_days: number; is_active: number }
const map = (r: Row) => ({
  id: r.id, kind: r.kind as ContactInput['kind'], code: r.code, nameAr: r.name_ar, nameEn: r.name_en, vatNumber: r.vat_number, phone: r.phone,
  email: r.email, address: r.address, creditLimitMinor: r.credit_limit_minor, paymentTermsDays: r.payment_terms_days, isActive: !!r.is_active
});

const termsOf = (v: unknown, fallback = 0): number => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 3650) throw bad('Payment terms must be a whole number of days');
  return n;
};

export class ContactsService {
  constructor(private db: DB, private settings: SettingsService, private audit: AuditService) {}

  list(f: { kind?: 'customer' | 'supplier'; search?: string; includeInactive?: boolean } = {}) {
    const w: string[] = []; const a: unknown[] = [];
    if (f.kind) { w.push(`(kind = ? OR kind = 'both')`); a.push(f.kind); }
    if (!f.includeInactive) w.push('is_active = 1');
    if (f.search) { w.push('(name_ar LIKE ? OR name_en LIKE ? OR code LIKE ? OR vat_number LIKE ?)'); a.push(...Array(4).fill(`%${f.search}%`)); }
    return (this.db.prepare(`SELECT * FROM contacts ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY name_ar`).all(...a) as Row[]).map(map);
  }
  get(id: number) {
    const r = this.db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw notFound(`Contact ${id}`);
    return map(r);
  }
  create(i: ContactInput, actor = 'system') {
    if (!i.nameAr?.trim()) throw bad('Arabic name is required');
    return inTx(this.db, () => {
      const code = i.code?.trim() || this.autoCode(i.kind);
      const mu = this.settings.base().minorUnits;
      const r = this.db.prepare(
        `INSERT INTO contacts(kind,code,name_ar,name_en,vat_number,phone,email,address,credit_limit_minor,payment_terms_days) VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(i.kind, code, i.nameAr.trim(), i.nameEn ?? null, i.vatNumber ?? null, i.phone ?? null, i.email ?? null, i.address ?? null,
        i.creditLimit ? parseMoney(i.creditLimit, mu) : 0, termsOf(i.paymentTermsDays));
      this.audit.append(actor, 'contact.create', 'contact', Number(r.lastInsertRowid), { code });
      return this.get(Number(r.lastInsertRowid));
    });
  }
  update(id: number, i: Partial<ContactInput>, actor = 'system') {
    return inTx(this.db, () => {
      const c = this.get(id);
      const mu = this.settings.base().minorUnits;
      this.db.prepare(
        `UPDATE contacts SET kind=?, name_ar=?, name_en=?, vat_number=?, phone=?, email=?, address=?, credit_limit_minor=?, payment_terms_days=?, is_active=? WHERE id=?`
      ).run(i.kind ?? c.kind, i.nameAr?.trim() || c.nameAr, i.nameEn ?? c.nameEn, i.vatNumber ?? c.vatNumber, i.phone ?? c.phone, i.email ?? c.email,
        i.address ?? c.address, i.creditLimit !== undefined && i.creditLimit !== '' ? parseMoney(i.creditLimit, mu) : c.creditLimitMinor,
        termsOf(i.paymentTermsDays, c.paymentTermsDays), (i.isActive ?? c.isActive) ? 1 : 0, id);
      this.audit.append(actor, 'contact.update', 'contact', id);
      return this.get(id);
    });
  }
  private autoCode(kind: string): string {
    const prefix = kind === 'supplier' ? 'S' : 'C';
    const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE code LIKE ?`).get(`${prefix}-%`) as { n: number }).n + 1;
    return `${prefix}-${String(n).padStart(5, '0')}`;
  }

  /** Outstanding balances in base currency from the sub-ledger (issued documents minus posted payments). */
  balance(contactId: number): { receivableMinor: number; payableMinor: number } {
    const d = this.db.prepare(
      `SELECT COALESCE(SUM(CASE kind WHEN 'sales' THEN base_total_minor WHEN 'sales_return' THEN -base_total_minor END), 0) AS sales,
              COALESCE(SUM(CASE kind WHEN 'purchase' THEN base_total_minor WHEN 'purchase_return' THEN -base_total_minor END), 0) AS purchases
         FROM invoices WHERE contact_id = ? AND status = 'issued'`
    ).get(contactId) as { sales: number; purchases: number };
    const p = this.db.prepare(
      `SELECT COALESCE(SUM(CASE kind WHEN 'receipt' THEN base_amount_minor END), 0) AS rec,
              COALESCE(SUM(CASE kind WHEN 'payment' THEN base_amount_minor END), 0) AS pay
         FROM payments WHERE contact_id = ? AND status = 'posted'`
    ).get(contactId) as { rec: number; pay: number };
    // cash handed back to a customer for returned goods (POS refunds) brings a credit balance back to zero
    const rf = (this.db.prepare('SELECT COALESCE(SUM(amount_minor), 0) AS x FROM store_refunds WHERE contact_id = ?').get(contactId) as { x: number }).x;
    return { receivableMinor: d.sales - p.rec + rf, payableMinor: d.purchases - p.pay };
  }

  /** Chronological statement in base currency; positive amounts increase what is owed. */
  statement(contactId: number, side: 'receivable' | 'payable', from?: string, to?: string) {
    const c = this.get(contactId);
    const inv = side === 'receivable' ? ['sales', 'sales_return'] : ['purchase', 'purchase_return'];
    const pay = side === 'receivable' ? 'receipt' : 'payment';
    const rows = [
      ...(this.db.prepare(`SELECT issue_date AS date, kind, number AS ref, base_total_minor AS amt FROM invoices WHERE contact_id = ? AND status = 'issued' AND kind IN (?, ?)`).all(contactId, inv[0], inv[1]) as { date: string; kind: string; ref: string; amt: number }[])
        .map((r) => ({ date: r.date, type: r.kind, ref: r.ref, delta: r.kind === inv[0] ? r.amt : -r.amt })),
      ...(this.db.prepare(`SELECT pay_date AS date, number AS ref, base_amount_minor AS amt FROM payments WHERE contact_id = ? AND status = 'posted' AND kind = ?`).all(contactId, pay) as { date: string; ref: string; amt: number }[])
        .map((r) => ({ date: r.date, type: pay, ref: r.ref, delta: -r.amt }))
    ].sort((a, b) => (a.date === b.date ? a.ref.localeCompare(b.ref) : a.date.localeCompare(b.date)));
    if (side === 'receivable') for (const r of this.db.prepare('SELECT refund_date AS date, number AS ref, amount_minor AS amt FROM store_refunds WHERE contact_id = ?').all(contactId) as { date: string; ref: string; amt: number }[]) rows.push({ date: r.date, type: 'refund', ref: r.ref, delta: r.amt });
    rows.sort((a, b) => (a.date === b.date ? a.ref.localeCompare(b.ref) : a.date.localeCompare(b.date)));
    let running = 0; let opening = 0;
    const lines: { date: string; type: string; ref: string; delta: number; balance: number }[] = [];
    for (const r of rows) {
      running += r.delta;
      if (from && r.date < from) { opening = running; continue; }
      if (to && r.date > to) continue;
      lines.push({ ...r, balance: running });
    }
    return { contact: c, side, openingMinor: opening, lines, closingMinor: lines.length ? (lines[lines.length - 1] as { balance: number }).balance : opening };
  }
}
