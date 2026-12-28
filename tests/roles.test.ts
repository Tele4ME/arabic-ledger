import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/main/db';
import { ensureFiscalYear } from '../src/main/services/bootstrap';
import { createServices } from '../src/main/services';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { withScope, setFallbackScope } from '../src/main/db/scope';
import { accessFor } from '../src/main/services/access';
import { PAGES } from '../src/shared/access';
import { CORE_ROLES, type SessionUser } from '../src/shared/types';

/**
 * Step 0.6 — every role: the menu it sees, where it lands, what it can and cannot call. The menu is derived from permissions, so these tests
 * prove "page visible ⇔ the channel the page loads is allowed" for every role, with all modules switched on.
 */
function fresh(withModules = true) {
  setFallbackScope(null);
  const db = openDatabase(':memory:', path.join(__dirname, '../migrations'));
  const s = createServices(db, { deviceId: 'ROLES' });
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c JOIN branches b ON b.company_id = c.id JOIN terminals t ON t.branch_id = b.id LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  ensureFiscalYear(db, new Date(), sc.companyId);
  if (withModules) withScope(sc, () => { s.plugins.enable('restaurant', 't'); s.plugins.enable('factory', 't'); s.plugins.enable('clinic', 't'); s.plugins.enable('farm', 't'); s.plugins.enable('exchange', 't'); });
  const reg = buildRegistry(s, { backupDir: () => '/tmp', restore: async () => undefined });
  const user = (role: string, id = 1): SessionUser => ({ id, username: role, displayName: role, role, scope: { ...sc, companyName: 'c', branchName: 'b' } });
  const call = (role: string, ch: string, payload: unknown = {}) => dispatch(reg, ch, payload, user(role));
  return { db, s, sc, reg, user, call, as: <T>(fn: () => T) => withScope(sc, fn) };
}

/** The channel each page loads when it opens (a safe read; pos is checked by permission because its action is a sale). */
const PROBE: Record<string, [string, unknown][]> = {
  dashboard: [['reports:dashboard', {}]], journal: [['journal:list', {}]], accounts: [['accounts:list', {}]], reports: [['reports:trialBalance', {}]],
  sales: [['invoices:list', { kind: 'sale' }]], purchases: [['invoices:list', { kind: 'purchase' }]],
  docs: [['documents:list', { kind: 'sales_quotation' }], ['documents:list', { kind: 'purchase_order' }]],            // the page shows the sides the role may read
  payments: [['payments:list', { kind: 'receipt' }], ['payments:list', { kind: 'payment' }]],
  contacts: [['contacts:list', {}]], items: [['items:list', {}]], assets: [['assets:list', {}]], payroll: [['payroll:runs', {}]], settings: [['settings:get', {}]]
};
const ALL_ROLES = [...CORE_ROLES, 'waiter', 'kitchen', 'restaurant_manager', 'production', 'receptionist', 'doctor', 'farm_manager', 'exchange_clerk'];
const KIOSK: Record<string, string> = { cashier: 'cashier', waiter: 'restaurant', kitchen: 'kitchen' };

describe('menu and landing page of every role', () => {
  it('a page is offered exactly when the channel it loads is allowed', async () => {
    const t = fresh();
    for (const role of ALL_ROLES) {
      const acc = accessFor(t.s.plugins, role);
      for (const [page, probes] of Object.entries(PROBE)) {
        const results = await Promise.all(probes.map(([ch, payload]) => t.call(role, ch, payload)));
        const allowed = results.some((r) => r.ok || r.error.code !== 'LEDGER_FORBIDDEN');
        const offered = (acc.pages ?? []).includes(page);
        if (KIOSK[role]) continue;                                     // kiosk roles have no menu at all (checked below)
        expect(offered, `${role}: page "${page}" ${offered ? 'is offered but every channel it loads is forbidden' : 'is hidden but a channel it loads is allowed'}`).toBe(allowed);
      }
    }
  });

  it('the point-of-sale page needs selling, item and customer access', () => {
    const t = fresh();
    const can = (role: string, perm: string) => t.s.plugins.can(role, perm);
    for (const role of ALL_ROLES) {
      const offered = (accessFor(t.s.plugins, role).pages ?? []).includes('pos');
      if (KIOSK[role]) continue;
      expect(offered, role).toBe(['pos.write', 'items.read', 'contacts.read'].every((p) => can(role, p)));
    }
  });

  it('every role lands on a page it can open; kiosk roles land in their single surface and have no menu', () => {
    const t = fresh();
    for (const role of ALL_ROLES) {
      const a = accessFor(t.s.plugins, role);
      if (KIOSK[role]) { expect(a.kiosk, role).toBe(KIOSK[role]); expect(a.pages, role).toEqual([]); expect(a.home, role).toBe(KIOSK[role]); continue; }
      expect(a.kiosk, role).toBeUndefined();
      expect((a.pages ?? []).length, `${role} has a menu`).toBeGreaterThan(0);
      expect([...(a.pages ?? []), ...t.s.plugins.pageKeysFor(role)], `${role} lands on ${a.home}`).toContain(a.home);
    }
  });

  it('the documented landing pages', () => {
    const t = fresh();
    const home = (r: string) => accessFor(t.s.plugins, r).home;
    expect(['admin', 'accountant', 'viewer'].map(home)).toEqual(['dashboard', 'dashboard', 'dashboard']);
    expect([home('sales'), home('purchasing'), home('branch_manager'), home('storekeeper'), home('restaurant_manager'), home('production')]).toEqual(['sales', 'purchases', 'sales', 'items', 'restaurantMgmt', 'manufacturing']);
    expect([home('cashier'), home('waiter'), home('kitchen')]).toEqual(['cashier', 'restaurant', 'kitchen']);
  });

  it('a role of a switched-off module has no menu and cannot sign in anywhere useful', () => {
    const t = fresh(false);
    expect(accessFor(t.s.plugins, 'waiter')).toEqual({ pages: [], home: 'dashboard', caps: [] });
    expect(t.s.plugins.pinRoles()).toEqual(['cashier', 'storekeeper']);
  });
});

describe('what each role may call (a few decisive channels per role)', () => {
  it('cashier: sell and look things up — nothing else', async () => {
    const t = fresh(); const ok = async (ch: string, p: unknown = {}) => (await t.call('cashier', ch, p)).ok;
    expect(await ok('items:list')).toBe(true); expect(await ok('contacts:list')).toBe(true); expect(await ok('inventory:stock')).toBe(true);
    for (const ch of ['journal:list', 'accounts:list', 'reports:dashboard', 'reports:trialBalance', 'settings:get', 'users:list', 'payroll:runs', 'employees:list', 'assets:list', 'backup:list', 'audit:verify', 'plugins:setEnabled', 'inventory:adjust'])
      expect(await ok(ch, ch === 'plugins:setEnabled' ? { id: 'factory', enabled: false } : {}), ch).toBe(false);
    expect(t.s.plugins.can('cashier', 'pos.write')).toBe(true);
  });
  it('waiter: send orders and see items — no accounting, no kitchen board', async () => {
    const t = fresh(); const call = (ch: string, p: unknown = {}) => t.call('waiter', ch, p);
    expect((await call('items:list')).ok).toBe(true);                               // granted by the module's permissions, applied to a CORE channel
    expect((await call('restaurant:openCheck', { channel: 'takeaway' })).ok).toBe(true);
    for (const ch of ['kds:list', 'journal:list', 'reports:dashboard', 'users:list', 'settings:get']) expect((await call(ch)).ok, ch).toBe(false);
  });
  it('kitchen: the board only', async () => {
    const t = fresh(); const call = (ch: string, p: unknown = {}) => t.call('kitchen', ch, p);
    expect((await call('kds:list')).ok).toBe(true);
    for (const ch of ['items:list', 'restaurant:openCheck', 'contacts:list', 'journal:list', 'reports:dashboard']) expect((await call(ch, ch === 'restaurant:openCheck' ? { channel: 'takeaway' } : {})).ok, ch).toBe(false);
  });
  it('storekeeper: stock and items, contacts for reference; no selling, no purchasing, no money', async () => {
    const t = fresh(); const ok = async (ch: string, p: unknown = {}) => (await t.call('storekeeper', ch, p)).ok;
    for (const ch of ['items:list', 'inventory:stock', 'inventory:lowStock', 'contacts:list']) expect(await ok(ch), ch).toBe(true);
    for (const ch of ['journal:list', 'reports:dashboard', 'payroll:runs', 'users:list']) expect(await ok(ch), ch).toBe(false);
    for (const [ch, p] of [['invoices:list', { kind: 'purchase' }], ['invoices:list', { kind: 'sale' }], ['payments:list', { kind: 'payment' }], ['payments:list', { kind: 'receipt' }], ['documents:list', { kind: 'purchase_order' }]] as [string, unknown][]) expect(await ok(ch, p), `${ch} ${JSON.stringify(p)}`).toBe(false);
    expect(t.s.plugins.can('storekeeper', 'pos.write')).toBe(false);
  });
  it('branch manager: branch sales work, never company-wide financials or payroll', async () => {
    const t = fresh(); const ok = async (ch: string, p: unknown = {}) => (await t.call('branch_manager', ch, p)).ok;
    for (const ch of ['items:list', 'contacts:list']) expect(await ok(ch), ch).toBe(true);
    expect(await ok('invoices:list', { kind: 'sale' })).toBe(true);
    for (const ch of ['journal:list', 'accounts:list', 'reports:trialBalance', 'payroll:runs', 'employees:list', 'users:list', 'settings:get']) expect(await ok(ch), ch).toBe(false);
  });
  it('viewer reads everything except payroll and can change nothing; sales and purchasing keep to their side', async () => {
    const t = fresh();
    const v = async (ch: string, p: unknown = {}) => (await t.call('viewer', ch, p)).ok;
    for (const ch of ['journal:list', 'accounts:list', 'reports:dashboard', 'items:list', 'assets:list']) expect(await v(ch), ch).toBe(true);
    for (const ch of ['payroll:runs', 'employees:list', 'users:list']) expect(await v(ch), ch).toBe(false);
    expect((await t.call('viewer', 'pos:checkout', { date: '2026-01-01', lines: [], payments: [] })).ok).toBe(false);
    expect((await t.call('sales', 'invoices:list', { kind: 'purchase' })).ok).toBe(false);
    expect((await t.call('purchasing', 'invoices:list', { kind: 'sale' })).ok).toBe(false);
    expect((await t.call('purchasing', 'journal:list')).ok).toBe(false);
  });
  it('accountant does the books but does not manage users, modules or backups of others', async () => {
    const t = fresh(); const ok = async (ch: string, p: unknown = {}) => (await t.call('accountant', ch, p)).ok;
    for (const ch of ['journal:list', 'reports:dashboard', 'payroll:runs', 'settings:get']) expect(await ok(ch), ch).toBe(true);
    expect(await ok('users:list')).toBe(false); expect(await ok('plugins:setEnabled', { id: 'factory', enabled: false })).toBe(false); expect(await ok('users:setPin', { id: 1, pin: '4821' })).toBe(false);
  });
  it('admin may do everything', async () => {
    const t = fresh();
    for (const ch of ['journal:list', 'users:list', 'payroll:runs', 'settings:get', 'plugins:list']) expect((await t.call('admin', ch)).ok, ch).toBe(true);
  });
  it('permissions a module grants also apply to the CORE channels they name, only while the module is on', async () => {
    const on = fresh(); const off = fresh(false);
    expect((await on.call('restaurant_manager', 'items:list')).ok).toBe(true);
    expect((await off.call('restaurant_manager', 'items:list')).ok).toBe(false);
    expect((await on.call('branch_manager', 'restaurant:openCheck', { channel: 'takeaway' })).ok).toBe(true);
  });
});

describe('PIN sign-in for shared terminals', () => {
  const mk = (t: ReturnType<typeof fresh>, role: string, name: string) => t.as(() => t.s.auth.createUser({ username: name, displayName: name.toUpperCase(), role, password: 'Str0ng-pass-1' }, 'admin'));

  it('only staff roles may have a PIN; weak and malformed PINs are refused; the PIN is never logged', () => {
    const t = fresh(); const cash = mk(t, 'cashier', 'cash1'); const acc = mk(t, 'accountant', 'acct1'); const adm = mk(t, 'admin', 'boss1');
    t.as(() => t.s.auth.setPin(cash.id, '4821', 'admin'));
    for (const u of [acc, adm]) expect(() => t.as(() => t.s.auth.setPin(u.id, '4821', 'admin'))).toThrow('password');
    for (const bad of ['123', '1234567', 'abcd', '1111', '1234', '9876', '12 34', '']) {
      if (bad === '') continue;
      expect(() => t.as(() => t.s.auth.setPin(cash.id, bad, 'admin')), bad).toThrow();
    }
    const log = (t.db.prepare(`SELECT action, payload FROM audit_log WHERE action LIKE 'user.pin%'`).all() as { action: string; payload: string }[]);
    expect(log.map((l) => l.action)).toEqual(['user.pin_set']);
    expect(JSON.stringify(log)).not.toContain('4821');
    expect((t.db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(cash.id) as { pin_hash: string }).pin_hash).not.toContain('4821');
  });

  it('lists only active staff with a PIN (names, no usernames); signs in with the right PIN', () => {
    const t = fresh(); const c1 = mk(t, 'cashier', 'cash1'); const c2 = mk(t, 'cashier', 'cash2'); const w = mk(t, 'waiter', 'wait1'); const s = mk(t, 'sales', 'sale1');
    t.as(() => { t.s.auth.setPin(c1.id, '4821', 'a'); t.s.auth.setPin(w.id, '7305', 'a'); });
    const list = t.s.auth.pinUsers();
    expect(list.map((u) => u.displayName)).toEqual(['CASH1', 'WAIT1']);
    expect(JSON.stringify(list)).not.toMatch(/username|hash|cash2|sale1/);
    expect(t.s.auth.loginPin(c1.id, '4821')).toMatchObject({ id: c1.id, role: 'cashier' });
    expect(() => t.s.auth.loginPin(c2.id, '4821')).toThrow('Wrong PIN');           // no PIN set
    expect(() => t.s.auth.loginPin(s.id, '4821')).toThrow('Wrong PIN');            // role may not use one
    t.s.auth.update(c1.id, { isActive: false }, 'a');
    expect(t.s.auth.pinUsers().map((u) => u.displayName)).toEqual(['WAIT1']);
    expect(() => t.s.auth.loginPin(c1.id, '4821')).toThrow('Wrong PIN');           // inactive
  });

  it('five wrong PINs lock the account for 15 minutes (shared with the password); the right PIN resets the counter', () => {
    const t = fresh(); const c = mk(t, 'cashier', 'cash1'); t.as(() => t.s.auth.setPin(c.id, '4821', 'a'));
    for (let i = 0; i < 4; i++) expect(() => t.s.auth.loginPin(c.id, '0000')).toThrow('Wrong PIN');
    expect(t.s.auth.loginPin(c.id, '4821').id).toBe(c.id);                          // reset
    for (let i = 0; i < 5; i++) expect(() => t.s.auth.loginPin(c.id, '0000')).toThrow();
    expect(() => t.s.auth.loginPin(c.id, '4821')).toThrow('locked');               // even the right PIN is refused while locked
    expect(() => t.s.auth.login('cash1', 'Str0ng-pass-1')).toThrow('locked');      // the lock is on the account, not on the method
    expect(t.s.auth.pinUsers()[0]!.locked).toBe(true);
    expect(() => t.s.auth.loginPin(c.id, 'abcd')).toThrow();                       // malformed input is just a wrong PIN
  });

  it('changing the role to one without PIN rights, or clearing, removes the PIN; a disabled module\'s roles lose PIN sign-in', () => {
    const t = fresh(); const w = mk(t, 'waiter', 'wait1'); const c = mk(t, 'cashier', 'cash1');
    t.as(() => { t.s.auth.setPin(w.id, '7305', 'a'); t.s.auth.setPin(c.id, '4821', 'a'); });
    t.as(() => t.s.auth.update(c.id, { role: 'sales' }, 'a'));
    expect((t.db.prepare('SELECT pin_hash h FROM users WHERE id = ?').get(c.id) as { h: string }).h).toBe('');
    t.as(() => t.s.auth.setPin(w.id, '', 'a'));
    expect(t.s.auth.pinUsers()).toEqual([]);
    t.as(() => t.s.auth.setPin(w.id, '7305', 'a'));
    expect(t.s.auth.pinUsers()).toHaveLength(1);
    t.as(() => t.s.plugins.disable('restaurant', 'a'));                             // module off → waiter is no longer a PIN role
    expect(t.s.auth.pinUsers()).toEqual([]);
    expect(() => t.s.auth.loginPin(w.id, '7305')).toThrow('Wrong PIN');
  });

  it('users:setPin is an administrator action with strict input', async () => {
    const t = fresh(); const c = mk(t, 'cashier', 'cash1');
    expect((await t.call('accountant', 'users:setPin', { id: c.id, pin: '4821' })).ok).toBe(false);
    expect((await t.call('admin', 'users:setPin', { id: c.id, pin: '48' })).ok).toBe(false);
    expect((await t.call('admin', 'users:setPin', { id: c.id, pin: '4821', extra: 1 })).ok).toBe(false);
    expect((await t.call('admin', 'users:setPin', { id: c.id, pin: '4821' })).ok).toBe(true);
    const list = await t.call('admin', 'users:list'); expect(list.ok && (list.data as { id: number; hasPin: boolean; pinCapable: boolean }[]).find((u) => u.id === c.id)).toMatchObject({ hasPin: true, pinCapable: true });
    expect((await t.call('admin', 'users:setPin', { id: c.id, pin: '' })).ok).toBe(true);
  });
});

describe('docs/ROLES.md', () => {
  it('lists every role with the landing page, menu and PIN right the system computes', () => {
    const t = fresh(); const doc = fs.readFileSync(path.join(__dirname, '../docs/ROLES.md'), 'utf8');
    for (const role of ALL_ROLES) {
      const a = accessFor(t.s.plugins, role);
      const owner = t.s.plugins.manifests().find((m) => m.roles.includes(role))?.id ?? 'core';
      const row = `| ${role} | ${owner} | ${a.kiosk ? `kiosk: ${a.kiosk}` : a.home} | ${a.kiosk ? '— (one screen)' : (a.pages ?? []).join(', ') || '—'} | ${t.s.plugins.pinRoles().includes(role) ? 'yes' : '—'} |`;
      expect(doc, `row for ${role}`).toContain(row);
    }
  });
});
