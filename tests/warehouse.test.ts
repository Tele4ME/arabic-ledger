import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';

let t: ReturnType<typeof setup>; let cust: number, supp: number, wh1: number, wh2: number;
const W = () => t.s.warehouse;
const code = (k: string) => t.s.settings.get(k)!;
const item = (sku: string, price = '100.00') => t.s.inventory.createItem({ sku, nameAr: sku, salePrice: price, vatPct: '0' } as never).id;
const buy = (itemId: number, qty: string, cost: string, date: string, lot?: object, wh = wh1) => t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'purchase', contactId: supp, issueDate: date, lines: [{ itemId, qty, unitPrice: cost, warehouseId: wh, lot } as never] }).id);
const sell = (itemId: number, qty: string, date: string, lot?: object, wh = wh1) => t.s.invoices.issue(t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: date, lines: [{ itemId, qty, unitPrice: '100.00', warehouseId: wh, lot } as never] }).id);
beforeEach(() => {
  t = setup();
  cust = t.s.contacts.create({ kind: 'customer', nameAr: 'ع' }).id; supp = t.s.contacts.create({ kind: 'supplier', nameAr: 'م' }).id;
  wh1 = t.s.inventory.defaultWarehouseId(); wh2 = t.s.inventory.createWarehouse({ code: 'W2', nameAr: 'فرع' }).id;
});

describe('FIFO costing', () => {
  it('values issues from the oldest layers and keeps the remaining value consistent', () => {
    const i = item('F1'); W().configureItem(i, { tracking: 'none', costMethod: 'fifo' });
    buy(i, '10', '5.00', '2026-02-01'); buy(i, '10', '8.00', '2026-02-02');
    sell(i, '12', '2026-02-05');
    expect(t.bal(code('acc_cogs'))).toBe(6600);                       // 10×5 + 2×8
    expect(t.s.inventory.stockOf(i)).toEqual({ qtyMilli: 8000, valueMinor: 6400 });
    expect(t.bal(code('acc_inventory'))).toBe(6400);
  });
  it('enabling tracking on an item with stock creates an opening layer and keeps it sellable', () => {
    const i = item('F2'); buy(i, '4', '10.00', '2026-02-01');
    W().configureItem(i, { tracking: 'batch' });
    expect(W().batches(i)).toEqual([{ batchNo: 'OPENING', expiry: null, qtyMilli: 4000, valueMinor: 4000 }]);
    sell(i, '4', '2026-02-02'); expect(t.s.inventory.stockOf(i).qtyMilli).toBe(0);
  });
});

describe('batch and expiry', () => {
  let i: number;
  beforeEach(() => { i = item('B1'); W().configureItem(i, { tracking: 'batch', trackExpiry: true }); });
  it('a purchase needs an expiry date; FEFO picks the earliest expiry first; an explicit batch can be chosen', () => {
    expect(t.code(() => buy(i, '5', '10.00', '2026-02-01', { batchNo: 'X' }))).toBe('LEDGER_INVALID_INPUT');
    buy(i, '5', '10.00', '2026-02-01', { batchNo: 'LATE', expiry: '2026-12-31' }); buy(i, '5', '10.00', '2026-02-02', { batchNo: 'SOON', expiry: '2026-06-30' });
    sell(i, '3', '2026-03-01');
    expect(W().batches(i).find((b) => b.batchNo === 'SOON')!.qtyMilli).toBe(2000);
    sell(i, '2', '2026-03-02', { batchNo: 'LATE' });
    expect(W().batches(i).find((b) => b.batchNo === 'LATE')!.qtyMilli).toBe(3000);
    expect(t.code(() => buy(i, '1', '1.00', '2026-02-03', { batchNo: 'SOON', expiry: '2026-07-01' }))).toBe('LEDGER_INVALID_INPUT');   // same batch, other expiry
  });
  it('expired stock is not sold, can be written off by a stocktake, and shows in the expiry report', () => {
    buy(i, '5', '10.00', '2026-02-01', { batchNo: 'OLD', expiry: '2026-03-31' });
    expect(t.code(() => sell(i, '1', '2026-04-05'))).toBe('LEDGER_INSUFFICIENT_STOCK');
    expect(t.code(() => sell(i, '1', '2026-04-05', { batchNo: 'OLD' }))).toBe('LEDGER_INVALID_INPUT');
    expect(W().layers({ asOf: '2026-04-05', withinDays: 30 }).map((l) => [l.batchNo, l.expired])).toEqual([['OLD', true]]);
    t.s.inventory.adjust({ itemId: i, warehouseId: wh1, countedQty: '0', date: '2026-04-05', reason: 'expired' });
    expect(t.s.inventory.stockOf(i).qtyMilli).toBe(0); expect(t.bal(code('acc_inventory_adjust'))).toBe(5000);
  });
  it('voiding a sale puts the stock back into the same batch; voiding a purchase removes its layers', () => {
    const p = buy(i, '5', '10.00', '2026-02-01', { batchNo: 'B', expiry: '2026-12-31' });
    const s = sell(i, '2', '2026-02-05'); t.s.invoices.void(s.id, '2026-02-06');
    expect(W().batches(i)).toEqual([{ batchNo: 'B', expiry: '2026-12-31', qtyMilli: 5000, valueMinor: 5000 }]);
    t.s.invoices.void(p.id, '2026-02-07'); expect(W().batches(i)).toEqual([]);
  });
});

describe('serial numbers', () => {
  it('receives exactly one serial per unit, refuses duplicates in stock, sells chosen serials and restores them on void', () => {
    const i = item('S1', '500.00'); W().configureItem(i, { tracking: 'serial' });
    expect(t.code(() => buy(i, '2', '300.00', '2026-02-01', { serialNos: ['A1'] }))).toBe('LEDGER_INVALID_INPUT');
    buy(i, '3', '300.00', '2026-02-01', { serialNos: ['A1', 'A2', 'A3'] });
    expect(t.code(() => buy(i, '1', '300.00', '2026-02-02', { serialNos: ['A2'] }))).toBe('LEDGER_INVALID_INPUT');
    const s = sell(i, '1', '2026-02-03', { serialNos: ['A2'] });
    expect(W().layers({ itemId: i }).map((l) => l.serialNo).sort()).toEqual(['A1', 'A3']);
    expect(t.code(() => sell(i, '1', '2026-02-04', { serialNos: ['A2'] }))).toBe('LEDGER_INVALID_INPUT');
    t.s.invoices.void(s.id, '2026-02-05');
    expect(W().layers({ itemId: i }).map((l) => l.serialNo).sort()).toEqual(['A1', 'A2', 'A3']);
    expect(t.code(() => sell(i, '1.5', '2026-02-06'))).toBe('LEDGER_INVALID_INPUT');
  });
});

describe('bins', () => {
  it('receives into a bin, puts away, and issues unassigned stock before bins', () => {
    const i = item('N1'); const a = W().createBin({ warehouseId: wh1, code: 'A-01' }); const b = W().createBin({ warehouseId: wh1, code: 'A-02' }); const other = W().createBin({ warehouseId: wh2, code: 'X-1' });
    expect(t.code(() => W().createBin({ warehouseId: wh1, code: 'A-01' }))).toBe('LEDGER_INVALID_INPUT');
    buy(i, '6', '1.00', '2026-02-01', { binId: a }); buy(i, '4', '1.00', '2026-02-02');           // 4 unassigned
    expect(t.code(() => buy(i, '1', '1.00', '2026-02-03', { binId: other }))).toBe('LEDGER_INVALID_INPUT');
    W().putaway({ itemId: i, warehouseId: wh1, fromBinId: a, toBinId: b, qty: '2' });
    W().putaway({ itemId: i, warehouseId: wh1, toBinId: b, qty: '1' });
    expect(t.code(() => W().putaway({ itemId: i, warehouseId: wh1, toBinId: b, qty: '4' }))).toBe('LEDGER_INSUFFICIENT_STOCK');   // only 3 unassigned left
    expect(W().binContents(a)[0]!.qtyMilli).toBe(4000); expect(W().binContents(b)[0]!.qtyMilli).toBe(3000);
    sell(i, '3', '2026-02-10');                                                                  // 3 unassigned go first
    expect(W().binContents(a)[0]!.qtyMilli).toBe(4000);
    sell(i, '2', '2026-02-11', { binId: a } as never);
    expect(W().binContents(a)[0]!.qtyMilli).toBe(2000);
    expect(t.s.inventory.levelOf(i, wh1)).toBe(5000);
  });
});

describe('goods receipt and delivery note', () => {
  it('GRN receives stock and accrues; the invoice clears the accrual, books the price difference and cannot bill more than received', () => {
    const i = item('G1');
    const g = W().createGrn({ contactId: supp, warehouseId: wh1, date: '2026-02-01', lines: [{ itemId: i, qty: '10', unitCost: '5.00' }] });
    W().postGrn(g.id);
    expect(t.s.inventory.stockOf(i)).toEqual({ qtyMilli: 10000, valueMinor: 5000 }); expect(t.bal(code('acc_grni'))).toBe(-5000);
    expect(t.code(() => W().postGrn(g.id))).toBe('LEDGER_BAD_STATE');
    const draft = W().grnToInvoice(g.id, '2026-02-10');
    t.s.invoices.updateDraft(draft.id, { kind: 'purchase', contactId: supp, issueDate: '2026-02-10', sourceGrnId: g.id, lines: [{ itemId: i, qty: '10', unitPrice: '5.50', warehouseId: wh1 }] } as never);
    t.s.invoices.issue(draft.id);
    expect(t.s.inventory.stockOf(i).qtyMilli).toBe(10000);                    // not received twice
    expect(t.bal(code('acc_grni'))).toBe(0); expect(t.bal(code('acc_inventory'))).toBe(5000); expect(t.bal(code('acc_inventory_adjust'))).toBe(500);
    expect(t.code(() => W().grnToInvoice(g.id, '2026-02-11'))).toBe('LEDGER_BAD_STATE');            // all invoiced
    t.s.invoices.void(draft.id, '2026-02-12');
    expect(W().getGrn(g.id).lines[0]!.invoicedQtyMilli).toBe(0); expect(W().grnToInvoice(g.id, '2026-02-13').id).toBeTruthy();
  });
  it('delivery note issues stock and books cost of sales; the invoice books revenue only', () => {
    const i = item('D1'); buy(i, '10', '4.00', '2026-02-01');
    const d = W().createDn({ contactId: cust, warehouseId: wh1, date: '2026-02-05', lines: [{ itemId: i, qty: '3', unitPrice: '10.00' }] });
    W().postDn(d.id);
    expect(t.s.inventory.stockOf(i).qtyMilli).toBe(7000); expect(t.bal(code('acc_cogs'))).toBe(1200); expect(t.bal(code('acc_ar'))).toBe(0);
    const inv = W().dnToInvoice(d.id, '2026-02-06'); const done = t.s.invoices.issue(inv.id);
    expect(t.s.inventory.stockOf(i).qtyMilli).toBe(7000); expect(t.bal(code('acc_cogs'))).toBe(1200); expect(t.bal(code('acc_ar'))).toBe(done.totalMinor);
    expect(t.code(() => W().dnToInvoice(d.id, '2026-02-07'))).toBe('LEDGER_BAD_STATE');
    const over = t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-02-08', sourceDnId: d.id, lines: [{ itemId: i, qty: '1', unitPrice: '10.00' }] } as never);
    expect(t.code(() => t.s.invoices.issue(over.id))).toBe('LEDGER_INVALID_INPUT');
  });
});

describe('stocktake sheets', () => {
  it('snapshot, count, post: variance is applied to what is on hand now', () => {
    const a = item('C1'), b = item('C2'); buy(a, '10', '2.00', '2026-02-01'); buy(b, '5', '3.00', '2026-02-01');
    const st = W().startStocktake({ warehouseId: wh1, date: '2026-03-01' });
    expect(st.lines.map((l) => l.systemQtyMilli)).toEqual([10000, 5000]);
    sell(a, '2', '2026-03-01');                                            // sold while counting
    W().setCount(st.id, a, '7'); W().setCount(st.id, b, '5');              // counted 7 of the 10 on the sheet: 3 missing
    const r = W().postStocktake(st.id);
    expect(t.s.inventory.levelOf(a, wh1)).toBe(5000);                      // 8 on hand − 3 = 5
    expect(r.adjustments).toHaveLength(1); expect(r.netValueMinor).toBe(-600);
    expect(t.code(() => W().postStocktake(st.id))).toBe('LEDGER_BAD_STATE');
    expect(W().stocktakeSheetHtml(st.id, 'en', true).html).not.toContain('System qty');
    expect(t.code(() => W().startStocktake({ warehouseId: wh2, date: '2026-03-01' }))).toBe('LEDGER_INVALID_INPUT');   // nothing to count there
  });
});

describe('in-transit transfers', () => {
  it('stock leaves the source at dispatch, the books do not change, batches arrive intact, a shortage is written off', () => {
    const i = item('T1'); W().configureItem(i, { tracking: 'batch', trackExpiry: true });
    buy(i, '10', '5.00', '2026-02-01', { batchNo: 'B', expiry: '2026-12-31' });
    const inv = t.bal(code('acc_inventory'));
    const tr = W().dispatch({ fromWarehouseId: wh1, toWarehouseId: wh2, date: '2026-02-05', lines: [{ itemId: i, qty: '6' }] });
    expect(t.s.inventory.levelOf(i, wh1)).toBe(4000); expect(t.s.inventory.levelOf(i, wh2)).toBe(0); expect(t.bal(code('acc_inventory'))).toBe(inv);
    expect(W().listTransfers('in_transit')).toHaveLength(1);
    expect(t.code(() => sell(i, '5', '2026-02-06'))).toBe('LEDGER_INSUFFICIENT_STOCK');               // only 4 left at source
    expect(t.code(() => W().receiveTransfer(tr.id, '2026-02-07', [{ itemId: i, qty: '7' }]))).toBe('LEDGER_INVALID_INPUT');
    const r = W().receiveTransfer(tr.id, '2026-02-07', [{ itemId: i, qty: '5' }]);
    expect(r.lossMinor).toBe(500); expect(t.bal(code('acc_inventory'))).toBe(inv - 500); expect(t.bal(code('acc_inventory_adjust'))).toBe(500);
    expect(t.s.inventory.levelOf(i, wh2)).toBe(5000); expect(W().batches(i, wh2)).toEqual([{ batchNo: 'B', expiry: '2026-12-31', qtyMilli: 5000, valueMinor: 2500 }]);
    sell(i, '5', '2026-02-08', undefined, wh2);
    expect(t.code(() => W().receiveTransfer(tr.id, '2026-02-09'))).toBe('LEDGER_BAD_STATE');
  });
  it('the plain warehouse transfer moves the batches too', () => {
    const i = item('T2'); W().configureItem(i, { tracking: 'batch' }); buy(i, '4', '2.00', '2026-02-01', { batchNo: 'Q' });
    t.s.inventory.transfer({ itemId: i, fromWarehouseId: wh1, toWarehouseId: wh2, qty: '3', date: '2026-02-02' });
    expect(W().batches(i, wh2)[0]!.qtyMilli).toBe(3000); expect(W().batches(i, wh1)[0]!.qtyMilli).toBe(1000);
  });
});
