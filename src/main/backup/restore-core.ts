import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { DB } from '../db';
import { flushClock } from '../db';
import { applyKey, encryptInPlace, isPlaintextSqlite, rekeyFile } from '../db/cipher';
import { KeyStore } from '../db/keystore';
import { AuditService } from '../services/audit.service';
import { decryptFile } from '../services/backup.service';
import { LedgerError } from '../services/errors';

/** Name of the key-slot copy (no OS slot) that is written next to every backup, so a backup is recoverable on ANOTHER computer with the recovery code. */
export const PORTABLE_KEYFILE = 'ledger.keyfile.portable.json';

export interface BackupInfo {
  fileName: string; sizeBytes: number; fileDate: string;
  company: string; lastActivityAt: string | null; lastEntryDate: string | null;
  entries: number; accounts: number; migrations: number; auditEntries: number; auditValid: boolean;
  protection: 'plain' | 'this-computer' | 'recovered-key';
}
export interface Candidate { file: string; key?: Buffer; temp?: string; info: BackupInfo }
export interface OpenOpts { password?: string; recoveryCode?: string; passphrase?: string; dek?: Buffer; knownMigrations?: string[] }

const noOs = { available: () => false, encrypt: () => { throw new Error('no os'); }, decrypt: () => { throw new Error('no os'); } };
const one = <T>(db: InstanceType<typeof Database>, sql: string): T | undefined => db.prepare(sql).get() as T | undefined;

/** Opens a backup file read-only, whatever protected it, and describes it. Throws LedgerError with a message a person can act on. */
export async function openCandidate(src: string, o: OpenOpts): Promise<Candidate> {
  if (!fs.existsSync(src)) throw new LedgerError('LEDGER_NOT_FOUND', 'The backup file was not found (is the drive connected?)');
  let file = src, temp: string | undefined, key: Buffer | undefined, protection: BackupInfo['protection'] = 'plain';
  const cleanup = () => { if (temp) fs.rmSync(temp, { force: true }); };
  try {
    if (src.endsWith('.enc')) {
      if (!o.password) throw new LedgerError('LEDGER_AUTH_FAILED', 'This backup is password-protected: enter its password.');
      temp = path.join(os.tmpdir(), `ledger-restore-${process.pid}-${Date.now()}.db`);
      await decryptFile(src, temp, o.password);
      file = temp;
    }
    if (!isPlaintextSqlite(file)) {
      // protected by a database key: this computer's key, or (backup from another computer) the portable key file + recovery code / passphrase
      const attempts: Buffer[] = [];
      if (o.dek) attempts.push(o.dek);
      const portable = path.join(path.dirname(src), PORTABLE_KEYFILE);
      if ((o.recoveryCode || o.passphrase) && fs.existsSync(portable)) {
        try { attempts.push(new KeyStore(portable, noOs).unlock({ recoveryCode: o.recoveryCode, passphrase: o.passphrase })); }
        catch (e) { throw e instanceof LedgerError ? e : new LedgerError('LEDGER_AUTH_FAILED', 'Wrong recovery code or passphrase'); }
      }
      for (const k of attempts) {
        const t = new Database(file, { readonly: true });
        try { applyKey(t, k); t.prepare('SELECT count(*) FROM sqlite_master').get(); key = k; break; } catch { /* try next */ } finally { t.close(); }
      }
      if (!key) throw new LedgerError('LEDGER_AUTH_FAILED', fs.existsSync(portable)
        ? 'This backup was made on another computer. Enter that computer\'s recovery code (or passphrase) to open it.'
        : `This backup was made on another computer and is protected by its key. Put ${PORTABLE_KEYFILE} from the backup folder next to it and enter the recovery code, or use a password-protected backup.`);
      protection = o.dek && key.equals(o.dek) ? 'this-computer' : 'recovered-key';
    }
    const db = new Database(file, { readonly: true });
    try {
      if (key) applyKey(db, key);
      const ic = db.pragma('integrity_check') as { integrity_check: string }[];
      if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok') throw new LedgerError('LEDGER_INVALID_INPUT', 'The backup is damaged (integrity check failed).');
      const migs = (db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((m) => m.name);
      if (!migs.length) throw new LedgerError('LEDGER_INVALID_INPUT', 'This file is not an Arabic Ledger database.');
      const unknown = o.knownMigrations ? migs.filter((m) => !o.knownMigrations!.includes(m)) : [];
      if (unknown.length) throw new LedgerError('LEDGER_DB_NEWER', `This backup was made by a newer version of Arabic Ledger (${unknown[0]}). Update the program first.`);
      const audit = new AuditService(db as unknown as DB);
      const av = audit.verifyChain();
      const st = fs.statSync(src);
      const info: BackupInfo = {
        fileName: path.basename(src), sizeBytes: st.size, fileDate: st.mtime.toISOString(),
        company: one<{ value: string }>(db, `SELECT value FROM company_settings WHERE key='company_name' ORDER BY company_id LIMIT 1`)?.value ?? '',
        lastActivityAt: one<{ ts: string }>(db, 'SELECT ts FROM audit_log ORDER BY id DESC LIMIT 1')?.ts ?? null,
        lastEntryDate: one<{ d: string | null }>(db, `SELECT max(entry_date) AS d FROM journal_entries WHERE status='posted'`)?.d ?? null,
        entries: one<{ n: number }>(db, `SELECT count(*) AS n FROM journal_entries WHERE status='posted'`)?.n ?? 0,
        accounts: one<{ n: number }>(db, 'SELECT count(*) AS n FROM accounts')?.n ?? 0,
        migrations: migs.length, auditEntries: one<{ n: number }>(db, 'SELECT count(*) AS n FROM audit_log')?.n ?? 0, auditValid: av.valid, protection
      };
      return { file, key, temp, info };
    } finally { db.close(); }
  } catch (e) { cleanup(); throw e; }
}

/** Settings rows that describe THIS computer, not the company: they survive a restore (terminal identity, backup target, printers). */
const KEEP_SETTINGS = `key IN ('terminal_id','backup_dir','backup_keep','backup_auto','last_backup_at','last_backup_error') OR key LIKE 'hardware:%'`;

/**
 * The swap itself. Closes the live handle, keeps a safety copy of the current file, installs the candidate (re-keyed to THIS computer's key),
 * restores this computer's identity, and verifies the result. If anything after the swap fails the safety copy is put back.
 * Returns the safety copy's path. The caller relaunches the program.
 */
export function applyRestore(db: DB, dbFile: string, cand: Candidate, dek?: Buffer): { safetyCopy: string } {
  const identity = db.prepare(`SELECT key, value FROM sync_state WHERE key IN ('device_id','hlc_last')`).all() as { key: string; value: string }[];
  let keep: { key: string; value: string }[] = [];
  try { keep = db.prepare(`SELECT key, value FROM settings WHERE ${KEEP_SETTINGS}`).all() as { key: string; value: string }[]; } catch { /* very old schema */ }
  flushClock();
  db.close();
  const safety = `${dbFile}.pre-restore-${Date.now()}`;
  fs.copyFileSync(dbFile, safety);
  const wipe = () => { for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true }); };
  try {
    wipe();
    fs.copyFileSync(cand.file, dbFile);
    if (dek) {
      if (isPlaintextSqlite(dbFile)) encryptInPlace(dbFile, dek, { safetyCopy: false });
      else if (cand.key && !cand.key.equals(dek)) rekeyFile(dbFile, cand.key, dek);
    }
    const r = new Database(dbFile);
    try {
      if (dek) applyKey(r, dek);
      const ic = r.pragma('integrity_check') as { integrity_check: string }[];
      if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok') throw new LedgerError('LEDGER_UNKNOWN', 'The restored database failed its integrity check');
      r.exec(`CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      r.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      for (const k of identity) r.prepare(`INSERT INTO sync_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(k.key, k.value);
      for (const k of keep) r.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(k.key, k.value);
      try { r.prepare(`UPDATE sync_outbox SET state='dead', last_error='restored from backup' WHERE state IN ('capture','pending')`).run(); } catch { /* pre-006 backup: no sync tables */ }
    } finally { r.close(); }
  } catch (e) {
    wipe(); fs.copyFileSync(safety, dbFile);                      // put the old data back: a failed restore must never leave the company without a database
    throw e;
  }
  return { safetyCopy: safety };
}
