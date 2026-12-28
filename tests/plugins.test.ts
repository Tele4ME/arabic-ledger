import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import path from 'node:path';
import { openDatabase, runMigrations } from '../src/main/db';
import { createServices } from '../src/main/services';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { withScope, setFallbackScope } from '../src/main/db/scope';
import { CORE_ROLES, type SessionUser } from '../src/shared/types';

/** Step 0.4: business types are plugins. The core must work with none; enabling adds schema, roles, channels and windows; disabling removes access but never data. */
function fresh() {
  setFallbackScope(null);
  const db = openDatabase(':memory:', path.join(__dirname, '../migrations'));
  const s = createServices(db, { deviceId: 'PLUG' });
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c JOIN branches b ON b.company_id = c.id JOIN terminals t ON t.branch_id = b.id LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  const opened: string[] = [];
  const reg = buildRegistry(s, { backupDir: () => '/tmp', restore: async () => undefined, openWindow: (k) => { opened.push(k); } });
  const user = (role: string, id = 1): SessionUser => ({ id, username: role, displayName: role, role, scope: { ...sc, companyName: 'c', branchName: 'b' } });
  const tables = (...names: string[]) => names.map((n) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?`).get(n));
  const count = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  return { db, s, sc, reg, opened, user, tables, count, as: <T>(fn: () => T) => withScope(sc, fn) };
}
const call = (t: ReturnType<typeof fresh>, ch: string, payload: unknown, role = 'admin', win: 'main' | 'restaurant' | 'kitchen' = 'main') =>
  dispatch(t.reg, ch, payload, t.user(role), { window: win, webContentsId: 1 });

describe('core without plugins', () => {
  it('has no business-type tables, no plugin roles, and their channels are refused', async () => {
    const t = fresh();
    expect(t.tables('rest_checks', 'dining_tables', 'work_centers', 'boms')).toEqual([false, false, false, false]);
    expect(t.s.plugins.list().map((p) => [p.id, p.installed, p.enabled])).toEqual([['restaurant', false, false], ['factory', false, false], ['clinic', false, false], ['farm', false, false], ['exchange', false, false]]);
    expect(t.s.plugins.roles()).toEqual([...CORE_ROLES]);
    expect(() => t.as(() => t.s.auth.createUser({ username: 'waiter1', displayName: 'W', role: 'waiter', password: 'Str0ng-pass-1' }, 'x'))).toThrow('Invalid role');
    const r = await call(t, 'kds:list', {});
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.message).toContain('not enabled');
  });
  it('the role and stock-kind columns only check the FORMAT (which values exist is decided by core + enabled plugins)', () => {
    const t = fresh();
    expect(() => t.db.prepare(`INSERT INTO users(username,display_name,role,password_hash) VALUES ('z','z','Root User!','h')`).run()).toThrow();
    t.db.prepare(`INSERT INTO users(username,display_name,role,password_hash) VALUES ('ok','ok','some_future_role','h')`).run();
  });
});

describe('enabling and disabling the restaurant module', () => {
  it('enable: installs the schema once, seeds accounts, unlocks roles, permissions, channels and windows', async () => {
    const t = fresh();
    expect((await call(t, 'windows:open', { kind: 'kitchen' })).ok).toBe(false);              // module off → its windows cannot open
    t.as(() => t.s.plugins.enable('restaurant', 'admin'));
    expect(t.tables('rest_checks', 'dining_tables', 'rest_check_lines', 'rest_modifiers')).toEqual([true, true, true, true]);
    expect(t.tables('kitchen_tickets')).toEqual([false]);
    expect(t.count(`SELECT COUNT(*) AS n FROM accounts WHERE code = '4111'`)).toBeGreaterThan(0);
    expect(t.count(`SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin_id = 'restaurant'`)).toBe(2);
    expect(t.s.plugins.roles()).toContain('waiter');
    const w = t.as(() => t.s.auth.createUser({ username: 'waiter1', displayName: 'W', role: 'waiter', password: 'Str0ng-pass-1' }, 'admin'));
    expect(t.s.org.scopesFor(w.id).length).toBeGreaterThan(0);
    expect(t.s.plugins.can('waiter', 'restaurant.write')).toBe(true);
    expect(t.s.plugins.can('waiter', 'kitchen.write')).toBe(false);
    expect(t.s.plugins.can('branch_manager', 'restaurant.write')).toBe(true);                // a core role gains the module's permissions only while it is on
    expect((await call(t, 'restaurant:floor', {}, 'waiter', 'restaurant')).ok).toBe(true);
    expect((await call(t, 'kds:list', {}, 'waiter', 'restaurant')).ok).toBe(false);           // waiters may send, not read the kitchen board
    expect((await call(t, 'windows:open', { kind: 'kitchen' })).ok).toBe(true);
    expect(t.opened).toEqual(['kitchen']);
    t.as(() => t.s.plugins.enable('restaurant', 'admin'));                                    // idempotent
    expect(t.count(`SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin_id = 'restaurant'`)).toBe(2);
  });

  it('disable: blocks channels, windows and permissions but deletes nothing; enable again restores access to the same data', async () => {
    const t = fresh();
    t.as(() => t.s.plugins.enable('restaurant', 'admin'));
    t.as(() => t.s.auth.createUser({ username: 'waiter1', displayName: 'W', role: 'waiter', password: 'Str0ng-pass-1' }, 'admin'));
    t.as(() => t.s.plugins.service<any>('restaurant').rest.attach(t.s).createSection({ code: 'S1', nameAr: 'صالة' }));
    const out = t.as(() => t.s.plugins.disable('restaurant', 'admin'));
    expect(out.affectedUsers).toBe(1);                                                        // the waiter keeps the account but loses access
    expect((await call(t, 'kds:list', {}, 'kitchen', 'kitchen')).ok).toBe(false);
    expect((await call(t, 'windows:open', { kind: 'restaurant' })).ok).toBe(false);
    expect(t.s.plugins.can('waiter', 'restaurant.write')).toBe(false);
    expect(t.s.plugins.roles()).not.toContain('waiter');
    expect(t.count(`SELECT COUNT(*) AS n FROM dining_sections`)).toBe(1);                      // data untouched
    expect(t.count(`SELECT COUNT(*) AS n FROM users WHERE role = 'waiter' AND is_active = 1`)).toBe(1);
    expect(t.tables('rest_checks')).toEqual([true]);
    expect(t.s.plugins.list().find((p) => p.id === 'restaurant')).toMatchObject({ installed: true, enabled: false });
    t.as(() => t.s.plugins.enable('restaurant', 'admin'));
    expect(t.count(`SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin_id = 'restaurant'`)).toBe(2);   // schema not applied twice
    const list = await call(t, 'kds:list', {}, 'kitchen', 'kitchen');
    expect(list.ok).toBe(true);
    expect(t.count(`SELECT COUNT(*) AS n FROM dining_sections`)).toBe(1);
  });

  it('enabled state survives a restart and the module schema is brought up to date at startup', () => {
    const t = fresh();
    t.as(() => t.s.plugins.enable('restaurant', 'admin'));
    const s2 = createServices(t.db, { deviceId: 'PLUG' });                                    // "restart": new services over the same database
    expect(s2.plugins.isEnabled('restaurant')).toBe(true);
    expect(s2.plugins.roles()).toContain('kitchen');
  });
});

describe('factory module', () => {
  it('installs the manufacturing schema and declares its role and stock-move kinds', () => {
    const t = fresh();
    t.as(() => t.s.plugins.enable('factory', 'admin'));
    expect(t.tables('work_centers', 'boms', 'production_orders')).toEqual([true, true, true]);
    expect(t.count(`SELECT COUNT(*) AS n FROM accounts WHERE code = '1107'`)).toBeGreaterThan(0);
    expect(t.s.plugins.roles()).toContain('production');
    expect(t.s.plugins.stockMoveKinds()).toEqual(['production_issue', 'production_receipt', 'production_return']);
  });
});

describe('switching modules from the UI channel', () => {
  it('only an administrator may; input is validated; unknown modules are rejected', async () => {
    const t = fresh();
    expect((await call(t, 'plugins:setEnabled', { id: 'factory', enabled: true }, 'accountant')).ok).toBe(false);
    expect((await call(t, 'plugins:setEnabled', { id: 'Bad Id!', enabled: true })).ok).toBe(false);
    const unknown = await call(t, 'plugins:setEnabled', { id: 'nosuch', enabled: true }); expect(unknown.ok).toBe(false);
    const on = await call(t, 'plugins:setEnabled', { id: 'factory', enabled: true }); expect(on.ok).toBe(true);
    const list = await call(t, 'plugins:list', {}, 'cashier');                                // any signed-in user may see which modules exist (menus depend on it)
    expect(list.ok && (list.data as { id: string; enabled: boolean }[]).find((p) => p.id === 'factory')?.enabled).toBe(true);
    const off = await call(t, 'plugins:setEnabled', { id: 'factory', enabled: false }); expect(off.ok).toBe(true);
  });
});

describe('development databases from before the plugin split', () => {
  it('are refused with instructions instead of being half-migrated', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db.prepare(`INSERT INTO schema_migrations(name) VALUES ('007_manufacturing.sql')`).run();
    expect(() => runMigrations(db, path.join(__dirname, '../migrations'))).toThrow('plugin split');
  });
});
