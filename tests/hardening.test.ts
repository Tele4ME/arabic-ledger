import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { KeyStore, type Wrapper } from '../src/main/db/keystore';
import { assertCipherEngine, encryptInPlace, applyKey, isPlaintextSqlite } from '../src/main/db/cipher';
import { esc, invoiceHtml, tableHtml, tableToXlsx, type InvoiceDoc } from '../src/main/services/export.service';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hard-'));
// Fake OS keychain: "encryption" = reversible prefix; `lost` simulates opening the key file on another PC / another OS user.
const fakeOs = (state = { lost: false, available: true }): Wrapper & { state: typeof state } => ({
  state, available: () => state.available,
  encrypt: (v) => Buffer.from('os:' + v).toString('base64'),
  decrypt: (b) => { if (state.lost) throw new Error('no keychain'); return Buffer.from(b, 'base64').toString().slice(3); }
});

describe('database key store', () => {
  it('OS mode: creates a 32-byte key and silently reopens it', () => {
    const f = path.join(tmp(), 'k.json'), ks = new KeyStore(f, fakeOs());
    const dek = ks.create();
    expect(dek.length).toBe(32); expect(ks.mode()).toBe('os');
    expect(ks.unlock().equals(dek)).toBe(true);
    expect(fs.readFileSync(f, 'utf8').includes(dek.toString('hex'))).toBe(false);          // the raw key is never written in clear
  });
  it('passphrase mode: right passphrase opens, wrong one is refused, short ones are rejected', () => {
    const w = fakeOs(), ks = new KeyStore(path.join(tmp(), 'k.json'), w);
    const dek = ks.create(); ks.enablePassphrase(dek, 'correct horse battery');
    expect(ks.mode()).toBe('passphrase');
    expect(ks.unlock({ passphrase: 'correct horse battery' }).equals(dek)).toBe(true);
    expect(() => ks.unlock({ passphrase: 'wrong wrong wrong' })).toThrow(/Wrong passphrase/);
    expect(() => ks.unlock()).toThrow(/Passphrase required/);
    expect(() => ks.enablePassphrase(dek, 'short')).toThrow(/at least 10/);
    w.state.lost = true;                                                                    // OS slot was removed → the keychain alone no longer opens it
    expect(ks.unlock({ passphrase: 'correct horse battery' }).equals(dek)).toBe(true);
  });
  it('recovery code opens the data after a forgotten passphrase; a new code replaces the old', () => {
    const ks = new KeyStore(path.join(tmp(), 'k.json'), fakeOs());
    const dek = ks.create(); ks.enablePassphrase(dek, 'correct horse battery');
    const code = ks.createRecoveryCode(dek);
    expect(code).toMatch(/^([A-Z2-9]{4}-){5}[A-Z2-9]{4}$/);
    expect(ks.unlock({ recoveryCode: code.toLowerCase() }).equals(dek)).toBe(true);         // case/dash insensitive
    const code2 = ks.createRecoveryCode(dek);
    expect(() => ks.unlock({ recoveryCode: code })).toThrow(/Wrong/);
    expect(ks.unlock({ recoveryCode: code2 }).equals(dek)).toBe(true);
  });
  it('changePassphrase keeps the same DEK; disablePassphrase returns to OS mode', () => {
    const ks = new KeyStore(path.join(tmp(), 'k.json'), fakeOs());
    const dek = ks.create(); ks.enablePassphrase(dek, 'first passphrase 1');
    ks.changePassphrase('first passphrase 1', 'second passphrase 2');
    expect(ks.unlock({ passphrase: 'second passphrase 2' }).equals(dek)).toBe(true);
    expect(() => ks.unlock({ passphrase: 'first passphrase 1' })).toThrow();
    ks.disablePassphrase(dek); expect(ks.mode()).toBe('os'); expect(ks.unlock().equals(dek)).toBe(true);
  });
  it('no OS keychain → create() demands a passphrase; portable export never contains the OS slot', () => {
    const none = new KeyStore(path.join(tmp(), 'a.json'), fakeOs({ lost: false, available: false }));
    expect(() => none.create()).toThrow(/passphrase/);
    expect(none.create({ passphrase: 'a long passphrase' }).length).toBe(32);
    const ks = new KeyStore(path.join(tmp(), 'b.json'), fakeOs()); const dek = ks.create();
    const out = path.join(tmp(), 'portable.json');
    expect(ks.exportPortable(out)).toBe(false);                                             // OS-only: nothing portable to export
    ks.createRecoveryCode(dek); expect(ks.exportPortable(out)).toBe(true);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).slots.map((s: { kind: string }) => s.kind)).toEqual(['recovery']);
  });
});

describe('at-rest encryption engine', () => {
  const engine = (() => { const d = new Database(':memory:'); try { return (d.pragma('cipher') as unknown[]).length > 0; } finally { d.close(); } })();
  it('detects plaintext SQLite files', () => {
    const f = path.join(tmp(), 'p.db'); const d = new Database(f); d.exec('CREATE TABLE t(x)'); d.close();
    expect(isPlaintextSqlite(f)).toBe(true);
    const g = path.join(tmp(), 'noise.db'); fs.writeFileSync(g, Buffer.alloc(4096, 7)); expect(isPlaintextSqlite(g)).toBe(false);
    expect(isPlaintextSqlite(path.join(tmp(), 'missing.db'))).toBe(false);
  });
  it(engine ? 'encrypts a plaintext database in place, then reopens only with the key' : 'REFUSES to continue when the cipher engine is not installed (never a silent plaintext fallback)', () => {
    const f = path.join(tmp(), 'l.db'); const d = new Database(f); d.exec(`CREATE TABLE t(x); INSERT INTO t VALUES ('secret')`); d.close();
    const key = Buffer.alloc(32, 9);
    if (!engine) {
      expect(() => assertCipherEngine(new Database(':memory:'))).toThrow(/encryption engine missing/);
      expect(() => encryptInPlace(f, key)).toThrow(/encryption engine missing/);
      expect(isPlaintextSqlite(f)).toBe(true);                                              // the original is restored untouched after the failed attempt
      expect(fs.existsSync(`${f}.pre-encrypt`)).toBe(false);                                // and the safety copy is cleaned up
      return;
    }
    encryptInPlace(f, key);
    expect(isPlaintextSqlite(f)).toBe(false);
    expect(fs.readFileSync(f).includes(Buffer.from('secret'))).toBe(false);
    const ok = new Database(f); applyKey(ok, key); expect((ok.prepare('SELECT x FROM t').get() as { x: string }).x).toBe('secret'); ok.close();
    const bad = new Database(f); expect(() => applyKey(bad, Buffer.alloc(32, 1))).toThrow(/cannot be opened/); bad.close();
  });
});

describe('PDF / Excel export', () => {
  const inv: InvoiceDoc = { number: 'INV-2026-T01-000001', kind: 'sales', status: 'issued', issueDate: '2026-03-01', dueDate: null, currency: 'SAR', notes: '', qrBase64: null,
    subtotalMinor: 10000, vatMinor: 1500, totalMinor: 11500,
    lines: [{ description: '<img src=x onerror=alert(1)> شاي', qtyMilli: 2000, unitPriceMinor: 5000, discountBp: 0, vatBp: 1500, netMinor: 10000, vatMinor: 1500, totalMinor: 11500 }] };
  it('escapes user text and renders RTL for Arabic', () => {
    expect(esc(`<a href="x">&'`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
    const h = invoiceHtml(inv, { name: 'شركة <b>' }, { name: 'عميل', vat: '300000000000003' }, { lang: 'ar', minorUnits: 2 });
    expect(h).toContain('dir="rtl"'); expect(h).not.toContain('<img'); expect(h).toContain('&lt;img'); expect(h).toContain('INV-2026-T01-000001'); expect(h).toContain('300000000000003');
    expect(invoiceHtml(inv, { name: 'S' }, { name: 'B' }, { lang: 'en', minorUnits: 2 })).toContain('dir="ltr"');
  });
  it('builds a report table with footer totals', () => {
    const h = tableHtml({ title: 'TB', columns: [{ label: 'Code', kind: 'text' }, { label: 'Debit', kind: 'money' }], rows: [['1101', 12345]], footer: ['', 12345], minorUnits: 2 }, 'en');
    expect(h).toContain('<tfoot>'); expect(h).toContain('1101');
  });
  it('writes real numbers into an RTL .xlsx (when exceljs is installed)', async () => {
    let ok = true; try { await import('exceljs'); } catch { ok = false; }
    if (!ok) return;
    const bytes = await tableToXlsx({ title: 'Trial balance', columns: [{ label: 'Code', kind: 'text' }, { label: 'Debit', kind: 'money' }], rows: [['1101', 12345]], minorUnits: 2 }, 'ar');
    const ExcelJS = (await import('exceljs')).default; const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(bytes));
    const ws = wb.worksheets[0]!; expect(ws.views[0]?.rightToLeft).toBe(true); expect(ws.getRow(4).getCell(2).value).toBe(123.45);
  });
});
