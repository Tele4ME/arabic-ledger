import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { ulid } from './ids';
import { currentScope } from './scope';
import { Hlc } from '../sync/hlc';
import { applyKey, encryptInPlace, isPlaintextSqlite } from './cipher';
import { LedgerError } from '../services/errors';

export type DB = Database.Database;

/** Module-level so SQL `DEFAULT (hlc_now())` and the SyncService share ONE clock per process. */
let clock: Hlc | null = null;
let applying = 0;
export const getClock = () => clock;
let flushHlc: () => void = () => {};
/** Writes the pending HLC stamp now (call before closing the connection). */
export const flushClock = () => flushHlc();
/** SyncService wraps remote-apply in this so capture triggers stay silent (no echo back to the sender). */
export function whileApplying<T>(fn: () => T): T { applying++; try { return fn(); } finally { applying--; } }

/** SQL functions used by migrations 006+: ids, HLC stamps, scope defaults. Call on EVERY connection before migrating. */
/**
 * Statements are prepared once per SQL text and reused. Statements on tables with triggers carry their compiled trigger programs
 * (~100 KB native memory each); preparing one per call made a busy process grow without bound (step 0.25 benchmark).
 * Safe because no code path changes a statement's mode (pluck/raw/bind) and iterate() is never nested on the same SQL.
 */
export function cacheStatements(db: DB, max = 3000): void {
  const raw = db.prepare.bind(db) as (sql: string) => unknown; const cache = new Map<string, unknown>();
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    let st = cache.get(sql);
    if (!st) { if (cache.size >= max) cache.clear(); st = raw(sql); cache.set(sql, st); }
    return st;
  };
}

export function registerSqlFunctions(db: DB, deviceId: string): Hlc {
  cacheStatements(db);
  // hlc_now() runs INSIDE a statement (SQL DEFAULT). The real SQLite engine forbids preparing/running another statement on the same
  // connection at that moment ("connection is busy executing a query"), so the stamp is persisted AFTER the running statement: coalesced
  // and written in a microtask (and on flushClock). Losing the last stamp in a crash is harmless: the wall clock re-seeds it on restart.
  let dirty: string | null = null, scheduled = false;
  const write = () => {
    scheduled = false;
    const v = dirty; dirty = null;
    if (v === null || !db.open) return;
    try { db.prepare(`INSERT INTO sync_state(key,value) VALUES('hlc_last',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(v); }
    catch { /* connection busy or closed: the next stamp persists a newer value */ }
  };
  flushHlc = write;
  const clk = new Hlc(deviceId, {
    load: () => (db.prepare(`SELECT value FROM sync_state WHERE key='hlc_last'`).get() as { value: string } | undefined)?.value ?? null,
    save: (v) => { dirty = v; if (!scheduled) { scheduled = true; queueMicrotask(write); } }
  });
  db.function('ulid', { deterministic: false }, () => ulid());
  clock = clk;
  db.function('hlc_now', { deterministic: false }, () => clk.now());
  db.function('current_company', { deterministic: false }, () => currentScope().companyId);
  db.function('current_branch', { deterministic: false }, () => currentScope().branchId);
  db.function('current_terminal', { deterministic: false }, () => currentScope().terminalId);
  db.function('sync_applying', { deterministic: false }, () => (applying > 0 ? 1 : 0));
  return clk;
}

/**
 * Opens (and migrates) the local ledger database.
 * With `opts.key` the file is encrypted at rest (SQLCipher-4 format via better-sqlite3-multiple-ciphers): a legacy plaintext
 * database is encrypted in place on first open; a wrong key or a missing cipher engine is a hard error — never a silent plaintext fallback.
 */
export function openDatabase(file: string, migrationsDir: string, opts: { key?: Buffer; preMigrationDir?: string } = {}): DB {
  if (opts.key && isPlaintextSqlite(file)) encryptInPlace(file, opts.key);
  const db = new Database(file);
  if (opts.key) applyKey(db, opts.key);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // sync_state doesn't exist before 006; the clock must still work while 006 runs → bootstrap it first.
  db.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const row = db.prepare(`SELECT value FROM sync_state WHERE key='device_id'`).get() as { value: string } | undefined;
  const deviceId = row?.value ?? ulid();
  if (!row) db.prepare(`INSERT INTO sync_state(key,value) VALUES('device_id',?)`).run(deviceId);
  registerSqlFunctions(db, deviceId);
  preMigrate = opts.preMigrationDir ? (pending, scope) => {
    try { snapshotBeforeMigration(db, file, opts.preMigrationDir!, `${scope.replace(/\s+/g, '-')}-${pending[0]?.slice(0, 3) ?? ''}`); }
    catch (e) { throw new LedgerError('LEDGER_UNKNOWN', `The automatic backup before updating the database failed, so nothing was changed: ${(e as Error).message}`); }
  } : null;
  try { runMigrations(db, migrationsDir); } catch (e) { db.close(); throw e; }
  return db;
}

/** Core migrations written before step 0.4 (manufacturing / restaurant were core, 009 was a stopgap). A database that has them was created by a development build. */
const LEGACY_PRE_PLUGIN = ['007_manufacturing.sql', '008_restaurant.sql', '009_kitchen_tickets_stopgap.sql'];

/** Runs BEFORE the first pending migration of an existing schema (core or plugin). If it throws, nothing is migrated. Set by openDatabase. */
type PreMigrate = (pending: string[], scope: string) => void;
let preMigrate: PreMigrate | null = null;

/** Snapshot of the live file taken just before a schema upgrade, so a failed or unwanted upgrade is always reversible. Keeps the newest `keep`. */
export function snapshotBeforeMigration(db: DB, file: string, dir: string, label: string, keep = 5): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const dest = path.join(dir, `premigrate-${stamp}-${label.replace(/[^A-Za-z0-9_.-]/g, '_')}.db`);
  db.pragma('wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(file, dest);
  const old = fs.readdirSync(dir).filter((f) => /^premigrate-.*\.db$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
  return dest;
}

interface Tracker { done(): Set<string>; record(name: string): void }
/** The one migration engine: core migrations and plugin migrations differ only in where "already applied" is remembered. */
function applyFiles(db: DB, dir: string, t: Tracker, scope = 'core'): string[] {
  const done = t.done();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();   // sub-folders (migrations/plugins/…) are not core migrations
  // A database that already contains migrations this program does not know was written by a NEWER version: opening it with older code could corrupt it.
  const unknown = [...done].filter((n) => !files.includes(n)).sort();
  if (unknown.length) throw new LedgerError('LEDGER_DB_NEWER', `This database was created by a newer version of Arabic Ledger (${scope}: ${unknown.slice(0, 3).join(', ')}${unknown.length > 3 ? ', …' : ''}). Install the newer version; this one will not open it.`);
  const pending = files.filter((f) => !done.has(f));
  if (pending.length && done.size > 0 && preMigrate) preMigrate(pending, scope);
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    const rebuild = /^--\s*@migrate:rebuild/m.test(sql.split('\n', 1)[0] ?? '');
    // SQLite ignores PRAGMA foreign_keys inside a transaction, so table-rebuild migrations switch it off first
    // and verify with foreign_key_check before committing (official "12-step" ALTER procedure).
    if (rebuild) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(sql);
        if (rebuild) {
          const bad = db.pragma('foreign_key_check') as unknown[];
          if (bad.length) throw new Error(`Migration ${f} left ${bad.length} dangling foreign key(s): ${JSON.stringify(bad.slice(0, 3))}`);
        }
        t.record(f);
      })();
    } finally { if (rebuild) db.pragma('foreign_keys = ON'); }
    applied.push(f);
  }
  return applied;
}

export function runMigrations(db: DB, dir: string): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  const old = db.prepare('SELECT name FROM schema_migrations').all().map((r) => (r as { name: string }).name).filter((n) => LEGACY_PRE_PLUGIN.includes(n));
  if (old.length) {
    throw new Error(`This database was created by a development build from before the plugin split (it contains ${old.join(', ')}). `
      + 'Manufacturing and restaurant are plugins now with a different schema history. Delete ledger.db (and ledger.key.json) from the app data folder to start fresh; '
      + 'nothing is deleted automatically.');
  }
  return applyFiles(db, dir, {
    done: () => new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => (r as { name: string }).name)),
    record: (n) => { db.prepare('INSERT INTO schema_migrations(name) VALUES (?)').run(n); }
  });
}

/** Applies the schema of ONE plugin (migrations/plugins/<id>/*.sql), remembered per plugin in plugin_migrations (created by core migration 007). */
export function runPluginMigrations(db: DB, pluginId: string, dir: string): string[] {
  return applyFiles(db, dir, {
    done: () => new Set(db.prepare('SELECT name FROM plugin_migrations WHERE plugin_id = ?').all(pluginId).map((r) => (r as { name: string }).name)),
    record: (n) => { db.prepare('INSERT INTO plugin_migrations(plugin_id, name) VALUES (?, ?)').run(pluginId, n); }
  }, `plugin ${pluginId}`);
}
