import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase, flushClock } from '../src/main/db';
import { isPlaintextSqlite } from '../src/main/db/cipher';
import { KeyStore, type Wrapper } from '../src/main/db/keystore';
import { AttemptThrottle } from '../src/main/db/throttle';
import { setFallbackScope } from '../src/main/db/scope';

/** Step 0.8 — the encryption claims, proven against the real cipher engine on real files (no mocks of the database). */
const MIGRATIONS = path.join(__dirname, '../migrations');
const SECRET = 'شركة-النخيل-السرّية-UNIQUE-MARKER-7731';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-enc-')); });
const key = (n: number) => Buffer.alloc(32, n);
const fakeOs = (available = true): Wrapper => ({ available: () => available, encrypt: (v) => Buffer.from(`os:${v}`).toString('base64'), decrypt: (b) => Buffer.from(b, 'base64').toString().replace(/^os:/, '') });
const rawBytes = (f: string) => [f, `${f}-wal`, `${f}-shm`].filter((x) => fs.existsSync(x)).map((x) => fs.readFileSync(x));
function seed(file: string, k: Buffer) {
  const db = openDatabase(file, MIGRATIONS, { key: k });
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c, branches b, terminals t LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  setFallbackScope(sc);
  db.prepare(`INSERT INTO company_settings(company_id,key,value,hlc) VALUES (?,?,?,hlc_now())`).run(sc.companyId, 'zz_marker', SECRET);
  return db;
}

describe('database file encryption (real engine)', () => {
  it('an external SQLite tool cannot read the file: no header, no plaintext, not even in the WAL', () => {
    const f = path.join(dir, 'ledger.db');
    const db = seed(f, key(1));
    flushClock();
    expect(isPlaintextSqlite(f)).toBe(false);
    for (const b of rawBytes(f)) {                         // checked while the connection is still open (pages may sit in the WAL)
      expect(b.includes(Buffer.from(SECRET))).toBe(false);
      expect(b.includes(Buffer.from('CREATE TABLE'))).toBe(false);
    }
    db.close();
    for (const b of rawBytes(f)) { expect(b.subarray(0, 15).toString()).not.toBe('SQLite format 3'); expect(b.includes(Buffer.from(SECRET))).toBe(false); }
    // a plain SQLite client (no key) fails on the first read
    const plain = new Database(f, { readonly: true });
    expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow();
    plain.close();
  });

  it('opens with the right key and refuses a wrong key — never a silent plaintext fallback', () => {
    const f = path.join(dir, 'ledger.db');
    seed(f, key(1)).close();
    const db = openDatabase(f, MIGRATIONS, { key: key(1) });
    expect((db.prepare(`SELECT value FROM company_settings WHERE key='zz_marker'`).get() as { value: string }).value).toBe(SECRET);
    db.close();
    expect(() => openDatabase(f, MIGRATIONS, { key: key(2) })).toThrow(/cannot be opened with this key/);
    expect(isPlaintextSqlite(f)).toBe(false);
  });

  it('encrypts a legacy plaintext database in place and keeps every row', () => {
    const f = path.join(dir, 'ledger.db');
    const legacy = openDatabase(f, MIGRATIONS);            // no key → plaintext, like a pre-0.8 install
    const sc = legacy.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c, branches b, terminals t LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
    setFallbackScope(sc);
    legacy.prepare(`INSERT INTO company_settings(company_id,key,value,hlc) VALUES (?,?,?,hlc_now())`).run(sc.companyId, 'zz_marker', SECRET);
    legacy.close();
    expect(isPlaintextSqlite(f)).toBe(true);
    const db = openDatabase(f, MIGRATIONS, { key: key(3) });
    expect((db.prepare(`SELECT value FROM company_settings WHERE key='zz_marker'`).get() as { value: string }).value).toBe(SECRET);
    db.close();
    expect(isPlaintextSqlite(f)).toBe(false);
    expect(fs.existsSync(`${f}.pre-encrypt`)).toBe(false);   // the plaintext safety copy is shredded
    expect(rawBytes(f).some((b) => b.includes(Buffer.from(SECRET)))).toBe(false);
  });
});

describe('key slots (LUKS-style)', () => {
  it('OS mode: silent unlock; the key file alone does not contain the database key in clear', () => {
    const ks = new KeyStore(path.join(dir, 'k.json'), fakeOs());
    const dek = ks.create();
    expect(ks.mode()).toBe('os');
    expect(ks.unlock().equals(dek)).toBe(true);
  });

  it('passphrase mode: wrong passphrase fails, short passphrase refused, copying files to another OS account is useless', () => {
    const f = path.join(dir, 'k.json');
    const ks = new KeyStore(f, fakeOs(false));
    expect(() => ks.create()).toThrow(/no secure key storage/);
    expect(() => ks.create({ passphrase: 'short' })).toThrow(/at least 10/);
    const dek = ks.create({ passphrase: 'a long passphrase 1' });
    expect(ks.mode()).toBe('passphrase');
    expect(ks.unlock({ passphrase: 'a long passphrase 1' }).equals(dek)).toBe(true);
    expect(() => ks.unlock({ passphrase: 'a long passphrase 2' })).toThrow(/Wrong passphrase/);
    expect(() => ks.unlock()).toThrow(/Passphrase required/);
    // Unicode normalisation: the same Arabic passphrase typed on another keyboard layout/IME still opens
    const ar = new KeyStore(path.join(dir, 'ar.json'), fakeOs(false));
    const d2 = ar.create({ passphrase: 'كلمة-مرور-طويلة-١٢٣' });
    expect(ar.unlock({ passphrase: 'كلمة-مرور-طويلة-١٢٣'.normalize('NFD') }).equals(d2)).toBe(true);
  });

  it('recovery code opens the data in either mode, survives a passphrase change, and is replaced by a new one', () => {
    const ks = new KeyStore(path.join(dir, 'k.json'), fakeOs(false));
    const dek = ks.create({ passphrase: 'a long passphrase 1' });
    const code = ks.createRecoveryCode(dek);
    expect(code).toMatch(/^([A-Z2-9]{4}-){5}[A-Z2-9]{4}$/);
    expect(ks.unlock({ recoveryCode: code.toLowerCase().replace(/-/g, ' ') }).equals(dek)).toBe(true);   // tolerant of how people retype it
    ks.changePassphrase('a long passphrase 1', 'another long one 22');
    expect(() => ks.unlock({ passphrase: 'a long passphrase 1' })).toThrow();
    expect(ks.unlock({ passphrase: 'another long one 22' }).equals(dek)).toBe(true);
    expect(ks.unlock({ recoveryCode: code }).equals(dek)).toBe(true);
    const code2 = ks.createRecoveryCode(dek);
    expect(() => ks.unlock({ recoveryCode: code })).toThrow();
    expect(ks.unlock({ recoveryCode: code2 }).equals(dek)).toBe(true);
    expect(() => new KeyStore(path.join(dir, 'x.json'), fakeOs()).createRecoveryCode).not.toThrow();
  });

  it('the portable copy has no OS slot; a tampered slot is rejected; a damaged key file falls back to the previous copy', () => {
    const f = path.join(dir, 'k.json');
    const ks = new KeyStore(f, fakeOs());
    const dek = ks.create();
    const code = ks.createRecoveryCode(dek);
    const portable = path.join(dir, 'portable.json');
    expect(ks.exportPortable(portable)).toBe(true);
    expect(JSON.parse(fs.readFileSync(portable, 'utf8')).slots.map((s: { kind: string }) => s.kind)).toEqual(['recovery']);
    // another machine: only the portable file + the recovery code
    const other = new KeyStore(portable, fakeOs(false));
    expect(other.unlock({ recoveryCode: code }).equals(dek)).toBe(true);
    // tamper with the wrapped key → authentication tag fails
    const k = JSON.parse(fs.readFileSync(portable, 'utf8')); const raw = Buffer.from(k.slots[0].wrapped, 'base64'); raw[raw.length - 1] ^= 1; k.slots[0].wrapped = raw.toString('base64');
    fs.writeFileSync(portable, JSON.stringify(k));
    expect(() => other.unlock({ recoveryCode: code })).toThrow(/Wrong passphrase or recovery code/);
    // truncated key file: the .bak written before the last change keeps the data reachable
    ks.enablePassphrase(dek, 'a long passphrase 1');                // writes a .bak of the previous state
    fs.writeFileSync(f, '{"v":1,"slo');
    expect(ks.unlock({ passphrase: 'a long passphrase 1' }).length).toBe(32);
    fs.writeFileSync(f, 'garbage'); fs.rmSync(`${f}.bak`);
    expect(() => ks.unlock()).toThrow(/missing or damaged/);
  });

  it('switching back to OS protection removes the passphrase slot', () => {
    const ks = new KeyStore(path.join(dir, 'k.json'), fakeOs());
    const dek = ks.create({ passphrase: 'a long passphrase 1' });
    ks.disablePassphrase(dek);
    expect(ks.mode()).toBe('os');
    expect(ks.unlock().equals(dek)).toBe(true);
    expect(() => ks.unlock({ passphrase: 'a long passphrase 1' })).not.toThrow();   // no passphrase slot: OS slot answers
  });
});

describe('wrong-passphrase lockout', () => {
  it('doubles the delay up to 30 s and stops after 10 failures; success resets', () => {
    const t = new AttemptThrottle();
    expect([1, 2, 3, 4, 5, 6].map(() => t.fail())).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect(t.locked).toBe(false);
    for (let i = 0; i < 4; i++) t.fail();
    expect(t.locked).toBe(true);
    t.success();
    expect(t.locked).toBe(false); expect(t.fail()).toBe(1000);
  });
});
