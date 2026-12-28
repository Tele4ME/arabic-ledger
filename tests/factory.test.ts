import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { dispatch, buildRegistry } from '../src/main/ipc/registry';
import type { SessionUser } from '../src/shared/types';

let t: ReturnType<typeof setup>; let F: any; let wh: number;
let table: number, wood: number, screw: number, wc: number, bomId: number;
const stock = (sku: string, price = '0') => t.s.inventory.createItem({ sku, nameAr: sku, salePrice: price, vatPct: '0', isStock: true } as never).id;
const into = (id: number, qty: number, cost: number) => t.s.inventory.receive({ itemId: id, warehouseId: wh, qtyMilli: qty * 1000, valueMinor: Math.round(qty * cost * 100), date: '2026-01-02', kind: 'purchase' });
const mk = (qty = '10', costing: 'actual' | 'standard' = 'actual') => F.release(F.createOrder({ bomId, qty, costing, orderDate: '2026-03-01' }, 'p').id, 'p');
const sumLedger = () => t.db.prepare(`SELECT COALESCE(SUM(l.debit_minor),0) AS d, COALESCE(SUM(l.credit_minor),0) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted'`).get() as { d: number; c: number };

beforeEach(() => {
  t = setup();
  t.s.plugins.enable('factory', 'admin');
  F = t.s.plugins.service<any>('factory').factory.attach(t.s);
  wh = t.s.inventory.defaultWarehouseId();
  table = stock('TABLE', '120.00'); wood = stock('WOOD'); screw = stock('SCREW');
  into(wood, 200, 10); into(screw, 2000, 0.5);
  wc = F.saveWorkCenter({ code: 'ASM', nameAr: 'تجميع', labourRate: '20.00', overheadRate: '10.00' }).id;
  bomId = F.createBom({ code: 'B-TABLE', itemId: table, nameAr: 'طاولة', outputQty: '2', components: [{ itemId: wood, qty: '4', scrapPct: 10 }, { itemId: screw, qty: '20' }], operations: [{ name: 'تجميع', workCenterId: wc, hours: '3' }] }).id;
});

describe('BOM and cost roll-up', () => {
  it('rolls material (with scrap), labour and overhead into a unit cost and can store it as the standard cost', () => {
    const b = F.bom(bomId);
    expect(b.cost).toEqual({ materialMinor: 5400, labourMinor: 6000, overheadMinor: 3000, totalMinor: 14400, unitMinor: 7200 });
    expect(F.setStandardCostFromBom(bomId).standardCostMinor).toBe(7200);
    expect(t.s.inventory.getItem(table)).toBeTruthy();
  });
  it('a new BOM retires the previous one; retired BOMs cannot be ordered; self-components and duplicates are refused', () => {
    const b2 = F.createBom({ code: 'B-TABLE-2', itemId: table, nameAr: 'طاولة v2', components: [{ itemId: wood, qty: '1' }] }).id;
    expect(F.bom(bomId).is_active).toBe(0);
    expect(t.code(() => F.createOrder({ bomId, qty: '1' }, 'p'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => F.createOrder({ bomId: b2, qty: '1' }, 'p'))).toBe('NO_ERROR');
    expect(t.code(() => F.createBom({ code: 'X', itemId: table, nameAr: 'x', components: [{ itemId: table, qty: '1' }] }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => F.createBom({ code: 'Y', itemId: table, nameAr: 'x', components: [{ itemId: wood, qty: '1' }, { itemId: wood, qty: '2' }] }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => F.createBom({ code: 'B-TABLE', itemId: table, nameAr: 'x', components: [{ itemId: wood, qty: '1' }] }))).toBe('LEDGER_INVALID_INPUT');
  });
});

describe('production order — actual costing', () => {
  it('release snapshots the BOM; issue → labour → complete clears WIP and values finished goods at actual cost', () => {
    let o = mk();
    expect(o.components.map((c: any) => c.std_qty_milli)).toEqual([22000, 100000]);
    expect(o.operations[0].std_hours_milli).toBe(15000);
    expect([o.std_material_minor, o.std_labour_minor, o.std_overhead_minor]).toEqual([27000, 30000, 15000]);
    F.issueMaterials({ orderId: o.id, date: '2026-03-02' }, 'p');
    expect(t.bal('1107')).toBe(27000); expect(t.s.inventory.stockOf(wood).qtyMilli).toBe(178000);
    F.logLabour({ orderId: o.id, operationId: o.operations[0].id, hours: '15', date: '2026-03-03' }, 'p');
    expect(t.bal('1107')).toBe(72000); expect(t.bal('5212')).toBe(-30000); expect(t.bal('5213')).toBe(-15000);
    expect(F.wipReport().totalMinor).toBe(72000);
    o = F.complete({ orderId: o.id, producedQty: '10', date: '2026-03-05' }, 'p');
    expect(o.status).toBe('completed'); expect(o.fg_value_minor).toBe(72000); expect(o.variance_minor).toBe(0);
    expect(t.bal('1107')).toBe(0); expect(F.wipReport().orders).toEqual([]);
    expect(t.s.inventory.stockOf(table)).toEqual({ qtyMilli: 10000, valueMinor: 72000 });
    const s = sumLedger(); expect(s.d).toBe(s.c);
    expect(t.code(() => F.complete({ orderId: o.id, producedQty: '1' }, 'p'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.db.prepare(`UPDATE production_orders SET planned_qty_milli = 1 WHERE id = ?`).run(o.id))).toContain('LEDGER_POSTED_IMMUTABLE');
  });

  it('states are enforced: no issue before release or after completion; insufficient stock is refused whole', () => {
    const d = F.createOrder({ bomId, qty: '10' }, 'p');
    expect(t.code(() => F.issueMaterials({ orderId: d.id }, 'p'))).toBe('LEDGER_BAD_STATE');
    const o = F.release(d.id, 'p');
    expect(t.code(() => F.release(d.id, 'p'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => F.issueMaterials({ orderId: o.id, lines: [{ itemId: wood, qty: '150' }, { itemId: screw, qty: '5000' }] }, 'p'))).toBe('LEDGER_INSUFFICIENT_STOCK');
    expect(t.s.inventory.stockOf(wood).qtyMilli).toBe(200000);                 // nothing half-issued
    expect(t.code(() => F.issueMaterials({ orderId: o.id, lines: [{ itemId: table, qty: '1' }] }, 'p'))).toBe('LEDGER_INVALID_INPUT');
  });

  it('returns unused material at issue cost, and cancel rules protect WIP', () => {
    const o = mk();
    F.issueMaterials({ orderId: o.id, lines: [{ itemId: wood, qty: '22' }] }, 'p');
    F.returnMaterials({ orderId: o.id, itemId: wood, qty: '2' }, 'p');
    expect(t.bal('1107')).toBe(20000); expect(t.s.inventory.stockOf(wood).qtyMilli).toBe(180000);
    expect(t.code(() => F.returnMaterials({ orderId: o.id, itemId: wood, qty: '21' }, 'p'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => F.cancel({ orderId: o.id }, 'p'))).toBe('LEDGER_BAD_STATE');            // still holds 20 wood
    F.returnMaterials({ orderId: o.id, itemId: wood, qty: '20' }, 'p');
    expect(F.cancel({ orderId: o.id, reason: 'customer left' }, 'p').status).toBe('cancelled');
    expect(t.bal('1107')).toBe(0); expect(t.s.inventory.stockOf(wood)).toEqual({ qtyMilli: 200000, valueMinor: 200000 });
    const o2 = mk(); F.logLabour({ orderId: o2.id, workCenterId: wc, hours: '1' }, 'p');
    expect(t.code(() => F.cancel({ orderId: o2.id }, 'p'))).toBe('LEDGER_BAD_STATE');            // labour cannot be un-booked
    expect(F.cancel({ orderId: F.createOrder({ bomId, qty: '1' }, 'p').id }, 'p').status).toBe('cancelled');   // a draft is simply cancelled
  });

  it('backflush issues the standard material for the quantity produced; a partial run capitalises only what was used', () => {
    const o = mk();
    const r = F.complete({ orderId: o.id, producedQty: '5', backflush: true, date: '2026-03-05' }, 'p');
    expect(r.components.map((c: any) => c.issued_qty_milli)).toEqual([11000, 50000]);
    expect(r.fg_value_minor).toBe(13500);                                                       // 11 × 10.00 + 50 × 0.50
    expect(t.bal('1107')).toBe(0); expect(t.s.inventory.stockOf(table)).toEqual({ qtyMilli: 5000, valueMinor: 13500 });
  });
});

describe('standard costing and variances', () => {
  it('capitalises at standard, posts the difference to the variance account and explains it', () => {
    const o = mk('10', 'standard');
    F.issueMaterials({ orderId: o.id, lines: [{ itemId: wood, qty: '25' }, { itemId: screw, qty: '100' }] }, 'p');      // 3 wood over
    F.logLabour({ orderId: o.id, operationId: o.operations[0].id, hours: '16' }, 'p');                                   // 1 hour over
    const done = F.complete({ orderId: o.id, producedQty: '10' }, 'p');
    expect(done.fg_value_minor).toBe(72000); expect(done.variance_minor).toBe(6000);
    expect(t.bal('5214')).toBe(6000); expect(t.bal('1107')).toBe(0);
    expect(t.s.inventory.stockOf(table).valueMinor).toBe(72000);
    const v = done.variances;
    expect(v.materialUsageVarianceMinor).toBe(3000); expect(v.materialPriceVarianceMinor).toBe(0);
    expect(v.efficiencyVarianceMinor).toBe(3000); expect(v.labourRateVarianceMinor).toBe(0);
    expect(v.totalVarianceMinor).toBe(6000); expect(v.yieldBp).toBe(10000);
    expect(F.varianceReport('2000-01-01', '2999-12-31')).toEqual([expect.objectContaining({ item_name: 'TABLE', orders: 1, variance_minor: 6000 })]);
    const s = sumLedger(); expect(s.d).toBe(s.c);
  });
  it('a favourable variance credits the account; unplanned work goes to the rate/other variance', () => {
    const o = mk('10', 'standard');
    F.issueMaterials({ orderId: o.id, lines: [{ itemId: wood, qty: '20' }, { itemId: screw, qty: '100' }] }, 'p');
    F.logLabour({ orderId: o.id, operationId: o.operations[0].id, hours: '15' }, 'p');
    F.logLabour({ orderId: o.id, workCenterId: wc, hours: '1' }, 'p');                      // not a planned operation
    const done = F.complete({ orderId: o.id, producedQty: '10' }, 'p');
    expect(done.variance_minor).toBe(-2000 + 3000); expect(done.variances.labourRateVarianceMinor).toBe(3000);
    expect(t.bal('5214')).toBe(1000);
  });
});

describe('channels', () => {
  it('production staff run orders but only managers release them or change BOMs; the module must be on', async () => {
    const reg = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const u = (role: string): SessionUser => ({ id: 1, username: role, displayName: role, role, scope: { ...t.scope, companyName: 'c', branchName: 'b' } });
    const call = (role: string, ch: string, p: unknown = {}) => dispatch(reg, ch, p, u(role), { window: 'main', webContentsId: 1 });
    const mgr = await call('admin', 'factory:createOrder', { bomId, qty: '2' }); expect(mgr.ok).toBe(true);
    const oid = (mgr as any).data.id;
    expect((await call('production', 'factory:orders')).ok).toBe(true);
    expect((await call('production', 'factory:createOrder', { bomId, qty: '1' })).ok).toBe(true);
    expect((await call('production', 'factory:release', { orderId: oid })).ok).toBe(false);
    expect((await call('production', 'factory:createBom', {})).ok).toBe(false);
    expect((await call('admin', 'factory:release', { orderId: oid })).ok).toBe(true);
    expect((await call('production', 'factory:issue', { orderId: oid })).ok).toBe(true);
    expect((await call('production', 'factory:logLabour', { orderId: oid, hours: '-1' })).ok).toBe(false);   // schema
    expect((await call('cashier', 'factory:orders')).ok).toBe(false);
    expect((await call('accountant', 'factory:wip')).ok).toBe(true);
    t.s.plugins.disable('factory', 'admin');
    expect((await call('admin', 'factory:orders')).ok).toBe(false);
  });
});
