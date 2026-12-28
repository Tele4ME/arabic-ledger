import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { can } from '../src/main/services/auth.service';

let t: ReturnType<typeof setup>; let item: number, supp: number;
const D = '2026-02-12';
beforeEach(() => {
  t = setup();
  supp = t.s.contacts.create({ kind: 'supplier', nameAr: 'مورد' }).id;
  item = t.s.inventory.createItem({ sku: 'A1', nameAr: 'صنف', salePrice: '100.00', barcode: '6290001' } as never).id;
  t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'purchase', contactId: supp, issueDate: '2026-02-01', lines: [{ itemId: item, qty: '50', unitPrice: '40.00' }] }).id);
});
const sell = (qty = '1', pay = '200.00', method: 'cash' | 'card' = 'cash', discountPct?: string, override = false) =>
  t.s.store.checkout({ date: D, lines: [{ itemId: item, qty, discountPct }], payments: [{ method, amount: pay }] }, 'amy', { canOverrideDiscount: override });

describe('shifts and drawer reconciliation', () => {
  it('expected cash = float + cash sales − cash refunds; card sales do not count; one open shift per terminal', () => {
    const sh = t.s.store.openShift({ float: '500.00' }, 'amy');
    expect(t.code(() => t.s.store.openShift({ float: '1.00' }))).toBe('LEDGER_BAD_STATE');
    sell('1', '200.00');                               // 115.00 cash (change 85 is not income)
    sell('2', '230.00', 'card');                       // 230.00 card
    const cur = t.s.store.currentShift()!;
    expect(cur.summary.salesByMethod).toEqual({ cash: 11500, card: 23000, bank: 0 });
    expect(cur.summary.expectedCashMinor).toBe(50000 + 11500);
    expect(cur.summary.salesCount).toBe(2);
    const c = t.s.store.closeShift({ counted: '610.00', date: D }, 'amy');
    expect(c.varianceMinor).toBe(-500);                // 5.00 short
    expect(t.bal('5211')).toBe(500); expect(t.bal('1101')).toBe(11500 - 500);
    expect(t.s.store.shift(sh.id).status).toBe('closed');
    expect(t.s.store.currentShift()).toBeNull();
    expect(t.code(() => t.s.store.closeShift({ shiftId: sh.id, counted: '1', date: D }))).toBe('LEDGER_BAD_STATE');
  });
  it('overage is booked the other way and an exact count posts nothing', () => {
    t.s.store.openShift({ float: '100.00' }); sell('1', '115.00');
    const c = t.s.store.closeShift({ counted: '216.00', date: D });
    expect(c.varianceMinor).toBe(100); expect(t.bal('5211')).toBe(-100);
    t.s.store.openShift({ float: '0' });
    expect(t.s.store.closeShift({ counted: '0', date: D }).entryId).toBeNull();
  });
  it('selling can be made to require an open shift', () => {
    t.s.settings.set('store_require_shift', '1');
    expect(t.code(() => sell())).toBe('LEDGER_BAD_STATE');
    t.s.store.openShift({ float: '0' }); expect(sell().invoice.id).toBeTruthy();
  });
  it('Z-report html shows the figures', () => {
    const sh = t.s.store.openShift({ float: '100.00' }); sell();
    const r = t.s.store.shiftReportHtml(sh.id, 'en');
    expect(r.html).toContain('215.00'); expect(r.fileName).toBe(`shift-${sh.id}.pdf`);
  });
});

describe('discount limit', () => {
  it('a cashier is held to the limit; an override role is not', () => {
    expect(t.code(() => sell('1', '200.00', 'cash', '15'))).toBe('LEDGER_FORBIDDEN');
    expect(sell('1', '200.00', 'cash', '10').invoice.subtotalMinor).toBe(9000);
    expect(sell('1', '200.00', 'cash', '15', true).invoice.subtotalMinor).toBe(8500);
    t.s.settings.set('pos_max_discount_pct', '20');
    expect(sell('1', '200.00', 'cash', '15').invoice.subtotalMinor).toBe(8500);
    expect(t.code(() => sell('1', '200.00', 'cash', '101', true))).toBe('LEDGER_INVALID_INPUT');
  });
  it('roles: cashier has no return/discount permission, manager has', () => {
    expect(can('cashier', 'pos.write')).toBe(true);
    expect(can('cashier', 'pos.return')).toBe(false); expect(can('cashier', 'pos.discount')).toBe(false);
    expect(can('branch_manager', 'pos.return')).toBe(true); expect(can('branch_manager', 'pos.discount')).toBe(true);
  });
});

describe('hold and resume', () => {
  it('holds a cart, lists it, resumes it exactly once', () => {
    const h = t.s.store.hold({ label: 'table 3', lines: [{ itemId: item, qty: '2' }] }, 'amy');
    expect(t.s.store.listHeld().map((x) => x.label)).toEqual(['table 3']);
    expect(t.s.store.resume(h.id).lines).toEqual([{ itemId: item, qty: '2' }]);
    expect(t.s.store.listHeld()).toEqual([]);
    expect(t.code(() => t.s.store.resume(h.id))).toBe('LEDGER_NOT_FOUND');
    const h2 = t.s.store.hold({ lines: [{ itemId: item, qty: '1' }] }); t.s.store.discardHold(h2.id); expect(t.s.store.listHeld()).toEqual([]);
    expect(t.code(() => t.s.store.hold({ lines: [] }))).toBe('LEDGER_INVALID_INPUT');
  });
  it('holding does not touch stock or the ledger', () => {
    const before = t.s.inventory.stockOf(item).qtyMilli; t.s.store.hold({ lines: [{ itemId: item, qty: '5' }] });
    expect(t.s.inventory.stockOf(item).qtyMilli).toBe(before); expect(t.bal('1101')).toBe(0);
  });
});

describe('returns', () => {
  it('partial return: restocks at original cost, reverses revenue/VAT, refunds cash, enforces the sold quantity', () => {
    t.s.store.openShift({ float: '0' });
    const s = sell('3', '400.00');                                  // 3 × 100 + 15 % VAT = 345.00
    const stock = t.s.inventory.stockOf(item).qtyMilli;
    const r = t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '1' }], method: 'cash', date: D, reason: 'defective' }, 'mgr');
    expect(r.refundMinor).toBe(11500);
    expect(t.s.inventory.stockOf(item).qtyMilli).toBe(stock + 1000);
    expect(t.bal('4101')).toBe(-20000); expect(t.bal('2102')).toBe(-3000);
    expect(t.bal('1101')).toBe(34500 - 11500);
    expect(t.bal('1103')).toBe(0);                                  // nothing left owing either way
    expect(t.s.contacts.balance(s.invoice.contactId).receivableMinor).toBe(0);
    const look = t.s.store.lookupSale(s.invoice.number);
    expect(look.lines[0]!.returnableMilli).toBe(2000);
    expect(t.code(() => t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '2.5' }], method: 'cash', date: D }))).toBe('LEDGER_INVALID_INPUT');
    t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '2' }], method: 'cash', date: D });
    expect(t.code(() => t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '0.001' }], method: 'cash', date: D }))).toBe('LEDGER_INVALID_INPUT');
    const sm = t.s.store.currentShift()!.summary;
    expect(sm.refundsByMethod.cash).toBe(34500); expect(sm.returnsCount).toBe(2); expect(sm.expectedCashMinor).toBe(0);
    expect(t.bal('4101')).toBe(0);
  });
  it('a discounted sale is refunded at the price actually paid; card refunds leave the drawer alone', () => {
    t.s.store.openShift({ float: '100.00' });
    const s = sell('1', '115.00', 'card', '10');                    // 90 + 13.50 VAT
    const r = t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '1' }], method: 'card', date: D });
    expect(r.refundMinor).toBe(10350);
    expect(t.s.store.currentShift()!.summary.expectedCashMinor).toBe(10000);
  });
  it('refuses returns of non-sales and unknown receipts; statement shows the refund', () => {
    expect(t.code(() => t.s.store.lookupSale('NOPE'))).toBe('LEDGER_NOT_FOUND');
    const s = sell('1', '200.00');
    t.s.store.returnSale({ invoiceId: s.invoice.id, lines: [{ itemId: item, qty: '1' }], method: 'cash', date: D });
    const st = t.s.contacts.statement(s.invoice.contactId, 'receivable');
    expect(st.lines.map((l) => l.type)).toContain('refund'); expect(st.closingMinor).toBe(0);
  });
});

describe('barcode', () => {
  it('finds the item by barcode', () => { expect(t.s.hardware.byBarcode('6290001')).toBeTruthy(); });
});
