import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase, snapshotBeforeMigration } from '../src/main/db';
import { KeyStore, type Wrapper } from '../src/main/db/keystore';
import { isPlaintextSqlite } from '../src/main/db/cipher';
import { setFallbackScope } from '../src/main/db/scope';
import { createServices } from '../src/main/services';
import { checkBackupTarget } from '../src/main/backup/target';
import { applyRestore, openCandidate, PORTABLE_KEYFILE } from '../src/main/backup/restore-core';
import { LedgerError } from '../src/main/services/errors';

/** Step 0.9 — backup → wipe → restore on a SECOND machine; the data and the audit hash chain must verify. All on real encrypted files. */
const MIGRATIONS = path.join(__dirname, '../migrations');
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-bk-')); });
const osWrap: Wrapper = { available: () => true, encrypt: (v) => Buffer.from(v).toString('base64'), decrypt: (b) => Buffer.from(b, 'base64').toString() };

function machine(name: string) {
  const dir = path.join(root, name); fs.mkdirSync(dir);
  const ks = new KeyStore(path.join(dir, 'ledger.key.json'), osWrap);
  const dek = ks.create();
  const file = path.join(dir, 'ledger.db');
  const db = openDatabase(file, MIGRATIONS, { key: dek });
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c, branches b, terminals t LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  setFallbackScope(sc);
  if (!db.prepare('SELECT 1 FROM fiscal_years').get()) db.prepare(`INSERT INTO fiscal_years(name,start_date,end_date) VALUES ('2026','2026-01-01','2026-12-31')`).run();
  const s = createServices(db, { dek, deviceId: name, appRoot: path.join(__dirname, '..') });
  return { dir, ks, dek, file, db, s, sc };
}
const post = (m: ReturnType<typeof machine>, amount: number, d = '2026-03-01') => {
  const id = (c: string) => (m.db.prepare('SELECT id FROM accounts WHERE code=?').get(c) as { id: number }).id;
  m.s.journal.postNow({ date: d, description: `sale ${amount}`, lines: [{ accountId: id('1101'), debitMinor: amount, creditMinor: 0 }, { accountId: id('4101'), debitMinor: 0, creditMinor: amount }] });
};

describe('backup target check (USB present?)', () => {
  it('Windows: a missing drive letter is reported before anything is created', () => {
    const r = checkBackupTarget('Q:\\Backups\\Ledger', 'win32', 'C:');
    expect(r.ok).toBe(false); expect(r.problem).toBe('drive_missing'); expect(r.removable).toBe(true);
  });
  it('POSIX: an unplugged /Volumes or /media drive does not get a folder created on the system disk', () => {
    for (const p of ['/Volumes/NO_SUCH_USB/Backups', '/media/someone/NO_SUCH_USB/b', '/run/media/x/NO_SUCH/b']) {
      const r = checkBackupTarget(p, 'linux');
      expect(r.problem, p).toBe('drive_missing');
    }
    expect(fs.existsSync('/Volumes/NO_SUCH_USB')).toBe(false);
  });
  it('accepts a writable folder, creates it, and reports an empty setting and an unwritable folder', () => {
    const d = path.join(root, 'ok', 'b');
    expect(checkBackupTarget(d).ok).toBe(true); expect(fs.existsSync(d)).toBe(true);
    expect(checkBackupTarget('  ').problem).toBe('empty');
    const file = path.join(root, 'afile'); fs.writeFileSync(file, 'x');
    expect(checkBackupTarget(path.join(file, 'sub')).problem).toBe('not_writable');
  });
});

describe('backup status, retention and the 7-day reminder', () => {
  it('remembers the last backup, prunes to the setting and flags overdue after 7 days', async () => {
    const m = machine('A'); const dir = path.join(root, 'bk');
    expect(m.s.backup.status(dir).overdue).toBe(true);                         // never backed up
    for (let i = 0; i < 3; i++) { post(m, 100 + i); await m.s.backup.runChecked(dir, 2); await new Promise((r) => setTimeout(r, 1100)); }
    expect(m.s.backup.list(dir)).toHaveLength(2);
    const st = m.s.backup.status(dir);
    expect(st.overdue).toBe(false); expect(st.daysSince).toBe(0); expect(st.lastError).toBeNull();
    expect(m.s.backup.status(dir, Date.now() + 6 * 86_400_000).overdue).toBe(false);
    expect(m.s.backup.status(dir, Date.now() + 7 * 86_400_000).overdue).toBe(true);
    m.db.close();
  }, 30_000);

  it('a missing drive is a reported problem, not a crash, and it is remembered for the banner', async () => {
    const m = machine('A');
    const r = await m.s.backup.runChecked('Z:\\nope'.replace(/^/, process.platform === 'win32' ? '' : '/Volumes/NO_SUCH/'), 7);
    expect(r.ok).toBe(false);
    expect(m.s.backup.status('/Volumes/NO_SUCH/x').lastError).toMatch(/not connected/);
    m.db.close();
  });
});

describe('restore wizard core', () => {
  it('backup → wipe → restore on a SECOND machine with a password-protected backup: data and audit chain intact', async () => {
    const A = machine('A');
    post(A, 12_500); post(A, 7_500, '2026-03-05');
    A.s.audit.append('tester', 'custom.event', 'x', '1', { n: 1 });
    const before = A.s.audit.verifyChain(); expect(before.valid).toBe(true);
    const dir = path.join(root, 'usb');
    const r = await A.s.backup.runChecked(dir, 7, 'portable password 1'); expect(r.ok, JSON.stringify(r)).toBe(true);
    const backupFile = (r as { path: string }).path; expect(backupFile.endsWith('.db.enc')).toBe(true);
    const entriesA = (A.db.prepare(`SELECT count(*) AS n FROM journal_entries`).get() as { n: number }).n;
    A.db.close(); fs.rmSync(A.dir, { recursive: true, force: true });             // "wipe": machine A is gone

    const B = machine('B');                                                          // a different computer, different database key
    expect(B.dek.equals(A.dek)).toBe(false);
    const known = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
    await expect(openCandidate(backupFile, { dek: B.dek, knownMigrations: known })).rejects.toThrow(/password/);
    await expect(openCandidate(backupFile, { password: 'wrong password!', dek: B.dek, knownMigrations: known })).rejects.toThrow(/Wrong password/);
    const cand = await openCandidate(backupFile, { password: 'portable password 1', dek: B.dek, knownMigrations: known });
    expect(cand.info.entries).toBe(2); expect(entriesA).toBeGreaterThanOrEqual(2);
    expect(cand.info.auditValid).toBe(true); expect(cand.info.lastEntryDate).toBe('2026-03-05'); expect(cand.info.sizeBytes).toBeGreaterThan(0);
    const bTerminal = B.db.prepare(`SELECT value FROM sync_state WHERE key='device_id'`).get() as { value: string };
    applyRestore(B.db, B.file, cand, B.dek); if (cand.temp) fs.rmSync(cand.temp, { force: true });

    const db2 = openDatabase(B.file, MIGRATIONS, { key: B.dek });                      // the restored file opens with B's key, not A's
    expect(isPlaintextSqlite(B.file)).toBe(false);
    const total = (db2.prepare(`SELECT COALESCE(SUM(l.credit_minor),0) AS c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.status='posted'`).get() as { c: number }).c;
    expect(total).toBe(20_000);
    const s2 = createServices(db2, { dek: B.dek, appRoot: path.join(__dirname, '..') });
    expect(s2.audit.verifyChain().valid).toBe(true);
    expect((db2.prepare(`SELECT value FROM sync_state WHERE key='device_id'`).get() as { value: string }).value).toBe(bTerminal.value);   // B keeps ITS OWN identity
    expect(fs.readdirSync(B.dir).some((f) => f.includes('.pre-restore-'))).toBe(true);                                                   // safety copy of B's previous data
    db2.close();
  }, 60_000);

  it('a key-protected backup from another computer opens with the portable key file + recovery code, and is re-keyed to this computer', async () => {
    const A = machine('A'); post(A, 5_000);
    const code = A.ks.createRecoveryCode(A.dek);
    const dir = path.join(root, 'usb'); const r = await A.s.backup.runChecked(dir, 7); expect(r.ok).toBe(true);
    A.ks.exportPortable(path.join(dir, PORTABLE_KEYFILE));
    const file = (r as { path: string }).path;
    A.db.close();
    const B = machine('B');
    const known = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
    await expect(openCandidate(file, { dek: B.dek, knownMigrations: known })).rejects.toThrow(/another computer/);
    await expect(openCandidate(file, { dek: B.dek, recoveryCode: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', knownMigrations: known })).rejects.toThrow(LedgerError);
    const cand = await openCandidate(file, { dek: B.dek, recoveryCode: code, knownMigrations: known });
    expect(cand.info.protection).toBe('recovered-key');
    applyRestore(B.db, B.file, cand, B.dek);
    const db2 = openDatabase(B.file, MIGRATIONS, { key: B.dek });
    expect((db2.prepare(`SELECT count(*) AS n FROM journal_entries`).get() as { n: number }).n).toBeGreaterThan(0);
    expect(() => new Database(B.file, { readonly: true }).prepare('select 1 from sqlite_master').get()).toThrow();                    // still encrypted at rest
    db2.close();
  }, 60_000);

  it('refuses a backup from a newer version, a non-ledger file and a corrupted file — and a failed swap puts the old data back', async () => {
    const B = machine('B'); post(B, 1_000);
    const known = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
    const junk = path.join(root, 'junk.db'); fs.writeFileSync(junk, 'not a database at all, just text'.repeat(40));
    await expect(openCandidate(junk, { dek: B.dek, knownMigrations: known })).rejects.toThrow();
    await expect(openCandidate(path.join(root, 'missing.db'), { dek: B.dek })).rejects.toThrow(/not found/);
    // "newer": the same file judged by an older app that knows fewer migrations
    const snap = path.join(root, 'snap.db'); B.s.backup.create(snap);
    await expect(openCandidate(snap, { dek: B.dek, knownMigrations: known.slice(0, 3) })).rejects.toThrow(/newer version/);
    // failed swap → rollback
    const cand = await openCandidate(snap, { dek: B.dek, knownMigrations: known });
    const bad = { ...cand, key: Buffer.alloc(32, 9), file: junk };                         // candidate that cannot be installed
    expect(() => applyRestore(B.db, B.file, bad, B.dek)).toThrow();
    const again = openDatabase(B.file, MIGRATIONS, { key: B.dek });
    expect((again.prepare(`SELECT count(*) AS n FROM journal_entries`).get() as { n: number }).n).toBeGreaterThan(0);
    again.close();
  }, 60_000);
});

describe('automatic backup before migrations, and refusing a newer database (also step 0.11)', () => {
  it('snapshots the file before a pending migration runs and keeps only the newest few', () => {
    const dir = path.join(root, 'live'); fs.mkdirSync(dir);
    const file = path.join(dir, 'ledger.db'); const pre = path.join(dir, 'pre');
    const migs = path.join(root, 'migs'); fs.cpSync(MIGRATIONS, migs, { recursive: true });
    const key = Buffer.alloc(32, 4);
    openDatabase(file, migs, { key, preMigrationDir: pre }).close();
    expect(fs.existsSync(pre)).toBe(false);                                                  // a fresh database has nothing to protect
    fs.writeFileSync(path.join(migs, '099_test_upgrade.sql'), `CREATE TABLE upgrade_probe (id INTEGER PRIMARY KEY);`);
    const db = openDatabase(file, migs, { key, preMigrationDir: pre });
    const snaps = fs.readdirSync(pre);
    expect(snaps).toHaveLength(1); expect(snaps[0]).toMatch(/^premigrate-\d{8}-\d{6}-core-099\.db$/);
    expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE name='upgrade_probe'`).get()).toBeTruthy();
    // the snapshot is the OLD schema, still encrypted, and opens with the same key
    const old = new Database(path.join(pre, snaps[0]!)); old.pragma(`cipher='sqlcipher'`); old.pragma(`hexkey='${key.toString('hex')}'`);
    expect(old.prepare(`SELECT 1 FROM sqlite_master WHERE name='upgrade_probe'`).get()).toBeUndefined(); old.close();
    for (let i = 0; i < 6; i++) { snapshotBeforeMigration(db, file, pre, `x${i}`, 3); }
    expect(fs.readdirSync(pre).length).toBeLessThanOrEqual(3);
    db.close();
  });

  it('a failed pre-migration backup stops the migration (nothing is changed)', () => {
    const dir = path.join(root, 'live2'); fs.mkdirSync(dir);
    const file = path.join(dir, 'ledger.db'); const migs = path.join(root, 'migs2'); fs.cpSync(MIGRATIONS, migs, { recursive: true });
    const key = Buffer.alloc(32, 5);
    openDatabase(file, migs, { key }).close();
    fs.writeFileSync(path.join(migs, '099_x.sql'), `CREATE TABLE should_not_exist (id INTEGER);`);
    const blocker = path.join(dir, 'blocked'); fs.writeFileSync(blocker, 'file where a folder is needed');
    expect(() => openDatabase(file, migs, { key, preMigrationDir: path.join(blocker, 'sub') })).toThrow(/nothing was changed/);
    const db = openDatabase(file, MIGRATIONS, { key });
    expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE name='should_not_exist'`).get()).toBeUndefined(); db.close();
  });

  it('an app refuses to open a database that contains migrations it does not know (LEDGER_DB_NEWER)', () => {
    const dir = path.join(root, 'live3'); fs.mkdirSync(dir);
    const file = path.join(dir, 'ledger.db'); const key = Buffer.alloc(32, 6);
    const newer = path.join(root, 'migs3'); fs.cpSync(MIGRATIONS, newer, { recursive: true });
    fs.writeFileSync(path.join(newer, '050_future.sql'), `CREATE TABLE future_feature (id INTEGER);`);
    openDatabase(file, newer, { key }).close();
    try { openDatabase(file, MIGRATIONS, { key }); expect.unreachable(); }
    catch (e) { expect((e as LedgerError).code).toBe('LEDGER_DB_NEWER'); expect((e as Error).message).toMatch(/newer version/); }
    // the data was not touched: the newer app still opens it
    openDatabase(file, newer, { key }).close();
  });
});
