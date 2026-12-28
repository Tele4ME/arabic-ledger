import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { setup } from './helpers';
import { tableToXlsx } from '../src/main/services/export.service';

type T = ReturnType<typeof setup>;
let t: T; let cust: number; let supp: number; let item: number; let ccA: number; let ccB: number; let ccA1: number;
const bal = (code: string) => t.bal(code);

beforeEach(() => {
  t = setup();
  t.db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date) VALUES ('2025','2025-01-01','2025-12-31')`).run();
  cust = t.s.contacts.create({ kind: 'customer', nameAr: 'عميل' }).id;
  supp = t.s.contacts.create({ kind: 'supplier', nameAr: 'مورد' }).id;
  item = t.s.inventory.createItem({ sku: 'A1', nameAr: 'صنف', salePrice: '100.00', isStock: false }).id;
  ccA = t.s.accounts.createCostCenter({ code: 'A', nameAr: 'فرع أ' }).id;
  ccA1 = t.s.accounts.createCostCenter({ code: 'A1', nameAr: 'قسم أ1', parentId: ccA }).id;
  ccB = t.s.accounts.createCostCenter({ code: 'B', nameAr: 'فرع ب' }).id;
});
const sell = (date: string, price: string, extra: Record<string, unknown> = {}, qty = '1') => {
  const d = t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: date, lines: [{ itemId: item, qty, unitPrice: price, ...extra }] });
  return t.s.invoices.issue(d.id);
};

describe('0.13 cost-center slicing', () => {
  it('income statement filters by cost center including its children; the slices add up to the whole', () => {
    sell('2026-03-05', '1000.00', { costCenterId: ccA });
    sell('2026-03-06', '400.00', { costCenterId: ccA1 });
    sell('2026-03-07', '250.00', { costCenterId: ccB });
    sell('2026-03-08', '50.00');
    const rev = (id?: number) => t.s.reports.incomeStatement({ costCenterId: id, from: '2026-03-01', to: '2026-03-31' }).revenue.total;
    expect(rev(ccA)).toBe(140000);          // A + its child A1
    expect(rev(ccA1)).toBe(40000);
    expect(rev(ccB)).toBe(25000);
    expect(rev()).toBe(170000);
    const m = t.s.reports.incomeByCostCenter({ from: '2026-03-01', to: '2026-03-31' });
    expect(m.columns.map((c) => c.code)).toEqual(['A', 'A1', 'B', '']);          // only centers with activity, plus "unassigned"
    expect(m.revenue.totalMinor).toBe(170000);
    expect(Object.values(m.revenue.totals).reduce((a, b) => a + b, 0)).toBe(170000);
    expect(m.revenue.totals['none']).toBe(5000);
    expect(m.netMinor).toBe(170000);
  });
  it('trial balance and ledger respect the cost center; unknown center is refused', () => {
    sell('2026-03-05', '1000.00', { costCenterId: ccA });
    sell('2026-03-06', '400.00', { costCenterId: ccB });
    const tb = t.s.reports.trialBalance({ costCenterId: ccB });
    expect(tb.rows.reduce((s, r) => s + r.creditMinor, 0)).toBe(40000);
    const acc = t.acct(t.s.settings.get('acc_sales')!);
    expect(t.s.reports.generalLedger({ accountId: acc, costCenterId: ccA }).totalCreditMinor).toBe(100000);
    expect(() => t.s.reports.incomeStatement({ costCenterId: 99999 })).toThrow(/Cost center/);
    expect(() => sell('2026-03-09', '1.00', { costCenterId: 99999 })).toThrow(/cost center not found/);
  });
});

describe('0.13 comparatives', () => {
  it('comparison periods: same length before / same dates last year; month ends handled', () => {
    expect(t.s.reports.comparePeriod('2026-03-01', '2026-03-31', 'previous')).toEqual({ from: '2026-01-29', to: '2026-02-28' });
    expect(t.s.reports.comparePeriod('2026-03-01', '2026-03-31', 'year')).toEqual({ from: '2025-03-01', to: '2025-03-31' });
    expect(t.s.reports.comparePeriod('2024-02-29', '2024-02-29', 'year')).toEqual({ from: '2023-02-28', to: '2023-02-28' });
    expect(() => t.s.reports.comparePeriod('2026-03-31', '2026-03-01', 'year')).toThrow();
  });
  it('income statement vs previous period and vs last year (across fiscal years), with change and %', () => {
    sell('2026-02-10', '800.00'); sell('2026-03-10', '1000.00'); sell('2025-03-12', '500.00');
    const prev = t.s.reports.incomeStatementComparative({ from: '2026-03-01', to: '2026-03-31', compare: 'previous' });
    expect(prev.revenue).toMatchObject({ currentMinor: 100000, previousMinor: 80000, changeMinor: 20000, changePct: 25 });
    expect(prev.net).toMatchObject({ currentMinor: 100000, previousMinor: 80000 });
    const yr = t.s.reports.incomeStatementComparative({ from: '2026-03-01', to: '2026-03-31', compare: 'year' });
    expect(yr.revenue).toMatchObject({ currentMinor: 100000, previousMinor: 50000, changePct: 100 });
    expect(yr.revenue.rows).toHaveLength(1); expect(yr.revenue.rows[0]).toMatchObject({ currentMinor: 100000, previousMinor: 50000 });
    const none = t.s.reports.incomeStatementComparative({ from: '2026-05-01', to: '2026-05-31', compare: 'custom', compareFrom: '2026-03-01', compareTo: '2026-03-31' });
    expect(none.revenue).toMatchObject({ currentMinor: 0, previousMinor: 100000, changePct: -100 });
    expect(() => t.s.reports.incomeStatementComparative({ compare: 'custom' })).toThrow(/Comparison dates/);
  });
  it('a year that was closed still compares correctly (closing entries are excluded)', () => {
    sell('2025-06-10', '300.00');
    const fy = t.db.prepare(`SELECT id FROM fiscal_years WHERE name = '2025'`).get() as { id: number };
    t.s.periods.closeYear(fy.id, 'admin');
    sell('2026-06-10', '450.00');
    const r = t.s.reports.incomeStatementComparative({ from: '2026-01-01', to: '2026-12-31', compare: 'year' });
    expect(r.revenue).toMatchObject({ currentMinor: 45000, previousMinor: 30000 });
  });
  it('balance sheet at two dates is balanced on both sides and shows the change', () => {
    sell('2025-06-10', '300.00');
    t.s.periods.closeYear((t.db.prepare(`SELECT id FROM fiscal_years WHERE name = '2025'`).get() as { id: number }).id, 'admin');      // balances carry into 2026 by the opening entry
    sell('2026-06-10', '450.00');
    const r = t.s.reports.balanceSheetComparative({ asOf: '2026-06-30', compareAsOf: '2025-06-30' });
    expect(r.balanced).toBe(true);
    expect(r.assets.previousMinor).toBe(34500); expect(r.assets.currentMinor).toBe(34500 + 51750);   // incl. 15 % VAT receivable
    expect(r.assets.changePct).toBe(150);
  });
});

describe('0.13 export from the report data', () => {
  it('every new report becomes a table, a PDF page and an Excel sheet with real numbers', async () => {
    sell('2026-03-10', '1000.00', { costCenterId: ccA }); sell('2025-03-10', '600.00');
    const glAcc = t.acct(t.s.settings.get('acc_sales')!);
    const args = { from: '2026-03-01', to: '2026-03-31', asOf: '2026-03-31', compare: 'year' as const, accountId: glAcc, costCenterId: undefined };
    for (const r of ['incomeStatementCompare', 'balanceSheetCompare', 'incomeByCostCenter', 'generalLedger', 'vatReturn'] as const) {
      for (const lang of ['ar', 'en'] as const) {
        const tb = t.s.exports.table(r, args, lang);
        expect(tb.rows.length, r).toBeGreaterThan(0);
        expect(t.s.exports.reportPdfHtml(r, args, lang).html).toContain(tb.title.replace(/&/g, '&amp;'));
      }
    }
    expect(t.s.exports.table('incomeStatementCompare', { ...args, costCenterId: ccA }, 'en').subtitle).toContain('A ');
    const x = await t.s.exports.reportXlsx('incomeStatementCompare', args, 'en');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(x.bytes) as never);
    const ws = wb.worksheets[0]!; const row = ws.getRow(5);     // first revenue line
    expect(typeof row.getCell(2).value).toBe('number');
    expect(await tableToXlsx(t.s.exports.table('cashFlow', { from: '2026-01-01', to: '2026-12-31' }, 'ar'), 'ar')).toBeInstanceOf(Uint8Array);
  });
});

describe('0.14 price lists', () => {
  it('customer price list overrides the item price; quantity tiers; explicit price wins; inactive list ignored', () => {
    const l = t.s.pricing.create({ code: 'WS', nameAr: 'جملة' });
    t.s.pricing.setPrice(l.id, item, '90.00'); t.s.pricing.setPrice(l.id, item, '80.00', '10');
    t.s.pricing.setContactList(cust, l.id);
    const price = (qty: string, unitPrice?: string) => t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-03-01', lines: [{ itemId: item, qty, unitPrice }] }).lines[0]!.unitPriceMinor;
    expect(price('1')).toBe(9000); expect(price('9.999')).toBe(9000); expect(price('10')).toBe(8000); expect(price('50')).toBe(8000);
    expect(price('1', '95.00')).toBe(9500);
    expect(t.s.pricing.resolve(item, cust, '12')).toEqual({ priceMinor: 8000, source: 'priceList', priceListId: l.id });
    expect(t.s.pricing.resolve(item, null, '12')).toEqual({ priceMinor: 10000, source: 'item', priceListId: null });
    const other = t.s.contacts.create({ kind: 'customer', nameAr: 'آخر' }).id;
    expect(t.s.invoices.createDraft({ kind: 'sales', contactId: other, issueDate: '2026-03-01', lines: [{ itemId: item, qty: '1' }] }).lines[0]!.unitPriceMinor).toBe(10000);
    t.s.pricing.setActive(l.id, false); expect(price('1')).toBe(10000);
    t.s.pricing.setActive(l.id, true); t.s.pricing.removePrice(l.id, item, '10'); expect(price('50')).toBe(9000);
    t.s.pricing.setContactList(cust, null); expect(price('1')).toBe(10000);
    expect(t.s.pricing.list()[0]).toMatchObject({ code: 'WS', itemCount: 1, customerCount: 0 });
    expect(() => t.s.pricing.setContactList(cust, 999)).toThrow(); expect(() => t.s.pricing.setPrice(l.id, 9999, '1')).toThrow();
  });
  it('quotations pick up the price list too', () => {
    const l = t.s.pricing.create({ code: 'VIP', nameAr: 'مميز' }); t.s.pricing.setPrice(l.id, item, '70.00'); t.s.pricing.setContactList(cust, l.id);
    const q = t.s.documents.create({ kind: 'sales_quotation', contactId: cust, date: '2026-03-01', lines: [{ itemId: item, qty: '1' }] } as never);
    expect(q.lines[0]!.unitPriceMinor).toBe(7000);
  });
});

describe('0.14 VAT categories and per-rate return', () => {
  it('zero-rated and exempt lines carry no VAT, are refused a VAT %, and appear on their own rows', () => {
    sell('2026-03-05', '1000.00');                                                    // standard 15 %
    sell('2026-03-06', '400.00', { vatCategory: 'zero' });
    sell('2026-03-07', '300.00', { vatCategory: 'exempt' });
    sell('2026-03-08', '200.00', { vatPct: '5' });                                    // another standard rate
    expect(() => sell('2026-03-09', '1.00', { vatCategory: 'zero', vatPct: '15' })).toThrow(/zero-rated line cannot carry VAT/);
    const r = t.s.reports.vatReturn({ from: '2026-03-01', to: '2026-03-31' });
    const row = (cat: string, bp = 0) => r.rows.find((x) => x.side === 'output' && x.category === cat && x.vatBp === bp)!;
    expect(row('standard', 1500)).toMatchObject({ taxableMinor: 100000, vatMinor: 15000, documents: 1 });
    expect(row('standard', 500)).toMatchObject({ taxableMinor: 20000, vatMinor: 1000 });
    expect(row('zero')).toMatchObject({ taxableMinor: 40000, vatMinor: 0 });
    expect(row('exempt')).toMatchObject({ taxableMinor: 30000, vatMinor: 0 });
    expect(r.output).toEqual({ taxableMinor: 190000, vatMinor: 16000, documents: 4 });
    expect(r.rows.map((x) => `${x.category}${x.vatBp}`)).toEqual(['standard1500', 'standard500', 'zero0', 'exempt0']);       // report order
    expect(bal(t.s.settings.get('acc_vat_out')!)).toBe(-16000);   // ledger agrees with the return
  });
  it('item default category, returns netted per row, purchases on the input side, net payable', () => {
    const food = t.s.inventory.createItem({ sku: 'F1', nameAr: 'غذاء', salePrice: '10.00', isStock: false, vatCategory: 'zero' }).id;
    expect(t.s.inventory.getItem(food)).toMatchObject({ vatCategory: 'zero', vatBp: 0 });
    const d = t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-03-05', lines: [{ itemId: food, qty: '10' }, { itemId: item, qty: '1' }] });
    expect(d.lines.map((l) => [l.vatCategory, l.vatBp])).toEqual([['zero', 0], ['standard', 1500]]);
    const inv = t.s.invoices.issue(d.id);
    const cn = t.s.invoices.createDraft({ kind: 'sales_return', contactId: cust, issueDate: '2026-03-20', relatedInvoiceId: inv.id, lines: [{ itemId: food, qty: '2' }] });
    t.s.invoices.issue(cn.id);
    const p = t.s.invoices.createDraft({ kind: 'purchase', contactId: supp, issueDate: '2026-03-10', lines: [{ description: 'مصروف', qty: '1', unitPrice: '200.00' }, { description: 'إيجار معفى', qty: '1', unitPrice: '50.00', vatCategory: 'exempt' }] });
    t.s.invoices.issue(p.id);
    const r = t.s.reports.vatReturn({ from: '2026-03-01', to: '2026-03-31' });
    expect(r.rows.find((x) => x.side === 'output' && x.category === 'zero')).toMatchObject({ taxableMinor: 8000, vatMinor: 0 });    // 100 − 20 return
    expect(r.rows.find((x) => x.side === 'input' && x.category === 'exempt')).toMatchObject({ taxableMinor: 5000 });
    expect(r.input).toMatchObject({ taxableMinor: 25000, vatMinor: 3000 });
    expect(r.netPayableMinor).toBe(r.output.vatMinor - 3000);
    expect(r.output.vatMinor).toBe(1500);
  });
  it('foreign-currency invoices are converted line by line into the base currency', () => {
    t.s.fx.setRate('USD', '2026-03-01', '3.75');
    const usd = t.s.contacts.create({ kind: 'customer', nameAr: 'دولاري' }).id;
    const d = t.s.invoices.createDraft({ kind: 'sales', contactId: usd, issueDate: '2026-03-05', currency: 'USD', lines: [{ itemId: item, qty: '1', unitPrice: '100.00' }, { itemId: item, qty: '1', unitPrice: '40.00', vatCategory: 'zero' }] });
    const inv = t.s.invoices.issue(d.id);
    const r = t.s.reports.vatReturn({ from: '2026-03-01', to: '2026-03-31' });
    expect(r.output.taxableMinor).toBe(inv.baseSubtotalMinor ?? (t.db.prepare('SELECT base_subtotal_minor b FROM invoices WHERE id = ?').get(inv.id) as { b: number }).b);
    expect(r.output.vatMinor).toBe(5625);
  });
});

describe('0.14 recurring invoices', () => {
  const mk = (o: Record<string, unknown> = {}) => t.s.recurringInvoices.create({ name: 'إيجار', kind: 'sales', contactId: cust, frequency: 'monthly', startDate: '2026-01-31', lines: [{ itemId: item, qty: '1', unitPrice: '500.00' }], ...o } as never);
  it('creates one draft per due month, keeps the day of month, never twice, remembers the history', () => {
    const { id } = mk();
    const r = t.s.recurringInvoices.runDue('2026-04-15');
    expect(r.created.map((c) => c.date)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(r.created.every((c) => c.status === 'draft')).toBe(true);
    expect(t.s.recurringInvoices.list()[0]).toMatchObject({ nextDate: '2026-04-30', id });
    expect(t.s.recurringInvoices.runDue('2026-04-15').created).toEqual([]);
    expect(t.s.recurringInvoices.runs(id)).toHaveLength(3);
    expect(t.s.recurringInvoices.runDue('2026-04-30').created.map((c) => c.date)).toEqual(['2026-04-30']);
  });
  it('auto-issue posts to the ledger; end date stops it; paused templates do nothing; weekly and yearly steps', () => {
    mk({ autoIssue: true, startDate: '2026-02-01', endDate: '2026-03-15' });
    const r = t.s.recurringInvoices.runDue('2026-12-31');
    expect(r.created.map((c) => [c.date, c.status])).toEqual([['2026-02-01', 'issued'], ['2026-03-01', 'issued']]);
    expect(bal(t.s.settings.get('acc_ar')!)).toBe(2 * 57500);
    const w = mk({ name: 'أسبوعي', frequency: 'weekly', startDate: '2026-06-01' }); t.s.recurringInvoices.setActive(w.id, false);
    expect(t.s.recurringInvoices.runDue('2026-06-30').created).toEqual([]);
    t.s.recurringInvoices.setActive(w.id, true);
    expect(t.s.recurringInvoices.runDue('2026-06-15').created.map((c) => c.date)).toEqual(['2026-06-01', '2026-06-08', '2026-06-15']);
    const y = mk({ name: 'سنوي', frequency: 'yearly', startDate: '2024-02-29', autoIssue: true });
    expect(t.s.recurringInvoices.runDue('2026-03-01').warnings.length).toBe(1);           // 2024 is outside any fiscal year → reported, paused, not skipped
    expect(t.s.recurringInvoices.list().find((x) => x.id === y.id)).toMatchObject({ isActive: false, nextDate: '2024-02-29' });
  });
  it('invalid templates are refused when created', () => {
    expect(() => mk({ lines: [{ qty: '1' }] })).toThrow();
    expect(() => mk({ kind: 'purchase' })).toThrow(/not a supplier/);
    expect(() => mk({ endDate: '2025-01-01' })).toThrow(/Invalid dates/);
    expect(t.s.recurringInvoices.list()).toHaveLength(0);
  });
});
