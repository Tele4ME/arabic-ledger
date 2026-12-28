import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { dispatch, buildRegistry } from '../src/main/ipc/registry';
import type { SessionUser } from '../src/shared/types';

let t: ReturnType<typeof setup>; let F: any; let wh: number, wheat: number, seed: number, fert: number, field: number, cust: number;
const stock = (sku: string, price = '0') => t.s.inventory.createItem({ sku, nameAr: sku, salePrice: price, vatPct: '0', isStock: true } as never).id;
const into = (id: number, qty: number, cost: number) => t.s.inventory.receive({ itemId: id, warehouseId: wh, qtyMilli: qty * 1000, valueMinor: Math.round(qty * cost * 100), date: '2026-01-02', kind: 'purchase' });
const sum = () => t.db.prepare(`SELECT COALESCE(SUM(l.debit_minor),0) AS d, COALESCE(SUM(l.credit_minor),0) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted'`).get() as { d: number; c: number };

beforeEach(() => {
  t = setup(); t.s.plugins.enable('farm', 'admin');
  F = t.s.plugins.service<any>('farm').farm.attach(t.s); wh = t.s.inventory.defaultWarehouseId();
  wheat = stock('WHEAT', '2.00'); seed = stock('SEED'); fert = stock('FERT'); into(seed, 100, 5); into(fert, 50, 8);
  field = F.saveField({ code: 'F1', nameAr: 'الحقل الشمالي', areaHa: '10' }).id;
  cust = t.s.contacts.create({ kind: 'customer', nameAr: 'تاجر' }).id;
});
const season = () => F.startSeason({ fieldId: field, name: 'قمح 2026', cropItemId: wheat, startDate: '2026-02-01' }, 'fm');

describe('seasons as cost centers', () => {
  it('opens one season per field at a time and creates its cost center', () => {
    const s = season(); expect(s.status).toBe('active'); expect(s.planted_area_milli).toBe(10000);
    expect(t.db.prepare('SELECT code FROM cost_centers WHERE id = ?').get(s.cost_center_id)).toEqual({ code: 'FARM-F1-1' });
    expect(t.code(() => season())).toBe('LEDGER_BAD_STATE');
  });
  it('capitalises inputs from stock and other costs into growing crops, tagged with the season', () => {
    const s = season();
    F.useInput({ seasonId: s.id, itemId: seed, qty: '40', date: '2026-02-05' }, 'fm');                     // 40 × 5.00
    F.useInput({ seasonId: s.id, itemId: fert, qty: '10', date: '2026-02-20' }, 'fm');                     // 10 × 8.00
    const r = F.addCost({ seasonId: s.id, kind: 'labour', amount: '300.00', creditAccountCode: '1101', date: '2026-03-01', description: 'حصاد' }, 'fm');
    expect(r.capitalised_minor).toBe(20000 + 8000 + 30000); expect(r.wipMinor).toBe(58000);
    expect(t.bal('1116')).toBe(58000); expect(t.s.inventory.stockOf(seed).qtyMilli).toBe(60000);
    expect(t.db.prepare(`SELECT COALESCE(SUM(debit_minor),0) AS v FROM journal_lines WHERE cost_center_id = ?`).get(s.cost_center_id)).toEqual({ v: 58000 });
    expect(t.code(() => F.useInput({ seasonId: s.id, itemId: wheat, qty: '1' }, 'fm'))).toBe('LEDGER_INSUFFICIENT_STOCK');
    expect(t.code(() => F.addCost({ seasonId: s.id, kind: 'labour', amount: '1', creditAccountCode: '1116' }, 'fm'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => F.addCost({ seasonId: s.id, kind: 'labour', amount: '1', creditAccountCode: '9999' }, 'fm'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.db.prepare(`UPDATE farm_season_costs SET amount_minor = 1`).run())).toContain('LEDGER_POSTED_IMMUTABLE');
  });
});

describe('harvest, sale and margin', () => {
  it('moves the capitalised cost into stock; later rounds take a share; the last round ends the growing phase', () => {
    const s = season();
    F.useInput({ seasonId: s.id, itemId: seed, qty: '40' }, 'fm'); F.addCost({ seasonId: s.id, kind: 'water', amount: '100.00', creditAccountCode: '1101' }, 'fm');   // 300.00
    let r = F.harvest({ seasonId: s.id, qty: '1000', transferPct: 50, date: '2026-06-01' }, 'fm');
    expect(r.status).toBe('active'); expect(r.transferred_minor).toBe(15000); expect(t.s.inventory.stockOf(wheat)).toEqual({ qtyMilli: 1000000, valueMinor: 15000 });
    r = F.harvest({ seasonId: s.id, qty: '1000', date: '2026-06-10' }, 'fm');
    expect(r.status).toBe('harvested'); expect(r.wipMinor).toBe(0); expect(t.bal('1116')).toBe(0);
    expect(r.unitCostMinor).toBe(15); expect(r.yieldPerHaMilli).toBe(200000);
    expect(t.s.inventory.stockOf(wheat)).toEqual({ qtyMilli: 2000000, valueMinor: 30000 });
    expect(t.code(() => F.addCost({ seasonId: s.id, kind: 'other', amount: '1', creditAccountCode: '1101' }, 'fm'))).toBe('LEDGER_BAD_STATE');
    expect(F.closeSeason(s.id, 'fm').status).toBe('closed');
    expect(t.code(() => F.closeSeason(s.id, 'fm'))).toBe('LEDGER_BAD_STATE');
    const x = sum(); expect(x.d).toBe(x.c);
  });
  it('a sale tagged with the season shows up as its revenue and margin', () => {
    const s = season();
    F.addCost({ seasonId: s.id, kind: 'labour', amount: '600.00', creditAccountCode: '1101' }, 'fm');
    F.harvest({ seasonId: s.id, qty: '300' }, 'fm');
    const inv = t.s.invoices.createDraft({ kind: 'sales', contactId: cust, issueDate: '2026-07-01', lines: [{ itemId: wheat, qty: '300', unitPrice: '3.00', costCenterId: s.cost_center_id }] }, 'fm');
    t.s.invoices.issue(inv.id, 'fm');
    const r = F.season(s.id);
    expect(r.revenueMinor).toBe(90000); expect(r.costOfSalesMinor).toBe(60000); expect(r.marginMinor).toBe(30000);
  });
  it('a failed crop writes the remaining cost off to crop losses and closes the season', () => {
    const s = season(); F.addCost({ seasonId: s.id, kind: 'labour', amount: '200.00', creditAccountCode: '1101' }, 'fm');
    expect(t.code(() => F.abandon({ seasonId: s.id, reason: '' }, 'fm'))).toBe('LEDGER_INVALID_INPUT');
    const r = F.abandon({ seasonId: s.id, reason: 'جفاف' }, 'fm');
    expect(r.status).toBe('closed'); expect(r.lossMinor).toBe(20000); expect(t.bal('5112')).toBe(20000); expect(t.bal('1116')).toBe(0); expect(r.marginMinor).toBe(-20000);
    expect(t.code(() => t.db.prepare(`UPDATE farm_seasons SET name = 'x' WHERE id = ?`).run(s.id))).toContain('LEDGER_POSTED_IMMUTABLE');
    expect(season().status).toBe('active');                                                                       // the field is free again
  });
});

describe('channels', () => {
  it('farm hands record work but only managers open, harvest and close', async () => {
    const reg = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const u = (role: string): SessionUser => ({ id: 1, username: role, displayName: role, role, scope: { ...t.scope, companyName: 'c', branchName: 'b' } });
    const call = (role: string, ch: string, p: unknown = {}) => dispatch(reg, ch, p, u(role), { window: 'main', webContentsId: 1 });
    expect((await call('farm_manager', 'farm:fields')).ok).toBe(true);
    expect((await call('accountant', 'farm:seasons')).ok).toBe(true);
    expect((await call('accountant', 'farm:harvest', { seasonId: 'x', qty: '1' })).ok).toBe(false);
    expect((await call('cashier', 'farm:fields')).ok).toBe(false);
    expect((await call('farm_manager', 'farm:addCost', { seasonId: 's', kind: 'bogus', amount: '1', creditAccountCode: '1' })).ok).toBe(false);
    t.s.plugins.disable('farm', 'admin'); expect((await call('admin', 'farm:fields')).ok).toBe(false);
  });
});
