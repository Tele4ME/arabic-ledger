import Database from 'better-sqlite3';
import type { DB } from '../db';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { AuditService } from './audit.service';
import { LedgerError, bad } from './errors';
import { applyKey, decryptInPlace, encryptInPlace, isPlaintextSqlite } from '../db/cipher';
import type { SettingsService } from './settings.service';
import { checkBackupTarget, type TargetCheck } from '../backup/target';

const MAGIC = Buffer.from('ALB1');           // file format marker (encrypted backup v1)
const HEADER = MAGIC.length + 16 + 12;       // magic + salt + iv
const TAG = 16;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function writeChunk(ws: fs.WriteStream, buf: Buffer) { if (!ws.write(buf)) await once(ws, 'drain'); }

/** AES-256-GCM, key from scrypt(password). Layout: ALB1 | salt(16) | iv(12) | ciphertext | tag(16). */
export async function encryptFile(src: string, dest: string, password: string): Promise<void> {
  if (!password || password.length < 8) throw bad('Backup password must be at least 8 characters');
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(password, salt, 32, SCRYPT), iv);
  const ws = fs.createWriteStream(dest, { flags: 'wx' });
  try {
    await writeChunk(ws, Buffer.concat([MAGIC, salt, iv]));
    for await (const chunk of fs.createReadStream(src).pipe(cipher)) await writeChunk(ws, chunk as Buffer);
    await writeChunk(ws, cipher.getAuthTag());
    await new Promise<void>((res, rej) => { ws.once('error', rej); ws.end(res); });
  } catch (e) { ws.destroy(); fs.rmSync(dest, { force: true }); throw e; }
}

export async function decryptFile(src: string, dest: string, password: string): Promise<void> {
  const size = fs.statSync(src).size;
  if (size < HEADER + TAG) throw new LedgerError('LEDGER_AUTH_FAILED', 'Not a valid encrypted backup');
  const fd = fs.openSync(src, 'r');
  const head = Buffer.alloc(HEADER), tag = Buffer.alloc(TAG);
  fs.readSync(fd, head, 0, HEADER, 0); fs.readSync(fd, tag, 0, TAG, size - TAG); fs.closeSync(fd);
  if (!head.subarray(0, 4).equals(MAGIC)) throw new LedgerError('LEDGER_AUTH_FAILED', 'Not a valid encrypted backup');
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(password, head.subarray(4, 20), 32, SCRYPT), head.subarray(20, HEADER));
  decipher.setAuthTag(tag);
  const tmp = `${dest}.part`;
  const ws = fs.createWriteStream(tmp, { flags: 'w' });
  try {
    for await (const chunk of fs.createReadStream(src, { start: HEADER, end: size - TAG - 1 }).pipe(decipher)) await writeChunk(ws, chunk as Buffer);
    await new Promise<void>((res, rej) => { ws.once('error', rej); ws.end(res); });
    fs.renameSync(tmp, dest);
  } catch {
    ws.destroy(); fs.rmSync(tmp, { force: true });
    throw new LedgerError('LEDGER_AUTH_FAILED', 'Wrong password or the backup file is corrupted');
  }
}

export class BackupService {
  /** `dek`: the live database key. Snapshots are re-encrypted with it, so no plaintext copy of a protected ledger is ever left in the backup folder. */
  constructor(private db: DB, private audit: AuditService, private dek?: Buffer, private settings?: SettingsService) {}

  /** Consistent online snapshot (VACUUM INTO) → verified with an integrity check. */
  create(dest: string, actor = 'system', opts: { plaintext?: boolean } = {}): { path: string; sizeBytes: number; sha256: string } {
    if (fs.existsSync(dest)) throw bad('Backup file already exists');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(dest);
    // opts.plaintext is ONLY for the short-lived inner file of a password-protected (.enc) backup, which makes it portable to another PC.
    // VACUUM INTO on an encrypted connection writes an encrypted copy; with a plain engine it writes plaintext. Normalise both ways.
    if (this.dek && !opts.plaintext && isPlaintextSqlite(dest)) encryptInPlace(dest, this.dek, { safetyCopy: false });
    if (this.dek && opts.plaintext && !isPlaintextSqlite(dest)) decryptInPlace(dest, this.dek);
    const check = BackupService.validate(dest, undefined, opts.plaintext ? undefined : this.dek);
    if (!check.ok) { fs.rmSync(dest, { force: true }); throw new LedgerError('LEDGER_UNKNOWN', `Backup verification failed: ${check.error}`); }
    this.audit.append(actor, 'backup.create', 'backup', path.basename(dest));
    return { path: dest, sizeBytes: fs.statSync(dest).size, sha256: createHash('sha256').update(fs.readFileSync(dest)).digest('hex') };
  }

  /** Opens read-only, runs integrity_check, and lists the applied migrations. `knownMigrations` rejects backups from a newer app version. */
  static validate(file: string, knownMigrations?: string[], key?: Buffer): { ok: boolean; migrations: string[]; error?: string } {
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = new Database(file, { readonly: true });
      if (key && !isPlaintextSqlite(file)) applyKey(db, key);
      const res = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
      if (res.length !== 1 || res[0]?.integrity_check !== 'ok') return { ok: false, migrations: [], error: 'Database integrity check failed' };
      const migrations = (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map((m) => m.name);
      if (!migrations.length) return { ok: false, migrations, error: 'Not a ledger database' };
      const unknown = knownMigrations ? migrations.filter((m) => !knownMigrations.includes(m)) : [];
      if (unknown.length) return { ok: false, migrations, error: `Backup was made by a newer version (${unknown.join(', ')})` };
      return { ok: true, migrations };
    } catch (e) {
      return { ok: false, migrations: [], error: (e as Error).message };
    } finally { db?.close(); }
  }

  /** Scheduled job body: timestamped (optionally encrypted) backup, then prune to the newest `keep` files. */
  async runScheduled(dir: string, keep: number, password?: string, actor = 'scheduler'): Promise<{ path: string; pruned: string[] }> {
    fs.mkdirSync(dir, { recursive: true });
    // Two backups within the same second must not collide: move the stamp forward until the name is free.
    let at = Date.now(); let plain: string;
    for (;;) {
      const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
      plain = path.join(dir, `ledger-${stamp}.db`);
      if (!fs.existsSync(plain) && !fs.existsSync(`${plain}.enc`)) break;
      at += 1000;
    }
    this.create(plain, actor, { plaintext: !!password });
    let finalPath = plain;
    if (password) { finalPath = `${plain}.enc`; try { await encryptFile(plain, finalPath, password); } finally { fs.rmSync(plain, { force: true }); } }
    const files = fs.readdirSync(dir).filter((f) => /^ledger-\d{8}-\d{6}\.db(\.enc)?$/.test(f)).sort();
    const pruned = files.slice(0, Math.max(0, files.length - Math.max(1, keep)));
    for (const f of pruned) fs.rmSync(path.join(dir, f), { force: true });
    this.settings?.set('last_backup_at', new Date().toISOString());
    this.settings?.set('last_backup_error', '');
    return { path: finalPath, pruned };
  }

  /** Same as runScheduled but checks the target first (drive plugged in? writable?) and never throws: the outcome is remembered for the reminder banner. */
  async runChecked(dir: string, keep: number, password?: string, actor = 'scheduler'): Promise<{ ok: true; path: string; pruned: string[] } | { ok: false; problem: string; message: string }> {
    const t = checkBackupTarget(dir);
    if (!t.ok) { this.settings?.set('last_backup_error', t.message); return { ok: false, problem: t.problem ?? 'unknown', message: t.message }; }
    try { return { ok: true, ...(await this.runScheduled(dir, keep, password, actor)) }; }
    catch (e) { const m = (e as Error).message; this.settings?.set('last_backup_error', m); return { ok: false, problem: 'failed', message: m }; }
  }

  /** What the Settings page and the "no backup for 7 days" reminder show. */
  status(dir: string, now = Date.now()): { dir: string; target: TargetCheck; lastBackupAt: string | null; daysSince: number | null; overdue: boolean; lastError: string | null; keep: number; auto: boolean } {
    const target = checkBackupTarget(dir);
    let last = this.settings?.get('last_backup_at') || null;
    if (!last && target.ok) { const n = this.list(dir)[0]; if (n) last = new Date(fs.statSync(n.path).mtimeMs).toISOString(); }
    const daysSince = last ? Math.floor((now - Date.parse(last)) / 86_400_000) : null;
    return { dir, target, lastBackupAt: last, daysSince, overdue: daysSince === null || daysSince >= 7, lastError: this.settings?.get('last_backup_error') || null,
      keep: Math.max(1, Number(this.settings?.get('backup_keep') ?? 7) || 7), auto: (this.settings?.get('backup_auto') ?? '1') !== '0' };
  }

  list(dir: string) {
    if (!dir || !fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => /^ledger-\d{8}-\d{6}\.db(\.enc)?$/.test(f)).sort().reverse()
      .map((f) => ({ name: f, path: path.join(dir, f), sizeBytes: fs.statSync(path.join(dir, f)).size, encrypted: f.endsWith('.enc') }));
  }
}
