import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { registerSqlFunctions, runMigrations, type DB } from '../src/main/db';
import { withScope, setFallbackScope } from '../src/main/db/scope';
import { SyncService } from '../src/main/services/sync.service';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { createServices } from '../src/main/services';
import { Hlc } from '../src/main/sync/hlc';
import { ulid } from '../src/main/db/ids';
import type { SessionUser } from '../src/shared/types';

const dir = path.join(__dirname, '../migrations');
function device(id: string) {
  const db: DB = new Database(':memory:'); db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const clock = registerSqlFunctions(db, id); runMigrations(db, dir);
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c, branches b, terminals t LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date,company_id) VALUES ('2026','2026-01-01','2026-12-31',?)`).run(sc.companyId);
  return { db, sc, sync: new SyncService(db, { deviceId: id, clock }) };
}

describe('ULID + HLC', () => {
  it('ULIDs are unique and sort in creation order', () => { const a = Array.from({ length: 5000 }, () => ulid()); expect(new Set(a).size).toBe(5000); expect([...a].sort()).toEqual(a); });
  it('HLC never goes backwards when the clock does', () => { let t = 1e6; const h = new Hlc('N', { load: () => null, save: () => {} }, () => t); const a = h.now(); t -= 9000; expect(h.now() > a).toBe(true); });
  it('HLC rejects remote stamps from the far future', () => { const h = new Hlc('N', { load: () => null, save: () => {} }, () => 1000); expect(() => h.observe(Hlc.format(1000 + 3 * 86400_000, 0, 'X'))).toThrow(/future/); });
});

describe('006 multi-entity migration', () => {
  it('rebuilds with data, keeps every trigger and leaves no dangling FK', () => {
    const db: DB = new Database(':memory:'); db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`); registerSqlFunctions(db, 'D');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')); for (const f of fs.readdirSync(dir).filter((f) => f < '006')) fs.copyFileSync(path.join(dir, f), path.join(tmp, f));
    runMigrations(db, tmp);
    db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date) VALUES ('2026','2026-01-01','2026-12-31')`).run();
    const acc = (c: string) => (db.prepare('SELECT id FROM accounts WHERE code=?').get(c) as { id: number }).id;
    const je = db.prepare(`INSERT INTO journal_entries(entry_no,entry_date,description,fiscal_year_id) VALUES ('JE-2026-000001','2026-03-01','old',1)`).run().lastInsertRowid;
    db.prepare(`INSERT INTO journal_lines(entry_id,line_no,account_id,debit_minor) VALUES (?,1,?,100)`).run(je, acc('1101'));
    db.prepare(`INSERT INTO journal_lines(entry_id,line_no,account_id,credit_minor) VALUES (?,2,?,100)`).run(je, acc('4101'));
    db.prepare(`UPDATE journal_entries SET status='posted' WHERE id=?`).run(je);
    const before = (db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all() as { name: string }[]).map((r) => r.name);
    expect(runMigrations(db, dir)).toEqual(['006_multi_entity_uuid.sql', '007_plugins.sql', '008_employees_branch_defaults.sql', '009_ui_mode.sql', '010_pin_login.sql', '011_license.sql', '012_reports_vat_pricing.sql', '013_store.sql', '014_services.sql', '015_warehouse.sql']);
    const after = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all() as { name: string }[]).map((r) => r.name));
    expect(before.filter((t) => !after.has(t))).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const e = db.prepare(`SELECT id, company_id, branch_id FROM journal_entries`).get() as { id: string; company_id: string };
    expect(e.id).toHaveLength(26); expect(e.company_id).toHaveLength(26);
  });
  it('stamps scope on insert and blocks cross-company references', () => {
    const { db, sc } = device('A');
    withScope(sc, () => { const c = (db.prepare(`SELECT id FROM contacts LIMIT 1`).get() as { id: number }).id; db.prepare(`INSERT INTO invoices(kind,number,contact_id,issue_date,currency) VALUES ('sales','X-1',?,'2026-04-01','SAR')`).run(c); });
    db.prepare(`INSERT INTO companies(id,code,legal_name_ar,base_currency) VALUES ('C2','B','ب','SAR')`).run();
    db.prepare(`INSERT INTO branches(id,company_id,code,name_ar) VALUES ('B2','C2','HQ','ر')`).run();
    const c = (db.prepare(`SELECT id FROM contacts LIMIT 1`).get() as { id: number }).id;
    expect(() => withScope({ companyId: 'C2', branchId: 'B2', terminalId: null }, () => db.prepare(`INSERT INTO invoices(kind,number,contact_id,issue_date,currency) VALUES ('sales','X-2',?,'2026-04-01','SAR')`).run(c))).toThrow(/LEDGER_SCOPE_VIOLATION/);
    expect(() => db.prepare(`UPDATE invoices SET branch_id='B2'`).run()).toThrow(/LEDGER_SCOPE_VIOLATION|FOREIGN KEY/);
  });
});

describe('offline outbox + sync transports', () => {
  function seed(A: ReturnType<typeof device>) {
    withScope(A.sc, () => {
      const acc = (code: string, type: string) => A.db.prepare(`INSERT INTO accounts(code,name_ar,type) VALUES (?,?,?)`).run(code, code, type);
      acc('9001', 'asset'); acc('9002', 'revenue');
      const id = (c: string) => (A.db.prepare('SELECT id FROM accounts WHERE code=?').get(c) as { id: number }).id;
      const e = A.db.prepare(`INSERT INTO journal_entries(entry_no,entry_date,fiscal_year_id) VALUES ('JE-T01-1','2026-05-01',1) RETURNING id`).get() as { id: string };
      A.db.prepare(`INSERT INTO journal_lines(entry_id,line_no,account_id,debit_minor) VALUES (?,1,?,500)`).run(e.id, id('9001'));
      A.db.prepare(`INSERT INTO journal_lines(entry_id,line_no,account_id,credit_minor) VALUES (?,2,?,500)`).run(e.id, id('9002'));
      A.db.prepare(`UPDATE journal_entries SET status='posted' WHERE id=?`).run(e.id);
    });
  }
  it('captures locally, ships by file bundle, applies idempotently and never echoes back', () => {
    const A = device('DEVA'), B = device('DEVB'); seed(A);
    expect(A.sync.mode()).toBe('offline_only');
    A.sync.backfill(A.sc.companyId); B.sync.enrollFresh();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'als-'));
    const { file, count } = A.sync.exportBundle(tmp, 'secret'); expect(count).toBeGreaterThan(5);
    const r = B.sync.importBundle(file, 'secret'); expect(r.quarantined).toBe(0);
    expect((B.db.prepare(`SELECT status FROM journal_entries`).get() as { status: string }).status).toBe('posted');
    expect(B.sync.importBundle(file, 'secret').applied).toBe(0);                    // replay = no-op
    expect((B.db.prepare(`SELECT COUNT(*) n FROM sync_outbox`).get() as { n: number }).n).toBe(0);   // applied rows are not re-queued
    expect(() => B.sync.importBundle(file, 'wrong')).toThrow(/passphrase/);
  });
  it('two offline terminals never mint the same id or document number', () => {
    const A = device('DEVA');
    A.db.prepare(`INSERT INTO terminals(company_id,branch_id,code,name) VALUES (?,?,'T02','Till 2')`).run(A.sc.companyId, A.sc.branchId);
    const t2 = (A.db.prepare(`SELECT id FROM terminals WHERE code='T02'`).get() as { id: string }).id;
    const ids = new Set<string>();
    for (const term of [A.sc.terminalId, t2]) withScope({ ...A.sc, terminalId: term }, () => { for (let i = 0; i < 50; i++) ids.add((A.db.prepare(`INSERT INTO journal_entries(entry_no,entry_date,fiscal_year_id) VALUES (?,'2026-05-01',1) RETURNING id`).get(`JE-${term.slice(-3)}-${i}`) as { id: string }).id); });
    expect(ids.size).toBe(100);
  });
});

describe('IPC scoping + window allowlist', () => {
  const mk = () => { const d = device('IPC'); setFallbackScope(d.sc); const s = createServices(d.db, { deviceId: 'IPC' }); setFallbackScope(null); return { d, s, reg: buildRegistry(s, { backupDir: () => '/tmp', restore: async () => undefined }) }; };
  const user = (role: SessionUser['role'], d: ReturnType<typeof device>): SessionUser => ({ id: 1, username: 'u', displayName: 'U', role, scope: { ...d.sc, companyName: 'c', branchName: 'b' } });
  it('refuses payloads that try to choose their own company/branch', async () => {
    const { d, reg } = mk();
    const r = await dispatch(reg, 'accounts:list', { filter: { branch_id: 'other' } }, user('admin', d));
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.code).toBe('LEDGER_SCOPE_VIOLATION');
  });
  it('a kitchen window cannot call accounting channels even for an admin', async () => {
    const { d, reg } = mk();
    const r = await dispatch(reg, 'journal:list', {}, user('admin', d), { window: 'kitchen', webContentsId: 9 });
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.code).toBe('LEDGER_FORBIDDEN');
  });
  it('cashier role cannot reach the ledger or sync; waiter reaches only restaurant channels', async () => {
    const { d, s, reg } = mk();
    for (const ch of ['journal:list', 'sync:status', 'payroll:runs', 'users:list']) { const r = await dispatch(reg, ch, {}, user('cashier', d)); expect(r.ok).toBe(false); }
    const off = await dispatch(reg, 'restaurant:openCheck', { channel: 'takeaway' }, user('waiter', d), { window: 'restaurant', webContentsId: 3 });
    expect(off.ok).toBe(false);                                   // the restaurant module is not enabled yet
    withScope(d.sc, () => s.plugins.enable('restaurant', 'test'));
    const ok = await dispatch(reg, 'restaurant:openCheck', { channel: 'takeaway' }, user('waiter', d), { window: 'restaurant', webContentsId: 3 });
    expect(ok.ok).toBe(true);
    const kds = await dispatch(reg, 'kds:list', {}, user('kitchen', d), { window: 'kitchen', webContentsId: 4 }); expect(kds.ok && (kds.data as unknown[]).length).toBe(0);
  });
});
