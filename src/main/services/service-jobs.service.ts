import type { DB } from '../db';
import { currentScope } from '../db/scope';
import { mulDivRound, parseMoney, toDecimalString } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { InvoicesService, type InvoiceLineInput } from './invoices.service';
import { DocumentsService } from './documents.service';
import { bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';

type JobStatus = 'open' | 'in_progress' | 'completed' | 'invoiced' | 'cancelled';
const NEXT: Record<JobStatus, JobStatus[]> = { open: ['in_progress', 'completed', 'cancelled'], in_progress: ['completed', 'cancelled'], completed: ['in_progress', 'invoiced', 'cancelled'], invoiced: [], cancelled: [] };
interface JobRow { id: number; number: string; contact_id: number; title: string; status: JobStatus; quotation_id: string | null; opened_date: string; due_date: string | null; time_item_id: number | null; hourly_rate_minor: number; invoice_id: string | null; notes: string }
interface LineIn { itemId?: number; description?: string; qty: string; unitPrice: string; discountPct?: string; vatPct?: string }

/** Service business: quotation → job → (time) → invoice, plus retainers billed per month. Everything that bills runs in one transaction and marks what it billed. */
export class ServiceJobsService {
  constructor(private db: DB, private settings: SettingsService, private audit: AuditService, private invoices: InvoicesService, private documents: DocumentsService) {}
  private cid() { return currentScope().companyId; }
  private mu() { return this.settings.base().minorUnits; }
  private num(v: string, d: number, what: string): number { try { return parseMoney(v, d); } catch { throw bad(`Invalid ${what}`); } }

  // ───────────── jobs ─────────────
  createJob(i: { contactId: number; title: string; date: string; dueDate?: string; timeItemId?: number; hourlyRate?: string; notes?: string; lines?: LineIn[]; quotationId?: string }, actor = 'system') {
    if (!i.title?.trim()) throw bad('Job title is required');
    if (!isIsoDate(i.date) || (i.dueDate && !isIsoDate(i.dueDate))) throw bad('Invalid date');
    return inTx(this.db, () => {
      const number = nextNumber(this.db, 'service_job', `JOB-${i.date.slice(0, 4)}`);
      const rate = i.hourlyRate ? this.num(i.hourlyRate, this.mu(), 'hourly rate') : 0;
      const r = this.db.prepare(`INSERT INTO service_jobs(company_id,number,contact_id,title,quotation_id,opened_date,due_date,time_item_id,hourly_rate_minor,notes,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(this.cid(), number, i.contactId, i.title.trim().slice(0, 200), i.quotationId ?? null, i.date, i.dueDate ?? null, i.timeItemId ?? null, rate, i.notes ?? '', actor);
      const id = Number(r.lastInsertRowid);
      (i.lines ?? []).forEach((l, n) => this.addLineRow(id, n + 1, l));
      this.audit.append(actor, 'job.create', 'service_job', id, { number, quotation: i.quotationId ?? null });
      return this.getJob(id);
    });
  }
  private addLineRow(jobId: number, lineNo: number, l: LineIn) {
    const qty = this.num(l.qty, 3, 'quantity'); if (qty <= 0) throw bad('Quantity must be positive');
    const price = this.num(l.unitPrice, this.mu(), 'price'); const disc = Math.round(Number(l.discountPct ?? 0) * 100); const vat = Math.round(Number(l.vatPct ?? 0) * 100);
    if (price < 0 || !(disc >= 0 && disc <= 10000) || !(vat >= 0 && vat <= 10000)) throw bad('Invalid line');
    this.db.prepare('INSERT INTO service_job_lines(job_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp,vat_bp) VALUES (?,?,?,?,?,?,?,?)').run(jobId, lineNo, l.itemId ?? null, l.description ?? '', qty, price, disc, vat);
  }
  addLine(jobId: number, l: LineIn) {
    const j = this.raw(jobId); if (j.status === 'invoiced' || j.status === 'cancelled') throw badState('The job is closed');
    const n = (this.db.prepare('SELECT COALESCE(MAX(line_no),0)+1 AS n FROM service_job_lines WHERE job_id = ?').get(jobId) as { n: number }).n;
    this.addLineRow(jobId, n, l); return this.getJob(jobId);
  }
  /** Opens a job from a sales quotation (it keeps the quotation's lines and prices) and marks the quotation converted. */
  jobFromQuotation(quotationId: string, date: string, opts: { title?: string; timeItemId?: number; hourlyRate?: string } = {}, actor = 'system') {
    return inTx(this.db, () => {
      const q = this.documents.get(quotationId);
      if (q.kind !== 'sales_quotation') throw bad('Only a sales quotation can become a job');
      if (q.status !== 'confirmed') throw badState('Confirm the quotation first');
      const mu = this.mu();
      const job = this.createJob({ contactId: q.contactId, title: opts.title ?? `${q.number}`, date, timeItemId: opts.timeItemId, hourlyRate: opts.hourlyRate, quotationId, notes: q.notes,
        lines: q.lines.map((l) => ({ itemId: l.itemId ?? undefined, description: l.description, qty: toDecimalString(l.qtyMilli, 3), unitPrice: toDecimalString(l.unitPriceMinor, mu), discountPct: toDecimalString(l.discountBp, 2), vatPct: toDecimalString(l.vatBp, 2) })) }, actor);
      this.db.prepare(`UPDATE commercial_documents SET status = 'converted', converted_to_kind = 'service_job', converted_to_id = ? WHERE id = ?`).run(job.id, quotationId);
      return job;
    });
  }
  private raw(id: number): JobRow {
    const r = this.db.prepare('SELECT * FROM service_jobs WHERE id = ? AND company_id = ?').get(id, this.cid()) as JobRow | undefined;
    if (!r) throw notFound(`Job ${id}`); return r;
  }
  getJob(id: number) {
    const j = this.raw(id), mu = this.mu();
    const lines = (this.db.prepare('SELECT * FROM service_job_lines WHERE job_id = ? ORDER BY line_no').all(id) as { line_no: number; item_id: number | null; description: string; qty_milli: number; unit_price_minor: number; discount_bp: number; vat_bp: number }[])
      .map((l) => ({ lineNo: l.line_no, itemId: l.item_id, description: l.description, qtyMilli: l.qty_milli, unitPriceMinor: l.unit_price_minor, discountBp: l.discount_bp, vatBp: l.vat_bp }));
    const t = this.db.prepare('SELECT COALESCE(SUM(hours_milli),0) AS h, COALESCE(SUM(CASE WHEN is_billable = 1 AND billed_invoice_id IS NULL THEN hours_milli END),0) AS u FROM time_entries WHERE job_id = ?').get(id) as { h: number; u: number };
    return { id: j.id, number: j.number, contactId: j.contact_id, title: j.title, status: j.status, quotationId: j.quotation_id, openedDate: j.opened_date, dueDate: j.due_date, timeItemId: j.time_item_id, hourlyRateMinor: j.hourly_rate_minor,
      invoiceId: j.invoice_id, notes: j.notes, lines, hoursMilli: t.h, unbilledHoursMilli: t.u, unbilledTimeMinor: mulDivRound(t.u, j.hourly_rate_minor, 1000), minorUnits: mu };
  }
  listJobs(f: { status?: string; contactId?: number } = {}) {
    return (this.db.prepare(`SELECT id FROM service_jobs WHERE company_id = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR contact_id = ?) ORDER BY id DESC LIMIT 500`).all(this.cid(), f.status ?? null, f.status ?? null, f.contactId ?? null, f.contactId ?? null) as { id: number }[]).map((r) => this.getJob(r.id));
  }
  setStatus(id: number, status: JobStatus, actor = 'system') {
    const j = this.raw(id);
    if (status === 'invoiced') throw bad('A job becomes invoiced by invoicing it');
    if (!NEXT[j.status].includes(status)) throw badState(`A ${j.status} job cannot become ${status}`);
    this.db.prepare('UPDATE service_jobs SET status = ? WHERE id = ?').run(status, id);
    this.audit.append(actor, 'job.status', 'service_job', id, { from: j.status, to: status });
    return this.getJob(id);
  }

  // ───────────── time ─────────────
  logTime(i: { jobId?: number; retainerId?: number; date: string; hours: string; description?: string; billable?: boolean }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    if ((i.jobId == null) === (i.retainerId == null)) throw bad('Log time against a job or a retainer');
    const h = this.num(i.hours, 3, 'hours'); if (h <= 0 || h > 24000) throw bad('Hours must be between 0 and 24');
    if (i.jobId != null) { const j = this.raw(i.jobId); if (j.status === 'invoiced' || j.status === 'cancelled') throw badState('The job is closed'); }
    if (i.retainerId != null) this.retainerRaw(i.retainerId);
    const r = this.db.prepare('INSERT INTO time_entries(company_id,job_id,retainer_id,work_date,hours_milli,who,description,is_billable) VALUES (?,?,?,?,?,?,?,?)')
      .run(this.cid(), i.jobId ?? null, i.retainerId ?? null, i.date, h, actor, (i.description ?? '').slice(0, 300), i.billable === false ? 0 : 1);
    return Number(r.lastInsertRowid);
  }
  timeEntries(f: { jobId?: number; retainerId?: number }) {
    return (this.db.prepare('SELECT * FROM time_entries WHERE company_id = ? AND (? IS NULL OR job_id = ?) AND (? IS NULL OR retainer_id = ?) ORDER BY work_date DESC, id DESC LIMIT 500').all(this.cid(), f.jobId ?? null, f.jobId ?? null, f.retainerId ?? null, f.retainerId ?? null) as Record<string, any>[])
      .map((r) => ({ id: r.id, jobId: r.job_id, retainerId: r.retainer_id, date: r.work_date, hoursMilli: r.hours_milli, who: r.who, description: r.description, billable: !!r.is_billable, billedInvoiceId: r.billed_invoice_id }));
  }

  // ───────────── invoicing ─────────────
  /** Draft (or issued) sales invoice of the job: its fixed lines plus unbilled billable hours at the job's rate. Marks the time billed and the job invoiced. */
  invoiceJob(id: number, date: string, opts: { issue?: boolean } = {}, actor = 'system') {
    if (!isIsoDate(date)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const j = this.raw(id), mu = this.mu();
      if (j.status !== 'completed') throw badState('Complete the job before invoicing it');
      const lines: InvoiceLineInput[] = (this.db.prepare('SELECT * FROM service_job_lines WHERE job_id = ? ORDER BY line_no').all(id) as { item_id: number | null; description: string; qty_milli: number; unit_price_minor: number; discount_bp: number; vat_bp: number }[])
        .map((l) => ({ itemId: l.item_id ?? undefined, description: l.description || undefined, qty: toDecimalString(l.qty_milli, 3), unitPrice: toDecimalString(l.unit_price_minor, mu), discountPct: toDecimalString(l.discount_bp, 2), vatPct: toDecimalString(l.vat_bp, 2) }));
      const entries = this.db.prepare('SELECT id, hours_milli FROM time_entries WHERE job_id = ? AND is_billable = 1 AND billed_invoice_id IS NULL').all(id) as { id: number; hours_milli: number }[];
      const hours = entries.reduce((s, e) => s + e.hours_milli, 0);
      if (hours > 0) {
        if (!j.time_item_id || j.hourly_rate_minor <= 0) throw bad('Set the job\'s time item and hourly rate before billing hours');
        lines.push({ itemId: j.time_item_id, description: `${j.title} — ${toDecimalString(hours, 3)} h`, qty: toDecimalString(hours, 3), unitPrice: toDecimalString(j.hourly_rate_minor, mu) });
      }
      if (!lines.length) throw bad('Nothing to invoice');
      const draft = this.invoices.createDraft({ kind: 'sales', contactId: j.contact_id, issueDate: date, notes: `${j.number} ${j.title}`, lines }, actor);
      const inv = opts.issue ? this.invoices.issue(draft.id, actor) : draft;
      for (const e of entries) this.db.prepare('UPDATE time_entries SET billed_invoice_id = ? WHERE id = ?').run(draft.id, e.id);
      this.db.prepare(`UPDATE service_jobs SET status = 'invoiced', invoice_id = ? WHERE id = ?`).run(draft.id, id);
      this.audit.append(actor, 'job.invoice', 'service_job', id, { invoice: draft.id, hours });
      return { job: this.getJob(id), invoice: inv };
    });
  }

  // ───────────── retainers ─────────────
  createRetainer(i: { contactId: number; name: string; feeItemId: number; fee: string; includedHours?: string; overageItemId?: number; overageRate?: string; startDate: string; endDate?: string }, actor = 'system') {
    if (!i.name?.trim()) throw bad('Name is required'); if (!isIsoDate(i.startDate) || (i.endDate && !isIsoDate(i.endDate))) throw bad('Invalid date');
    const fee = this.num(i.fee, this.mu(), 'fee'); const inc = i.includedHours ? this.num(i.includedHours, 3, 'hours') : 0; const rate = i.overageRate ? this.num(i.overageRate, this.mu(), 'rate') : 0;
    if (fee < 0 || inc < 0 || rate < 0) throw bad('Negative amounts are not allowed');
    if (rate > 0 && !i.overageItemId) throw bad('Choose the service item for overage hours');
    return inTx(this.db, () => {
      const number = nextNumber(this.db, 'retainer', 'RET');
      const r = this.db.prepare(`INSERT INTO retainers(company_id,number,contact_id,name,fee_item_id,fee_minor,included_hours_milli,overage_item_id,overage_rate_minor,start_date,end_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(this.cid(), number, i.contactId, i.name.trim().slice(0, 120), i.feeItemId, fee, inc, i.overageItemId ?? null, rate, i.startDate, i.endDate ?? null);
      this.audit.append(actor, 'retainer.create', 'retainer', Number(r.lastInsertRowid), { number });
      return this.retainerGet(Number(r.lastInsertRowid));
    });
  }
  private retainerRaw(id: number) {
    const r = this.db.prepare('SELECT * FROM retainers WHERE id = ? AND company_id = ?').get(id, this.cid()) as Record<string, any> | undefined;
    if (!r) throw notFound(`Retainer ${id}`); return r;
  }
  retainerGet(id: number) {
    const r = this.retainerRaw(id);
    const bills = this.db.prepare('SELECT period, invoice_id, hours_milli, overage_hours_milli, amount_minor FROM retainer_bills WHERE retainer_id = ? ORDER BY period DESC').all(id) as Record<string, any>[];
    return { id: r.id, number: r.number, contactId: r.contact_id, name: r.name, feeItemId: r.fee_item_id, feeMinor: r.fee_minor, includedHoursMilli: r.included_hours_milli, overageItemId: r.overage_item_id, overageRateMinor: r.overage_rate_minor,
      startDate: r.start_date, endDate: r.end_date, isActive: !!r.is_active, bills: bills.map((b) => ({ period: b.period, invoiceId: b.invoice_id, hoursMilli: b.hours_milli, overageHoursMilli: b.overage_hours_milli, amountMinor: b.amount_minor })) };
  }
  listRetainers() { return (this.db.prepare('SELECT id FROM retainers WHERE company_id = ? ORDER BY id DESC').all(this.cid()) as { id: number }[]).map((r) => this.retainerGet(r.id)); }
  setRetainerActive(id: number, active: boolean) { this.retainerRaw(id); this.db.prepare('UPDATE retainers SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id); return this.retainerGet(id); }
  /** One invoice per retainer and month: the fixed fee plus the hours above the included allowance at the overage rate. A period can be billed once. */
  billRetainer(id: number, period: string, date: string, opts: { issue?: boolean } = {}, actor = 'system') {
    if (!/^\d{4}-\d{2}$/.test(period) || !isIsoDate(date)) throw bad('Invalid period or date');
    return inTx(this.db, () => {
      const r = this.retainerRaw(id), mu = this.mu();
      if (!r.is_active) throw badState('The retainer is paused');
      if (period < String(r.start_date).slice(0, 7) || (r.end_date && period > String(r.end_date).slice(0, 7))) throw bad('The period is outside the retainer\'s dates');
      if (this.db.prepare('SELECT 1 FROM retainer_bills WHERE retainer_id = ? AND period = ?').get(id, period)) throw badState(`${period} has already been billed`);
      const entries = this.db.prepare(`SELECT id, hours_milli FROM time_entries WHERE retainer_id = ? AND is_billable = 1 AND billed_invoice_id IS NULL AND substr(work_date,1,7) = ?`).all(id, period) as { id: number; hours_milli: number }[];
      const hours = entries.reduce((s, e) => s + e.hours_milli, 0), over = Math.max(0, hours - r.included_hours_milli);
      const lines: InvoiceLineInput[] = [{ itemId: r.fee_item_id, description: `${r.name} — ${period}`, qty: '1', unitPrice: toDecimalString(r.fee_minor, mu) }];
      if (over > 0 && r.overage_rate_minor > 0) lines.push({ itemId: r.overage_item_id, description: `${r.name} — ${toDecimalString(over, 3)} h ${period}`, qty: toDecimalString(over, 3), unitPrice: toDecimalString(r.overage_rate_minor, mu) });
      const draft = this.invoices.createDraft({ kind: 'sales', contactId: r.contact_id, issueDate: date, notes: `${r.number} ${period}`, lines }, actor);
      const inv = opts.issue ? this.invoices.issue(draft.id, actor) : draft;
      for (const e of entries) this.db.prepare('UPDATE time_entries SET billed_invoice_id = ? WHERE id = ?').run(draft.id, e.id);
      this.db.prepare('INSERT INTO retainer_bills(retainer_id,period,invoice_id,hours_milli,overage_hours_milli,amount_minor) VALUES (?,?,?,?,?,?)').run(id, period, draft.id, hours, over, inv.totalMinor);
      this.audit.append(actor, 'retainer.bill', 'retainer', id, { period, invoice: draft.id, hours, over });
      return { retainer: this.retainerGet(id), invoice: inv };
    });
  }
}
