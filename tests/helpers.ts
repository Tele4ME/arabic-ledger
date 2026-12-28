import Database from 'better-sqlite3';
import path from 'node:path';
import { registerSqlFunctions, runMigrations, type DB } from '../src/main/db';
import { setFallbackScope } from '../src/main/db/scope';
import { createServices } from '../src/main/services';

export function setup() {
  const db: DB = new Database(process.env.TEST_DB_FILE ?? ':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  registerSqlFunctions(db, 'TESTDEV');
  runMigrations(db, path.join(__dirname, '../migrations'));
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c, branches b, terminals t LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  setFallbackScope(sc);                       // single-company legacy mode for service-level tests
  db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date) VALUES ('2026','2026-01-01','2026-12-31')`).run();
  const s = createServices(db, { deviceId: 'TESTDEV' });
  const acct = (code: string) => (db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
  /** debit − credit of all posted lines on an account (cumulative). */
  const bal = (code: string) => (db.prepare(
    `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor),0) AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted' WHERE l.account_id = ?`
  ).get(acct(code)) as { b: number }).b;
  const code = (fn: () => unknown): string => {
    try { fn(); return 'NO_ERROR'; } catch (e) { const c = (e as { code?: string }).code; return c && c.startsWith('LEDGER_') ? c : (e as Error).message; }
  };
  return { db, s, acct, bal, code, scope: sc };
}
