import Database from 'better-sqlite3';
import fs from 'node:fs';
import { LedgerError } from '../services/errors';

type DB = InstanceType<typeof Database>;
const MAGIC = Buffer.from('SQLite format 3\0');
const hex = (k: Buffer) => { if (k.length !== 32) throw new Error('DB key must be 32 bytes'); return k.toString('hex'); };

/** An unencrypted SQLite file starts with a fixed 16-byte header; an encrypted one looks like random noise. */
export function isPlaintextSqlite(file: string): boolean {
  if (!fs.existsSync(file) || fs.statSync(file).size < 16) return false;
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); return b.equals(MAGIC); } finally { fs.closeSync(fd); }
}

/**
 * Plain `better-sqlite3` silently IGNORES `PRAGMA key`, which would leave the ledger unencrypted while the user believes it is protected.
 * `PRAGMA cipher` only returns a row when better-sqlite3-multiple-ciphers is the engine → refuse to run otherwise.
 */
export function assertCipherEngine(db: DB): void {
  const row = db.pragma('cipher') as unknown[];
  if (!Array.isArray(row) || row.length === 0)
    throw new LedgerError('LEDGER_UNKNOWN', 'Database encryption engine missing: install better-sqlite3-multiple-ciphers (see package.json "better-sqlite3" alias)');
}

export function applyKey(db: DB, key: Buffer): void {
  db.pragma(`cipher = 'sqlcipher'`);                 // SQLCipher-4 compatible file format → recoverable with standard tools
  assertCipherEngine(db);
  db.pragma(`hexkey = '${hex(key)}'`);
  try { db.prepare('SELECT count(*) AS n FROM sqlite_master').get(); }
  catch { throw new LedgerError('LEDGER_AUTH_FAILED', 'The database cannot be opened with this key'); }
}

function shred(file: string): void {
  try { const n = fs.statSync(file).size; const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.alloc(Math.min(n, 1 << 30))); fs.fsyncSync(fd); fs.closeSync(fd); } catch { /* best effort (SSD wear-levelling can keep old blocks) */ }
  fs.rmSync(file, { force: true });
}

/** Encrypts a plaintext database file in place. A safety copy is kept until the encrypted file reopens and passes integrity_check. */
export function encryptInPlace(file: string, key: Buffer, opts: { safetyCopy?: boolean } = {}): void {
  const safety = opts.safetyCopy === false ? null : `${file}.pre-encrypt`;
  if (safety) fs.copyFileSync(file, safety);
  try {
    const db = new Database(file);
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.pragma('journal_mode = DELETE');            // rekey is not allowed while a WAL is active
      db.pragma(`cipher = 'sqlcipher'`);
      assertCipherEngine(db);
      db.pragma(`hexrekey = '${hex(key)}'`);
    } finally { db.close(); }
    for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true });
    if (isPlaintextSqlite(file)) throw new LedgerError('LEDGER_UNKNOWN', 'Encryption did not take effect');
    const check = new Database(file);
    try {
      applyKey(check, key);
      const r = check.pragma('integrity_check') as { integrity_check: string }[];
      if (r.length !== 1 || r[0]?.integrity_check !== 'ok') throw new LedgerError('LEDGER_UNKNOWN', 'Encrypted copy failed its integrity check');
    } finally { check.close(); }
  } catch (e) {
    if (safety) { fs.copyFileSync(safety, file); shred(safety); }     // roll back to the untouched plaintext original
    throw e;
  }
  if (safety) shred(safety);
}

/** Re-keys an encrypted database file from `oldKey` to `newKey` (restoring a backup made on another computer). Plain file ⇒ use encryptInPlace. */
export function rekeyFile(file: string, oldKey: Buffer, newKey: Buffer): void {
  const db = new Database(file);
  try {
    applyKey(db, oldKey);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
    db.pragma(`hexrekey = '${hex(newKey)}'`);
  } finally { db.close(); }
  for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true });
  const check = new Database(file);
  try { applyKey(check, newKey); } finally { check.close(); }
}

/** Removes encryption from a file (used ONLY for the short-lived inner file of a password-protected `.enc` backup, which must open on another computer). */
export function decryptInPlace(file: string, key: Buffer): void {
  const db = new Database(file);
  try {
    applyKey(db, key);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
    db.pragma(`rekey = ''`);
  } finally { db.close(); }
  for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true });
  if (!isPlaintextSqlite(file)) throw new LedgerError('LEDGER_UNKNOWN', 'Could not prepare the portable backup');
}
