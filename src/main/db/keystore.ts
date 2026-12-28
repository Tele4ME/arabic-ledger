import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LedgerError } from '../services/errors';

/** OS-level secret storage (Electron safeStorage: DPAPI / Keychain / libsecret). Injected so this file stays Electron-free and testable. */
export interface Wrapper { available(): boolean; encrypt(plain: string): string; decrypt(b64: string): string }

/**
 * Database key management (LUKS-style key slots).
 *   DEK  = random 32-byte data-encryption key used by the SQLite cipher. It never changes (no re-encryption of the DB).
 *   slot 'os'         DEK wrapped by the OS keychain  → silent unlock for the signed-in OS user (default, zero friction)
 *   slot 'passphrase' DEK wrapped by scrypt(passphrase) → needed on shared machines; REPLACES the os slot so the file alone is useless
 *   slot 'recovery'   DEK wrapped by scrypt(recovery code) → printed once; the only way back if the passphrase is forgotten
 * Losing every slot = losing the data. That is the point of encryption, so the UI must force the recovery code to be saved.
 */
interface Slot { kind: 'os' | 'passphrase' | 'recovery'; salt?: string; wrapped: string }
interface KeyFile { v: 1; slots: Slot[] }
const KDF = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASSPHRASE = 10;

const seal = (kek: Buffer, dek: Buffer): string => {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', kek, iv);
  const ct = Buffer.concat([c.update(dek), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
};
const unseal = (kek: Buffer, b64: string): Buffer => {
  const raw = Buffer.from(b64, 'base64'), d = createDecipheriv('aes-256-gcm', kek, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
};
const kekFrom = (secret: string, salt: Buffer) => scryptSync(secret.normalize('NFKC'), salt, 32, KDF);
const fail = (m: string) => new LedgerError('LEDGER_AUTH_FAILED', m);

export class KeyStore {
  constructor(private file: string, private os: Wrapper) {}

  private read(): KeyFile {
    const parse = (f: string): KeyFile | null => {
      try { const k = JSON.parse(fs.readFileSync(f, 'utf8')) as KeyFile; return k?.v === 1 && Array.isArray(k.slots) && k.slots.length ? k : null; } catch { return null; }
    };
    const k = parse(this.file) ?? parse(`${this.file}.bak`);       // a torn / corrupted key file falls back to the previous good copy
    if (!k) throw new LedgerError('LEDGER_AUTH_FAILED', 'The database key file is missing or damaged. Restore ledger.key.json from your backup folder (ledger.keyfile.portable.json) and unlock with your passphrase or recovery code.');
    return k;
  }
  private write(k: KeyFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);    // losing the key file = losing the data: always keep the previous version
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(k), { mode: 0o600 });
    fs.renameSync(tmp, this.file);                         // atomic: a crash never leaves a half-written key file
  }
  exists(): boolean { return fs.existsSync(this.file) || fs.existsSync(`${this.file}.bak`); }
  mode(): 'os' | 'passphrase' { return this.read().slots.some((s) => s.kind === 'passphrase') ? 'passphrase' : 'os'; }
  hasRecovery(): boolean { return this.read().slots.some((s) => s.kind === 'recovery'); }
  canUseOsKeychain(): boolean { return this.os.available(); }

  /** First run. With a passphrase → passphrase slot only; otherwise the OS keychain slot (throws if the OS has none). */
  create(opts: { passphrase?: string } = {}): Buffer {
    if (this.exists()) throw new LedgerError('LEDGER_BAD_STATE', 'A database key already exists');
    const dek = randomBytes(32);
    if (opts.passphrase) { this.write({ v: 1, slots: [this.passSlot(dek, opts.passphrase)] }); return dek; }
    if (!this.os.available()) throw new LedgerError('LEDGER_BAD_STATE', 'This computer has no secure key storage — choose a passphrase instead');
    this.write({ v: 1, slots: [{ kind: 'os', wrapped: this.os.encrypt(dek.toString('hex')) }] });
    return dek;
  }
  private passSlot(dek: Buffer, passphrase: string): Slot {
    if (passphrase.length < MIN_PASSPHRASE) throw new LedgerError('LEDGER_INVALID_INPUT', `Passphrase must be at least ${MIN_PASSPHRASE} characters`);
    const salt = randomBytes(16);
    return { kind: 'passphrase', salt: salt.toString('base64'), wrapped: seal(kekFrom(passphrase, salt), dek) };
  }

  /** Returns the DEK or throws LEDGER_AUTH_FAILED. `recoveryCode` works in either mode. */
  unlock(opts: { passphrase?: string; recoveryCode?: string } = {}): Buffer {
    const k = this.read();
    try {
      if (opts.recoveryCode) {
        const s = k.slots.find((x) => x.kind === 'recovery'); if (!s) throw fail('No recovery code was created');
        return unseal(kekFrom(opts.recoveryCode.replace(/[\s-]/g, '').toUpperCase(), Buffer.from(s.salt!, 'base64')), s.wrapped);
      }
      const pass = k.slots.find((x) => x.kind === 'passphrase');
      if (pass) { if (!opts.passphrase) throw fail('Passphrase required'); return unseal(kekFrom(opts.passphrase, Buffer.from(pass.salt!, 'base64')), pass.wrapped); }
      const os = k.slots.find((x) => x.kind === 'os')!;
      return Buffer.from(this.os.decrypt(os.wrapped), 'hex');
    } catch (e) {
      if (e instanceof LedgerError) throw e;
      throw fail('Wrong passphrase or recovery code');
    }
  }

  /** Switch to passphrase mode: the OS slot is removed, so copying the DB + key file to another PC no longer opens it. */
  enablePassphrase(dek: Buffer, passphrase: string): void {
    const k = this.read();
    this.write({ v: 1, slots: [...k.slots.filter((s) => s.kind === 'recovery'), this.passSlot(dek, passphrase)] });
  }
  changePassphrase(current: string, next: string): void {
    const dek = this.unlock({ passphrase: current });
    this.enablePassphrase(dek, next);
  }
  disablePassphrase(dek: Buffer): void {
    if (!this.os.available()) throw new LedgerError('LEDGER_BAD_STATE', 'This computer has no secure key storage');
    const k = this.read();
    this.write({ v: 1, slots: [...k.slots.filter((s) => s.kind === 'recovery'), { kind: 'os', wrapped: this.os.encrypt(dek.toString('hex')) }] });
  }
  /** Copy of the key file WITHOUT the OS slot (that one is useless on another PC). Safe to keep next to backups: what remains is scrypt-protected. */
  exportPortable(dest: string): boolean {
    const k = this.read(), slots = k.slots.filter((x) => x.kind !== 'os');
    if (!slots.length) return false;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({ v: 1, slots }), { mode: 0o600 });
    return true;
  }
  /** 24 chars (120 bits) in groups of 4. Shown ONCE; only a scrypt-wrapped copy of the DEK is stored. Replaces any previous code. */
  createRecoveryCode(dek: Buffer): string {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = randomBytes(24);
    const raw = Array.from(bytes, (b) => A[b % 32]).join('');
    const salt = randomBytes(16), k = this.read();
    this.write({ v: 1, slots: [...k.slots.filter((s) => s.kind !== 'recovery'), { kind: 'recovery', salt: salt.toString('base64'), wrapped: seal(kekFrom(raw, salt), dek) }] });
    return raw.match(/.{4}/g)!.join('-');
  }
}
