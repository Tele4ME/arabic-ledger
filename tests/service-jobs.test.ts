import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';

let t: ReturnType<typeof setup>; let cust: number, svc: number, hourly: number;
beforeEach(() => {
  t = setup();
  cust = t.s.contacts.create({ kind: 'customer', nameAr: 'عميل' }).id;
  svc = t.s.inventory.createItem({ sku: 'SV1', nameAr: 'تصميم', isStock: false, salePrice: '500.00' } as never).id;
  hourly = t.s.inventory.createItem({ sku: 'HR', nameAr: 'ساعة استشارة', isStock: false, salePrice: '0' } as never).id;
});
const quote = () => {
  const q = t.s.documents.create({ kind: 'sales_quotation', contactId: cust, date: '2026-03-01', lines: [{ itemId: svc, qty: '2', unitPrice: '500.00' }] });
  t.s.documents.setStatus(q.id, 'confirmed'); return q;
};

describe('quotation → job → invoice', () => {
  it('keeps quote lines, marks the quote converted, bills fixed lines plus unbilled hours once', () => {
    const q = quote();
    const job = t.s.serviceJobs.jobFromQuotation(q.id, '2026-03-02', { timeItemId: hourly, hourlyRate: '100.00' }, 'amy');
    expect(job.lines).toHaveLength(1); expect(t.s.documents.get(q.id).status).toBe('converted');
    expect(t.code(() => t.s.serviceJobs.jobFromQuotation(q.id, '2026-03-02'))).toBe('LEDGER_BAD_STATE');
    t.s.serviceJobs.setStatus(job.id, 'in_progress');
    t.s.serviceJobs.logTime({ jobId: job.id, date: '2026-03-03', hours: '2.5' }, 'amy');
    t.s.serviceJobs.logTime({ jobId: job.id, date: '2026-03-04', hours: '1', billable: false });
    expect(t.s.serviceJobs.getJob(job.id)).toMatchObject({ hoursMilli: 3500, unbilledHoursMilli: 2500, unbilledTimeMinor: 25000 });
    expect(t.code(() => t.s.serviceJobs.invoiceJob(job.id, '2026-03-10'))).toBe('LEDGER_BAD_STATE');       // not completed
    t.s.serviceJobs.setStatus(job.id, 'completed');
    const r = t.s.serviceJobs.invoiceJob(job.id, '2026-03-10', { issue: true }, 'amy');
    expect(r.invoice.subtotalMinor).toBe(100000 + 25000);
    expect(r.job.status).toBe('invoiced'); expect(t.bal('1103')).toBe(r.invoice.totalMinor);
    expect(t.s.serviceJobs.timeEntries({ jobId: job.id }).filter((e) => e.billedInvoiceId).length).toBe(1);   // the non-billable entry stays unbilled
    expect(t.code(() => t.s.serviceJobs.invoiceJob(job.id, '2026-03-11'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.s.serviceJobs.logTime({ jobId: job.id, date: '2026-03-12', hours: '1' }))).toBe('LEDGER_BAD_STATE');
  });
  it('rules: unconfirmed or non-quotation documents, hours without a rate, status machine, validation', () => {
    const q = t.s.documents.create({ kind: 'sales_quotation', contactId: cust, date: '2026-03-01', lines: [{ itemId: svc, qty: '1', unitPrice: '10.00' }] });
    expect(t.code(() => t.s.serviceJobs.jobFromQuotation(q.id, '2026-03-02'))).toBe('LEDGER_BAD_STATE');
    const j = t.s.serviceJobs.createJob({ contactId: cust, title: 'x', date: '2026-03-01', lines: [{ itemId: svc, qty: '1', unitPrice: '10.00' }] });
    t.s.serviceJobs.logTime({ jobId: j.id, date: '2026-03-02', hours: '1' });
    t.s.serviceJobs.setStatus(j.id, 'completed');
    expect(t.code(() => t.s.serviceJobs.invoiceJob(j.id, '2026-03-05'))).toBe('LEDGER_INVALID_INPUT');       // hours but no time item / rate
    expect(t.code(() => t.s.serviceJobs.setStatus(j.id, 'open'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.s.serviceJobs.logTime({ jobId: j.id, date: '2026-03-02', hours: '25' }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.serviceJobs.logTime({ date: '2026-03-02', hours: '1' }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.serviceJobs.createJob({ contactId: cust, title: ' ', date: '2026-03-01' }))).toBe('LEDGER_INVALID_INPUT');
    expect(() => t.db.prepare('UPDATE time_entries SET hours_milli = 5 WHERE job_id = ?').run(j.id)).not.toThrow();   // unbilled may change
  });
  it('a billed time entry is frozen at the database level', () => {
    const j = t.s.serviceJobs.createJob({ contactId: cust, title: 'x', date: '2026-03-01', timeItemId: hourly, hourlyRate: '50.00' });
    t.s.serviceJobs.logTime({ jobId: j.id, date: '2026-03-02', hours: '1' });
    t.s.serviceJobs.setStatus(j.id, 'completed'); t.s.serviceJobs.invoiceJob(j.id, '2026-03-05');
    expect(() => t.db.prepare('UPDATE time_entries SET hours_milli = 5 WHERE job_id = ?').run(j.id)).toThrow(/POSTED_IMMUTABLE/);
    expect(() => t.db.prepare('DELETE FROM time_entries WHERE job_id = ?').run(j.id)).toThrow(/POSTED_IMMUTABLE/);
  });
});

describe('retainers', () => {
  const mk = () => t.s.serviceJobs.createRetainer({ contactId: cust, name: 'Support', feeItemId: svc, fee: '1000.00', includedHours: '10', overageItemId: hourly, overageRate: '120.00', startDate: '2026-01-01' });
  it('bills the fee plus hours above the allowance, once per month, and only that month\'s time', () => {
    const r = mk();
    t.s.serviceJobs.logTime({ retainerId: r.id, date: '2026-03-05', hours: '8' });
    t.s.serviceJobs.logTime({ retainerId: r.id, date: '2026-03-20', hours: '4.5' });
    t.s.serviceJobs.logTime({ retainerId: r.id, date: '2026-04-02', hours: '3' });
    const b = t.s.serviceJobs.billRetainer(r.id, '2026-03', '2026-03-31', { issue: true });
    expect(b.invoice.subtotalMinor).toBe(130000);   // 1000.00 + 2.5 h × 120.00 = 1300.00
    expect(b.retainer.bills[0]).toMatchObject({ period: '2026-03', hoursMilli: 12500, overageHoursMilli: 2500 });
    expect(t.code(() => t.s.serviceJobs.billRetainer(r.id, '2026-03', '2026-03-31'))).toBe('LEDGER_BAD_STATE');
    const apr = t.s.serviceJobs.billRetainer(r.id, '2026-04', '2026-04-30');
    expect(apr.invoice.subtotalMinor).toBe(100000);                                         // 3 h are inside the 10 h allowance
    expect(t.code(() => t.s.serviceJobs.billRetainer(r.id, '2025-12', '2026-01-05'))).toBe('LEDGER_INVALID_INPUT');
  });
  it('paused retainers are not billed; overage needs a service item', () => {
    const r = mk(); t.s.serviceJobs.setRetainerActive(r.id, false);
    expect(t.code(() => t.s.serviceJobs.billRetainer(r.id, '2026-02', '2026-02-28'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.s.serviceJobs.createRetainer({ contactId: cust, name: 'x', feeItemId: svc, fee: '1', overageRate: '5', startDate: '2026-01-01' }))).toBe('LEDGER_INVALID_INPUT');
  });
});
