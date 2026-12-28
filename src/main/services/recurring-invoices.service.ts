import type { DB } from '../db';
import { AuditService } from './audit.service';
import { InvoicesService, type InvoiceLineInput } from './invoices.service';
import { bad, inTx, notFound } from './errors';
import { addDays, addMonths, isIsoDate, lastDayOfMonth } from '../util/dates';

export type RecFreq = 'weekly' | 'monthly' | 'quarterly' | 'yearly';
const nextOf = (d: string, f: RecFreq, anchor: string): string => {
  if (f === 'weekly') return addDays(d, 7);
  const n = addMonths(d, f === 'monthly' ? 1 : f === 'quarterly' ? 3 : 12);
  const last = Number(lastDayOfMonth(n.slice(0, 7)).slice(8));
  return `${n.slice(0, 8)}${String(Math.min(Number(anchor.slice(8, 10)), last)).padStart(2, '0')}`;
};
interface Row { id: number; name: string; kind: 'sales' | 'purchase'; contact_id: number; frequency: RecFreq; start_date: string; next_date: string; end_date: string | null; auto_issue: number; notes: string; lines_json: string; is_active: number; last_run_date: string | null }
const map = (r: Row) => ({ id: r.id, name: r.name, kind: r.kind, contactId: r.contact_id, frequency: r.frequency, startDate: r.start_date, nextDate: r.next_date, endDate: r.end_date, autoIssue: !!r.auto_issue,
  notes: r.notes, lines: JSON.parse(r.lines_json) as InvoiceLineInput[], isActive: !!r.is_active, lastRunDate: r.last_run_date });

/**
 * Recurring invoices. Each due occurrence becomes a draft (or, when auto_issue is on, an issued invoice) dated on its due date.
 * An occurrence is generated at most once (UNIQUE run date); a failing occurrence is recorded and the template is paused so nothing is silently skipped.
 */
export class RecurringInvoicesService {
  constructor(private db: DB, private invoices: InvoicesService, private audit: AuditService) {}

  list() { return (this.db.prepare('SELECT * FROM recurring_invoices ORDER BY next_date, id').all() as Row[]).map(map); }
  runs(id: number) {
    return (this.db.prepare('SELECT run_date, invoice_id, error FROM recurring_invoice_runs WHERE recurring_id = ? ORDER BY run_date DESC LIMIT 50').all(id) as { run_date: string; invoice_id: string | null; error: string | null }[])
      .map((r) => ({ runDate: r.run_date, invoiceId: r.invoice_id, error: r.error }));
  }
  create(i: { name: string; kind: 'sales' | 'purchase'; contactId: number; frequency: RecFreq; startDate: string; endDate?: string; autoIssue?: boolean; notes?: string; lines: InvoiceLineInput[] }, actor = 'system') {
    if (!i.name?.trim()) throw bad('Name is required');
    if (!['weekly', 'monthly', 'quarterly', 'yearly'].includes(i.frequency)) throw bad('Invalid frequency');
    if (!isIsoDate(i.startDate) || (i.endDate && (!isIsoDate(i.endDate) || i.endDate < i.startDate))) throw bad('Invalid dates');
    // validate by preparing a throw-away draft inside a rolled-back transaction: same rules as a real invoice (contact kind, prices, VAT category)
    this.validate(i);
    return inTx(this.db, () => {
      const r = this.db.prepare(`INSERT INTO recurring_invoices(name,kind,contact_id,frequency,start_date,next_date,end_date,auto_issue,notes,lines_json) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(i.name.trim(), i.kind, i.contactId, i.frequency, i.startDate, i.startDate, i.endDate ?? null, i.autoIssue ? 1 : 0, i.notes ?? '', JSON.stringify(i.lines));
      this.audit.append(actor, 'recurringInvoice.create', 'recurring_invoice', Number(r.lastInsertRowid), { name: i.name });
      return { id: Number(r.lastInsertRowid) };
    });
  }
  private validate(i: { kind: 'sales' | 'purchase'; contactId: number; startDate: string; lines: InvoiceLineInput[] }) {
    try {
      inTx(this.db, () => { this.invoices.createDraft({ kind: i.kind, contactId: i.contactId, issueDate: i.startDate, lines: i.lines }, 'validate'); throw new Error('__rollback__'); });
    } catch (e) { if (!(e as Error).message.includes('__rollback__')) throw e; }
  }
  setActive(id: number, active: boolean) {
    if (!this.db.prepare('SELECT 1 FROM recurring_invoices WHERE id = ?').get(id)) throw notFound(`Recurring invoice ${id}`);
    this.db.prepare('UPDATE recurring_invoices SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id);
  }
  remove(id: number, actor = 'system') { this.db.prepare('DELETE FROM recurring_invoices WHERE id = ?').run(id); this.audit.append(actor, 'recurringInvoice.delete', 'recurring_invoice', id); }

  /** Generates everything due on or before `asOf` (catching up missed periods, at most 24 per template per run). */
  runDue(asOf: string, actor = 'system') {
    const out = { created: [] as { recurringId: number; invoiceId: string; number: string; date: string; status: string }[], warnings: [] as string[] };
    for (const t of this.list().filter((x) => x.isActive)) {
      let next = t.nextDate;
      for (let guard = 0; guard < 24 && next <= asOf && (!t.endDate || next <= t.endDate); guard++) {
        try {
          inTx(this.db, () => {
            const d = this.invoices.createDraft({ kind: t.kind, contactId: t.contactId, issueDate: next, lines: t.lines, notes: t.notes || t.name }, actor);
            const inv = t.autoIssue ? this.invoices.issue(d.id, actor) : d;
            this.db.prepare('INSERT INTO recurring_invoice_runs(recurring_id,run_date,invoice_id) VALUES (?,?,?)').run(t.id, next, inv.id);
            out.created.push({ recurringId: t.id, invoiceId: inv.id, number: inv.number, date: next, status: inv.status });
          });
        } catch (e) {
          const msg = (e as Error).message;
          out.warnings.push(`${t.name} (${next}): ${msg} — paused`);
          this.db.prepare('INSERT OR REPLACE INTO recurring_invoice_runs(recurring_id,run_date,error) VALUES (?,?,?)').run(t.id, next, msg);
          this.db.prepare('UPDATE recurring_invoices SET is_active = 0 WHERE id = ?').run(t.id);
          break;
        }
        next = nextOf(next, t.frequency, t.startDate);
        this.db.prepare('UPDATE recurring_invoices SET next_date = ?, last_run_date = ? WHERE id = ?').run(next, asOf, t.id);
      }
    }
    return out;
  }
}
