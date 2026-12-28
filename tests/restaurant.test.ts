import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { dispatch, buildRegistry } from '../src/main/ipc/registry';
import type { SessionUser } from '../src/shared/types';

let t: ReturnType<typeof setup>; let R: any; let wh: number;
let burger: number, cola: number, beef: number, bun: number, cheese: number, tableId: number;
const item = (sku: string, price: string, stock = false) => t.s.inventory.createItem({ sku, nameAr: sku, salePrice: price, vatPct: '15', isStock: stock } as never).id;
const stockIn = (id: number, qty: string, cost: string) => t.s.inventory.receive({ itemId: id, warehouseId: wh, qtyMilli: Math.round(Number(qty) * 1000), valueMinor: Math.round(Number(qty) * Number(cost) * 100), date: '2026-01-02', kind: 'purchase' });
const cat = () => (t.db.prepare(`SELECT id FROM menu_categories WHERE code = 'FOOD'`).get() as { id: number }).id;
const day = () => new Date().toISOString().slice(0, 10);

beforeEach(() => {
  t = setup();
  const y = new Date().getFullYear();
  if (y !== 2026) t.db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date) VALUES (?,?,?)`).run(String(y), `${y}-01-01`, `${y}-12-31`);
  t.s.plugins.enable('restaurant', 'admin');
  R = t.s.plugins.service<any>('restaurant').rest.attach(t.s);
  wh = t.s.inventory.defaultWarehouseId();
  burger = item('BURGER', '20.00'); cola = item('COLA', '5.00', true);
  beef = item('BEEF', '0.00', true); bun = item('BUN', '0.00', true); cheese = item('CHEESE', '0.00', true);
  stockIn(cola, '100', '2.00'); stockIn(beef, '10', '40.00'); stockIn(bun, '50', '1.00'); stockIn(cheese, '5', '10.00');
  const sec = R.createSection({ code: 'MAIN', nameAr: 'الصالة' });
  tableId = R.createTable({ sectionId: sec.id, number: '1' }).id;
  R.setMenuItem({ itemId: burger, isMenuItem: true, categoryId: cat() });
  R.setMenuItem({ itemId: cola, isMenuItem: true, categoryId: cat() });
  R.setRecipe({ itemId: burger, lines: [{ ingredientItemId: beef, qty: '0.15' }, { ingredientItemId: bun, qty: '1' }] });
});

describe('checks and totals', () => {
  it('prices a check with a line option, per-line rounding, VAT and service charge', () => {
    R.createModifier({ itemId: burger, nameAr: 'جبنة', price: '2.00', ingredientItemId: cheese, ingredientQty: '0.05' });
    const mod = R.menu().items.find((i: any) => i.id === burger).modifiers[0].id;
    let c = R.openCheck({ tableId, covers: 2 }, 'w1');
    R.setServiceCharge({ checkId: c.id, pct: 10 }, 'w1');
    c = R.addLine({ checkId: c.id, itemId: burger, qty: 2, modifierIds: [mod] });
    expect(c.gross_minor).toBe(4400);                              // 2 × (20 + 2)
    expect(c.service_charge_minor).toBe(440);
    expect(c.vat_minor).toBe(726);                                 // 15 % on 4400 + 15 % of the service charge
    expect(c.total_minor).toBe(4400 + 440 + 726);
    expect(t.code(() => R.openCheck({ tableId }, 'w2'))).toBe('LEDGER_BAD_STATE');   // one open check per table
    expect(t.code(() => R.addLine({ checkId: c.id, itemId: beef }))).toBe('LEDGER_INVALID_INPUT');   // not a menu item
  });

  it('discount limit, comps and staff meals need a manager; line void after send needs a manager', () => {
    let c = R.openCheck({ tableId }, 'w1');
    c = R.addLine({ checkId: c.id, itemId: burger });
    expect(t.code(() => R.discount({ checkId: c.id, pct: 20, reason: 'x' }, 'w1', 'waiter'))).toBe('LEDGER_FORBIDDEN');
    expect(t.code(() => R.discount({ checkId: c.id, pct: 5, reason: 'x' }, 'w1', 'waiter'))).toBe('NO_ERROR');
    expect(t.code(() => R.discount({ checkId: c.id, pct: 100, kind: 'comp', reason: 'x' }, 'w1', 'waiter'))).toBe('LEDGER_FORBIDDEN');
    c = R.discount({ checkId: c.id, pct: 100, kind: 'comp', reason: 'VIP' }, 'mgr', 'restaurant_manager');
    expect(c.comp_minor).toBe(2000); expect(c.total_minor).toBe(0); expect(c.discount_approved_by).toBe('mgr');
    R.send(c.id, 'w1');
    const lineId = R.check(c.id).lines[0].id;
    expect(t.code(() => R.voidLine({ lineId, reason: 'r' }, 'w1', 'waiter'))).toBe('LEDGER_FORBIDDEN');
  });

  it('a line removed before sending leaves no trace in stock; wasted after sending is booked as waste at the Z-report', () => {
    R.openShift({ float: '100' }, 'cash1');
    let c = R.openCheck({ tableId }, 'cash1');
    c = R.addLine({ checkId: c.id, itemId: burger });
    R.voidLine({ lineId: c.lines[0].id }, 'cash1', 'waiter');
    c = R.addLine({ checkId: c.id, itemId: burger });
    R.send(c.id, 'cash1');
    R.voidLine({ lineId: R.check(c.id).lines[1].id, reason: 'dropped', waste: true }, 'mgr', 'restaurant_manager');
    R.voidCheck({ checkId: c.id, reason: 'left' }, 'mgr');
    const z = R.closeShift({ countedCash: '100' }, 'cash1').z;
    expect(z.wasteMinor).toBe(600 + 100);                          // 0.15 kg beef @40 + 1 bun @1
    expect(z.cogsMinor).toBe(0);
    expect(t.bal('5215')).toBe(700);
  });
});

describe('payments, Z-report and ledger', () => {
  it('pays in two methods with a tip, closes the check, and the Z-report books everything in balance', () => {
    R.openShift({ float: '100' }, 'cash1');
    let c = R.openCheck({ tableId, covers: 2 }, 'cash1');
    c = R.addLine({ checkId: c.id, itemId: burger, qty: 2 });
    c = R.addLine({ checkId: c.id, itemId: cola, qty: 2 });
    R.setServiceCharge({ checkId: c.id, pct: 10 }, 'cash1');
    c = R.check(c.id);
    expect(c.gross_minor).toBe(5000); expect(c.total_minor).toBe(5000 + 500 + 825);
    expect(t.code(() => R.closeCheck(c.id, 'cash1'))).toBe('LEDGER_BAD_STATE');   // not paid
    expect(t.code(() => R.pay({ checkId: c.id, method: 'cash', amount: '999' }, 'cash1'))).toBe('LEDGER_INVALID_INPUT');
    const p1 = R.pay({ checkId: c.id, method: 'cash', amount: '30.00', tendered: '50.00' }, 'cash1');
    expect(p1.changeMinor).toBe(2000); expect(p1.closed).toBe(false);
    const p2 = R.pay({ checkId: c.id, method: 'card', tip: '4.00' }, 'cash1');
    expect(p2.closed).toBe(true); expect(p2.check.status).toBe('closed'); expect(p2.check.bill_no).toMatch(/^RB-/); expect(p2.check.tip_minor).toBe(400);
    expect(t.code(() => R.openCheck({ tableId }, 'cash1'))).toBe('NO_ERROR');        // table is free again
    const r = R.closeShift({ countedCash: '129.00', allowOpenChecks: true }, 'cash1');
    expect(r.zNo).toBe('Z-000001');
    expect(r.z.netSalesMinor).toBe(5000); expect(r.z.tipsMinor).toBe(400);
    expect(r.z.expectedCashMinor).toBe(10000 + 3000); expect(r.z.overShortMinor).toBe(-100);
    expect(t.bal('4111')).toBe(-5000);                              // revenue (all lines use the FOOD category account)
    expect(t.bal('1108')).toBe(5000 + 500 + 825 - 3000 + 400);      // card clearing: card part + tip
    expect(t.bal('5216')).toBe(100);                                // short
    // cola 2 × 1:1 and burger 2 × recipe: beef 0.3×40=1200, bun 2×1=200, cola 2×2=400
    expect(r.z.cogsMinor).toBe(1800);
    expect(t.bal('5101')).toBe(1800);
    const trial = t.db.prepare(`SELECT COALESCE(SUM(l.debit_minor),0) AS d, COALESCE(SUM(l.credit_minor),0) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted'`).get() as { d: number; c: number };
    expect(trial.d).toBe(trial.c);
    expect(t.code(() => R.closeShift({ countedCash: '1' }, 'cash1'))).toBe('LEDGER_BAD_STATE');   // no open shift any more
    expect(R.zReportHtml(r.shiftId)).toContain('Z-000001');
  });

  it('numbers Z-reports without gaps and refuses a second open shift', () => {
    R.openShift({}, 'a'); expect(t.code(() => R.openShift({}, 'a'))).toBe('LEDGER_BAD_STATE');
    expect(R.closeShift({ countedCash: '0' }, 'a').zNo).toBe('Z-000001');
    R.openShift({}, 'b'); expect(R.closeShift({ countedCash: '0' }, 'b').zNo).toBe('Z-000002');
  });

  it('cannot close a shift with open checks unless carried over, nor with a partial payment pending', () => {
    R.openShift({}, 'a');
    let c = R.openCheck({ tableId }, 'a'); c = R.addLine({ checkId: c.id, itemId: cola });
    expect(t.code(() => R.closeShift({ countedCash: '0' }, 'a'))).toBe('LEDGER_BAD_STATE');
    R.pay({ checkId: c.id, method: 'cash', amount: '1.00' }, 'a');
    expect(t.code(() => R.closeShift({ countedCash: '1', allowOpenChecks: true }, 'a'))).toBe('LEDGER_BAD_STATE');
  });

  it('gift cards: sold into the liability account, redeemed against a check, restored when the check is voided before Z', () => {
    R.openShift({}, 'a');
    const g = R.sellPrepaid({ kind: 'gift_card', amount: '50.00', method: 'cash', code: 'GC1' }, 'a');
    expect(g.balance_minor).toBe(5000); expect(t.bal('2106')).toBe(-5000);
    let c = R.openCheck({ tableId }, 'a'); c = R.addLine({ checkId: c.id, itemId: cola });
    expect(t.code(() => R.pay({ checkId: c.id, method: 'prepaid', prepaidCode: 'NOPE' }, 'a'))).toBe('LEDGER_INVALID_INPUT');
    const r = R.pay({ checkId: c.id, method: 'prepaid', prepaidCode: 'GC1' }, 'a');
    expect(r.closed).toBe(true); expect(R.prepaid('GC1').balance_minor).toBe(5000 - 575);
    R.voidCheck({ checkId: c.id, reason: 'mistake' }, 'mgr');
    expect(R.prepaid('GC1').balance_minor).toBe(5000);
    R.closeShift({ countedCash: '50.00' }, 'a');                    // the 50.00 sold for cash is in the drawer
    expect(t.bal('4111')).toBe(0);
  });

  it('a closed check in a Z-report cannot be voided or changed', () => {
    R.openShift({}, 'a');
    let c = R.openCheck({ tableId }, 'a'); c = R.addLine({ checkId: c.id, itemId: cola });
    R.pay({ checkId: c.id, method: 'cash' }, 'a'); R.closeShift({ countedCash: '5.75' }, 'a');
    expect(t.code(() => R.voidCheck({ checkId: c.id, reason: 'x' }, 'mgr'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.db.prepare(`UPDATE rest_checks SET total_minor = 1 WHERE id = ?`).run(c.id))).toContain('LEDGER_POSTED_IMMUTABLE');
  });

  it('selling without stock never blocks the till but is reported as a shortfall', () => {
    t.db.prepare('UPDATE stock_levels SET qty_milli = 0 WHERE item_id = ?').run(cola);
    t.db.prepare('UPDATE item_stock SET qty_milli = 0, value_minor = 0 WHERE item_id = ?').run(cola);
    R.openShift({}, 'a');
    let c = R.openCheck({ tableId }, 'a'); c = R.addLine({ checkId: c.id, itemId: cola });
    R.pay({ checkId: c.id, method: 'cash' }, 'a');
    const z = R.closeShift({ countedCash: '5.75' }, 'a').z;
    expect(z.shortfalls).toEqual([{ itemId: cola, qtyMilli: 1000 }]);
  });
});

describe('kitchen display and tips', () => {
  it('routes sent lines to the right station and lets the kitchen bump them, even after a takeaway is paid', () => {
    R.openShift({}, 'a');
    const bev = R.createCategory({ code: 'BAR2', nameAr: 'بار', station: 'bar' });
    R.setMenuItem({ itemId: cola, isMenuItem: true, categoryId: bev.id });
    let c = R.openCheck({ channel: 'takeaway' }, 'a');
    c = R.addLine({ checkId: c.id, itemId: burger }); c = R.addLine({ checkId: c.id, itemId: cola, note: 'بارد' });
    const sent = R.send(c.id, 'a');
    expect(sent.stations.sort()).toEqual(['bar', 'kitchen']);
    expect(R.kds('bar')).toHaveLength(1); expect(R.kds()).toHaveLength(2);
    R.pay({ checkId: c.id, method: 'cash' }, 'a');                   // paid first, still on the board
    expect(R.kds('kitchen')[0].lines[0].status).toBe('sent');
    R.bump({ checkId: c.id, station: 'kitchen', status: 'ready' });
    expect(R.kds('kitchen')[0].lines[0].status).toBe('ready');
    R.bump({ checkId: c.id, status: 'served' });
    expect(R.kds()).toHaveLength(0);
    expect(t.code(() => R.setLineStatus({ lineId: R.check(c.id).lines[0].id, status: 'ready' }))).toBe('LEDGER_BAD_STATE');
  });

  it('splits tips and the service charge by points, pays them out of the liability account', () => {
    t.s.settings.set('rest_service_charge_as', 'liability');
    R.openShift({}, 'a');
    let c = R.openCheck({ tableId }, 'a'); c = R.addLine({ checkId: c.id, itemId: burger, qty: 5 });
    R.setServiceCharge({ checkId: c.id, pct: 10 }, 'a');
    R.pay({ checkId: c.id, method: 'cash', tip: '3.00' }, 'a');
    const z = R.closeShift({ countedCash: '0' }, 'a');
    const e1 = t.s.payroll.createEmployee({ code: 'E1', nameAr: 'أ', basic: '1000', hireDate: '2026-01-01' } as never).id;
    const e2 = t.s.payroll.createEmployee({ code: 'E2', nameAr: 'ب', basic: '1000', hireDate: '2026-01-01' } as never).id;
    const pool = 1000 + 300;                                         // 10 % of 100.00 + the tip
    const rows = R.distributeTips({ shiftId: z.shiftId, shares: [{ employeeId: e1, points: 2 }, { employeeId: e2, points: 1 }] }, 'mgr');
    expect(rows.reduce((a: number, r: any) => a + r.amount_minor, 0)).toBe(pool);
    expect(rows[0].amount_minor).toBe(867);
    const paid = R.payTips({ shiftId: z.shiftId, method: 'cash' }, 'mgr');
    expect(paid.paidMinor).toBe(pool); expect(t.bal('2107')).toBe(0);
    expect(t.code(() => R.payTips({ shiftId: z.shiftId, method: 'cash' }, 'mgr'))).toBe('LEDGER_BAD_STATE');
  });
});

describe('waste, recipes and channels', () => {
  it('records waste against stock and the waste account; recipe cost uses average cost', () => {
    const w = R.recordWaste({ itemId: beef, qty: '0.5', reason: 'spoilage' }, 'a');
    expect(w.valueMinor).toBe(2000); expect(t.bal('5215')).toBe(2000);
    const r = R.recipe(burger);
    expect(r.costPerPortionMinor).toBe(600 + 100); expect(r.foodCostBp).toBe(3500);
    expect(t.code(() => R.recordWaste({ itemId: beef, qty: '99', reason: 'other' }, 'a'))).toBe('LEDGER_INSUFFICIENT_STOCK');
  });
  it('channel VAT override is snapshotted on the line; the sales report groups by channel', () => {
    t.db.prepare(`UPDATE rest_channels SET vat_bp = 0 WHERE code = 'takeaway'`).run();
    R.openShift({}, 'a');
    let c = R.openCheck({ channel: 'takeaway' }, 'a'); c = R.addLine({ checkId: c.id, itemId: cola });
    expect(c.vat_minor).toBe(0); expect(c.total_minor).toBe(500);
    R.pay({ checkId: c.id, method: 'card' }, 'a');
    expect(R.salesReport(day(), day()).byChannel).toEqual([{ k: 'takeaway', checks: 1, net: 500, total: 500 }]);
  });
});

describe('channels and permissions', () => {
  it('waiters take orders but cannot reach the kitchen board, management or approvals', async () => {
    const reg = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const u = (role: string): SessionUser => ({ id: 1, username: role, displayName: role, role, scope: { ...t.scope, companyName: 'c', branchName: 'b' } });
    const call = (role: string, ch: string, p: unknown = {}) => dispatch(reg, ch, p, u(role), { window: 'main', webContentsId: 1 });
    expect((await call('waiter', 'restaurant:floor')).ok).toBe(true);
    expect((await call('waiter', 'kds:list')).ok).toBe(false);
    expect((await call('waiter', 'restaurant:voidCheck', { checkId: 'x', reason: 'r' })).ok).toBe(false);
    expect((await call('waiter', 'restaurant:createTable', { sectionId: 1, number: '9' })).ok).toBe(false);
    expect((await call('kitchen', 'kds:list')).ok).toBe(true);
    expect((await call('restaurant_manager', 'restaurant:createTable', { sectionId: 1, number: '9' })).ok).toBe(true);
    const bad = await call('waiter', 'restaurant:addLine', { checkId: 'x', itemId: 'nope' });
    expect(bad.ok).toBe(false);
  });
});
