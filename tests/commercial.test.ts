import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';

let t: ReturnType<typeof setup>;
let cust: number, supp: number, item: number;
beforeEach(() => {
  t = setup();
  t.s.fx.setRate('USD', '2026-01-01', '3.75');
  cust = t.s.contacts.create({ kind: 'customer', nameAr: 'عميل' }).id;
  supp = t.s.contacts.create({ kind: 'supplier', nameAr: 'مورد' }).id;
  item = t.s.inventory.createItem({ sku: 'A1', nameAr: 'صنف', salePrice: '100.00' }).id;
});

const buy = (qty: string, price: string, date = '2026-02-01') => t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'purchase', contactId: supp, issueDate: date, lines: [{ itemId: item, qty, unitPrice: price }] }).id);
const sell = (qty: string, date = '2026-02-10', contactId = cust, price?: string) => t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales', contactId, issueDate: date, lines: [{ itemId: item, qty, unitPrice: price }] }).id);

describe('purchasing + inventory valuation', () => {
  it('books purchases to inventory/VAT/AP and keeps a weighted-average cost', () => {
    const p1 = buy('10', '50.00');
    expect(p1.totalMinor).toBe(57500); expect(p1.number).toBe('BILL-2026-T01-000001');
    expect(t.bal('1104')).toBe(50000); expect(t.bal('1105')).toBe(7500); expect(t.bal('2101')).toBe(-57500);
    buy('10', '60.00');
    expect(t.s.inventory.stockOf(item)).toEqual({ qtyMilli: 20000, valueMinor: 110000 });
    expect(t.s.inventory.avgUnitCost(item)).toBe(5500);
  });
});

describe('sales', () => {
  beforeEach(() => { buy('10', '50.00'); buy('10', '60.00'); });

  it('posts revenue, VAT, receivable and COGS at average cost', () => {
    const inv = sell('5');
    expect(inv.totalMinor).toBe(57500); expect(inv.number).toBe('INV-2026-T01-000001');
    expect(t.bal('1103')).toBe(57500); expect(t.bal('4101')).toBe(-50000); expect(t.bal('2102')).toBe(-7500);
    expect(t.bal('5101')).toBe(27500);
    expect(t.s.inventory.stockOf(item)).toEqual({ qtyMilli: 15000, valueMinor: 82500 });
    expect(t.s.reports.trialBalance().balanced).toBe(true);
  });

  it('refuses to oversell and leaves no trace', () => {
    const before = t.s.inventory.stockOf(item);
    const d = t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-02-10', lines: [{ itemId: item, qty: '100' }] });
    expect(t.code(() => t.s.invoices.issue(d.id))).toBe('LEDGER_INSUFFICIENT_STOCK');
    expect(t.s.invoices.get(d.id).status).toBe('draft');
    expect(t.s.inventory.stockOf(item)).toEqual(before);
    expect(t.s.journal.list({ sourceType: 'sales_invoice' }).total).toBe(0);
  });

  it('settles with receipts; over-allocation and mismatches are rejected', () => {
    const inv = sell('5');
    t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-20', method: 'bank', amount: '300.00', allocations: [{ invoiceId: inv.id, amount: '300.00' }] });
    expect(t.s.invoices.get(inv.id).outstandingMinor).toBe(27500);
    const r2 = t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-21', method: 'bank', amount: '275.00', allocations: [{ invoiceId: inv.id, amount: '275.00' }] });
    expect(t.s.invoices.get(inv.id).outstandingMinor).toBe(0);
    expect(t.bal('1103')).toBe(0); expect(t.bal('1102')).toBe(57500);
    expect(t.code(() => t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-22', method: 'bank', amount: '1.00', allocations: [{ invoiceId: inv.id, amount: '1.00' }] }))).toBe('LEDGER_OVER_ALLOCATED');
    expect(t.code(() => t.s.payments.record({ kind: 'payment', contactId: supp, date: '2026-02-22', method: 'bank', amount: '1.00', allocations: [{ invoiceId: inv.id, amount: '1.00' }] }))).toBe('LEDGER_INVALID_INPUT'); // supplier payment vs sales invoice
    // voiding a receipt re-opens the invoice
    t.s.payments.void(r2.id);
    expect(t.s.invoices.get(inv.id).outstandingMinor).toBe(27500);
    expect(t.bal('1103')).toBe(27500);
    expect(t.code(() => t.s.invoices.void(inv.id))).toBe('LEDGER_BAD_STATE'); // still has a payment
  });

  it('handles odd totals exactly: split payments leave the sub-ledger at zero', () => {
    const inv = t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-02-10', lines: [{ description: 'خدمة', qty: '3', unitPrice: '33.33' }] }).id);
    expect(inv.totalMinor).toBe(11499);
    t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-11', method: 'cash', amount: '100.00', allocations: [{ invoiceId: inv.id, amount: '100.00' }] });
    t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-12', method: 'cash', amount: '14.99', allocations: [{ invoiceId: inv.id, amount: '14.99' }] });
    expect(t.bal('1103')).toBe(0);
  });

  it('keeps unallocated money as an advance and allocates it later', () => {
    const adv = t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-01', method: 'cash', amount: '200.00' });
    expect(adv.unallocatedMinor).toBe(20000); expect(t.bal('1103')).toBe(-20000);
    const inv = sell('1');                                  // 115.00
    t.s.payments.allocate(adv.id, inv.id, '115.00');
    expect(t.s.invoices.get(inv.id).outstandingMinor).toBe(0);
    expect(t.s.payments.get(adv.id).unallocatedMinor).toBe(8500);
    expect(t.s.contacts.balance(cust).receivableMinor).toBe(-8500);
  });

  it('credit notes return stock at the original cost and reduce the outstanding amount', () => {
    const inv = sell('4');                                  // 460.00, cost 4×55
    const cn = t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales_return', contactId: cust, issueDate: '2026-02-15', relatedInvoiceId: inv.id, lines: [{ itemId: item, qty: '1' }] }).id);
    expect(cn.number).toBe('CN-2026-T01-000001'); expect(cn.totalMinor).toBe(11500);
    expect(t.s.invoices.get(inv.id).outstandingMinor).toBe(34500);
    expect(t.s.inventory.stockOf(item)).toEqual({ qtyMilli: 17000, valueMinor: 93500 }); // 20−4+1 units, value 110000−22000+5500
    expect(t.bal('5101')).toBe(22000 - 5500); expect(t.bal('1103')).toBe(46000 - 11500);
    // settle the remainder exactly
    t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-20', method: 'bank', amount: '345.00', allocations: [{ invoiceId: inv.id, amount: '345.00' }] });
    expect(t.bal('1103')).toBe(0);
  });

  it('voids an unpaid invoice, restoring stock and the ledger', () => {
    const before = t.s.inventory.stockOf(item);
    const inv = sell('2');
    t.s.invoices.void(inv.id);
    expect(t.s.invoices.get(inv.id).status).toBe('void');
    expect(t.s.inventory.stockOf(item)).toEqual(before);
    expect(t.bal('1103')).toBe(0); expect(t.bal('4101')).toBe(0); expect(t.bal('5101')).toBe(0);
    expect(t.code(() => t.s.invoices.deleteDraft(inv.id))).toBe('LEDGER_POSTED_IMMUTABLE');
    expect(t.code(() => t.db.prepare('UPDATE invoices SET total_minor = 1 WHERE id = ?').run(inv.id))).toMatch(/immutable|void/i);
  });

  it('enforces credit limits', () => {
    const limited = t.s.contacts.create({ kind: 'customer', nameAr: 'محدود', creditLimit: '1000.00' }).id;
    sell('1', '2026-03-01', limited, '800.00');            // 920.00
    expect(t.code(() => sell('1', '2026-03-02', limited, '100.00'))).toBe('LEDGER_CREDIT_LIMIT');
  });

  it('transfers, counts and reports stock', () => {
    const wh2 = t.s.inventory.createWarehouse({ code: 'B2', nameAr: 'فرع' }).id;
    const main = t.s.inventory.defaultWarehouseId();
    t.s.inventory.transfer({ itemId: item, fromWarehouseId: main, toWarehouseId: wh2, qty: '5', date: '2026-02-05' });
    expect(t.s.inventory.levelOf(item, wh2)).toBe(5000);
    expect(t.code(() => t.s.inventory.transfer({ itemId: item, fromWarehouseId: wh2, toWarehouseId: main, qty: '6', date: '2026-02-05' }))).toBe('LEDGER_INSUFFICIENT_STOCK');
    const adj = t.s.inventory.adjust({ itemId: item, warehouseId: main, countedQty: '13', date: '2026-02-06', reason: 'count' }); // had 15
    expect(adj.diffMilli).toBe(-2000); expect(adj.valueMinor).toBe(-11000); expect(t.bal('5207')).toBe(11000);
    t.s.inventory.updateItem(item, { reorderPoint: '50' });
    expect(t.s.inventory.lowStock().length).toBe(1);
    sell('3', '2026-02-12');
    const abc = t.s.inventory.abc('2026-01-01', '2026-12-31');
    expect(abc[0]!.class).toBe('A');
    expect(t.s.reports.dashboard().lowStockItems).toBe(1);
  });

  it('sells through POS with change and an immediate receipt', () => {
    const r = t.s.pos.checkout({ date: '2026-02-12', lines: [{ itemId: item, qty: '1' }], payments: [{ method: 'cash', amount: '200.00' }] });
    expect(r.invoice.totalMinor).toBe(11500); expect(r.changeMinor).toBe(8500);
    expect(r.invoice.outstandingMinor).toBe(0); expect(r.receipts.length).toBe(1);
    expect(t.bal('1101')).toBe(11500);
    expect(t.code(() => t.s.pos.checkout({ date: '2026-02-12', lines: [{ itemId: item, qty: '1' }], payments: [{ method: 'cash', amount: '10.00' }] }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.s.journal.list({ sourceType: 'sales_invoice' }).total).toBe(1);   // failed checkout rolled back completely
  });
});

describe('foreign currency', () => {
  it('books FX at invoice and payment rates, realises the difference and revalues incrementally', () => {
    const usd = t.s.contacts.create({ kind: 'customer', nameAr: 'عميل دولاري' }).id;
    const inv = t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales', contactId: usd, issueDate: '2026-03-01', currency: 'USD', lines: [{ description: 'خدمة', qty: '1', unitPrice: '1000.00', vatPct: '0' }] }).id);
    expect(inv.totalMinor).toBe(100000); expect(inv.baseTotalMinor).toBe(375000); expect(t.bal('1103')).toBe(375000);
    t.s.fx.setRate('USD', '2026-03-10', '3.80');
    t.s.payments.record({ kind: 'receipt', contactId: usd, date: '2026-03-10', method: 'bank', currency: 'USD', amount: '1000.00', allocations: [{ invoiceId: inv.id, amount: '1000.00' }] });
    expect(t.bal('1102')).toBe(380000); expect(t.bal('1103')).toBe(0); expect(t.bal('4201')).toBe(-5000);   // realised gain 50.00
    expect(t.code(() => t.s.payments.record({ kind: 'receipt', contactId: usd, date: '2026-03-11', method: 'bank', amount: '1.00', allocations: [{ invoiceId: inv.id, amount: '1.00' }] }))).toBe('LEDGER_INVALID_INPUT'); // base-currency payment vs USD invoice

    t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales', contactId: usd, issueDate: '2026-04-01', currency: 'USD', lines: [{ description: 'خدمة', qty: '1', unitPrice: '100.00', vatPct: '0' }] }).id);
    expect(t.bal('1103')).toBe(38000);
    t.s.fx.setRate('USD', '2026-06-30', '3.90');
    const rv = t.s.fx.revalue('2026-06-30');
    expect(rv.adjustments).toEqual([{ accountId: t.acct('1103'), currency: 'USD', adjustmentMinor: 1000 }]);
    expect(t.bal('1103')).toBe(39000); expect(t.bal('4201')).toBe(-6000);
    expect(t.s.fx.revalue('2026-06-30').entryNo).toBeNull();              // idempotent
    t.s.fx.setRate('USD', '2026-07-31', '3.85');
    t.s.fx.revalue('2026-07-31');                                          // incremental: −0.05 × 100
    expect(t.bal('1103')).toBe(38500);
    expect(t.s.reports.trialBalance().balanced).toBe(true);
  });
});

describe('quotations, VAT, ageing, e-invoicing', () => {
  it('converts quotation → order → draft invoice', () => {
    buy('10', '50.00');
    const q = t.s.documents.create({ kind: 'sales_quotation', contactId: cust, date: '2026-02-01', lines: [{ itemId: item, qty: '2', discountPct: '10' }] });
    expect(q.totalMinor).toBe(20700);                       // 200 − 10 % = 180 + 15 % VAT
    expect(t.code(() => t.s.documents.convert(q.id, '2026-02-02'))).toBe('LEDGER_BAD_STATE');
    t.s.documents.setStatus(q.id, 'confirmed');
    const toOrder = t.s.documents.convert(q.id, '2026-02-02');
    expect(toOrder.toKind).toBe('sales_order');
    t.s.documents.setStatus(toOrder.toId, 'confirmed');
    const toInv = t.s.documents.convert(toOrder.toId, '2026-02-03');
    const inv = t.s.invoices.issue(toInv.toId);
    expect(inv.totalMinor).toBe(20700); expect(t.s.documents.get(q.id).status).toBe('converted');
  });

  it('produces a VAT return and an ageing report', () => {
    buy('10', '40.00', '2026-01-02');                       // input VAT 60.00
    const terms = t.s.contacts.create({ kind: 'customer', nameAr: 'آجل', paymentTermsDays: 10 }).id;
    const inv = sell('1', '2026-01-10', terms, '100.00');   // output VAT 15.00, due 2026-01-20
    expect(inv.dueDate).toBe('2026-01-20');
    const vat = t.s.reports.vatReturn({ from: '2026-01-01', to: '2026-03-31' });
    expect(vat.output).toEqual({ taxableMinor: 10000, vatMinor: 1500, documents: 1 });
    expect(vat.input.vatMinor).toBe(6000); expect(vat.netPayableMinor).toBe(-4500);
    const ag = t.s.reports.ageing({ kind: 'sales', asOf: '2026-03-01' });
    expect(ag.rows[0]!.d31_60).toBe(11500); expect(ag.totals.totalMinor).toBe(11500);
  });

  it('stamps ZATCA phase-1 QR codes on sales invoices when enabled', () => {
    buy('10', '50.00');
    t.s.settings.update({ einvoice_mode: 'zatca1', company_name: 'شركة', company_vat: '300000000000003' });
    const inv = sell('1');
    const b = Buffer.from(inv.qrBase64 as string, 'base64');
    expect(b[0]).toBe(1);
    expect(inv.qrBase64).not.toBeNull();
  });
});

describe('reports', () => {
  it('income statement, balance sheet, general ledger and cash flow reconcile', () => {
    const bill = buy('10', '50.00', '2026-01-10');
    t.s.payments.record({ kind: 'payment', contactId: supp, date: '2026-01-15', method: 'bank', amount: '575.00', allocations: [{ invoiceId: bill.id, amount: '575.00' }] });
    t.s.journal.postNow({ date: '2026-01-02', description: 'capital', lines: [{ accountId: t.acct('1102'), debitMinor: 1000000, creditMinor: 0 }, { accountId: t.acct('3101'), debitMinor: 0, creditMinor: 1000000 }] });
    const s4 = sell('4', '2026-02-10');                    // revenue 400, cogs 200
    t.s.payments.record({ kind: 'receipt', contactId: cust, date: '2026-02-12', method: 'cash', amount: '460.00', allocations: [{ invoiceId: s4.id, amount: '460.00' }] });
    t.s.journal.postNow({ date: '2026-02-15', description: 'rent', lines: [{ accountId: t.acct('5202'), debitMinor: 5000, creditMinor: 0 }, { accountId: t.acct('1101'), debitMinor: 0, creditMinor: 5000 }] });

    const is = t.s.reports.incomeStatement();
    expect(is.revenue.total).toBe(40000); expect(is.expenses.total).toBe(20000 + 5000); expect(is.netIncomeMinor).toBe(15000);
    const bs = t.s.reports.balanceSheet();
    expect(bs.balanced).toBe(true); expect(bs.currentEarningsMinor).toBe(15000);

    const gl = t.s.reports.generalLedger({ accountId: t.acct('1102'), from: '2026-01-10' });
    expect(gl.openingMinor).toBe(1000000); expect(gl.closingMinor).toBe(1000000 - 57500); expect(gl.lines.length).toBe(1);

    const cf = t.s.reports.cashFlow();
    expect(cf.reconciled).toBe(true);
    expect(cf.openingCashMinor).toBe(0);
    expect(cf.sections.find((x) => x.key === 'financing')!.totalMinor).toBe(1000000);
    expect(cf.sections.find((x) => x.key === 'operating')!.totalMinor).toBe(-57500 + 46000 - 5000);
    expect(cf.closingCashMinor).toBe(1000000 - 57500 + 46000 - 5000);

    t.s.reports.setBudget(1, t.acct('5202'), 2, '40.00');
    const bv = t.s.reports.budgetVariance({ fromMonth: 1, toMonth: 3 });
    expect(bv.rows[0]).toMatchObject({ budgetMinor: 4000, actualMinor: 5000, varianceMinor: 1000 });
    const dash = t.s.reports.dashboard();
    expect(dash.revenueMinor).toBe(40000);
  });
});
