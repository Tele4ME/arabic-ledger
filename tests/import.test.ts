import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { setup } from './helpers';
import { parseDecimal, parseDate, parseBool } from '../src/main/import/values';
import { readTable, readCsvText } from '../src/main/import/read';
import { autoMap } from '../src/main/import/kinds';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';

const SAMPLES = path.join(__dirname, '../docs/import-samples');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-imp-'));
const admin = { id: 1, username: 'admin', displayName: 'A', role: 'admin' };

describe('value parsing', () => {
  it('numbers: Arabic-Indic digits and separators, thousands marks, negatives, currency words', () => {
    const t: [string, string | null][] = [['١٢٬٥٠٠٫٥٠', '12500.50'], ['1,250.50', '1250.50'], ['1.250,50', '1250.50'], ['1,234', '1234'], ['12,5', '12.5'], ['1.234', '1.234'], ['(500)', '-500'], ['500-', '-500'], ['-0', '0'],
      ['SAR 1,000', '1000'], ['١٠٠ ريال', '100'], ['', null], ['abc', null], ['1,2,3', null], ['1.2.3', null], ['12a', null], ['٠٠٧', '7']];
    for (const [i, o] of t) expect(parseDecimal(i), i).toBe(o);
  });
  it('dates: ISO, day-first, Arabic digits, Excel serials; impossible dates refused', () => {
    expect(parseDate('2026-03-05')).toBe('2026-03-05'); expect(parseDate('05/03/2026')).toBe('2026-03-05'); expect(parseDate('٠٥-٠٣-٢٠٢٦')).toBe('2026-03-05');
    expect(parseDate('46082')).toBe('2026-03-01'); expect(parseDate(new Date(Date.UTC(2026, 0, 31)))).toBe('2026-01-31');
    expect(parseDate('31/02/2026')).toBeNull(); expect(parseDate('hello')).toBeNull();
    expect(parseBool('نعم')).toBe(true); expect(parseBool('0')).toBe(false); expect(parseBool('ربما')).toBeNull();
  });
});

describe('reading files', () => {
  it('semicolon CSV, UTF-8 BOM, quoted cells; Windows-1256 fallback; tab separated', async () => {
    expect(readCsvText('a;b\r\n"x;1";2\r\n').rows).toEqual([['x;1', '2']]);
    const t = await readTable(path.join(SAMPLES, 'contacts-cp1256.csv'));
    expect(t.headers[0]).toBe('الاسم'); expect(t.rows[0]![0]).toBe('شركة النور');
    expect(readCsvText('a\tb\n1\t2').rows).toEqual([['1', '2']]);
  });
  it('xlsx: first sheet with data, formula results, dates, rich text', async () => {
    const wb = new ExcelJS.Workbook(); wb.addWorksheet('empty');
    const ws = wb.addWorksheet('data'); ws.addRow(['SKU', 'Name', 'Price', 'Date']);
    ws.addRow(['A1', { richText: [{ text: 'Pen ' }, { text: 'blue' }] }, { formula: '1+1', result: 2 }, new Date(Date.UTC(2026, 4, 1))]);
    const f = path.join(tmp(), 'x.xlsx'); await wb.xlsx.writeFile(f);
    const t = await readTable(f);
    expect(t.sheet).toBe('data'); expect(t.rows).toEqual([['A1', 'Pen blue', '2', '2026-05-01']]);
  });
  it('refuses unsupported, empty and header-only files', async () => {
    const d = tmp(); fs.writeFileSync(path.join(d, 'a.pdf'), 'x'); fs.writeFileSync(path.join(d, 'b.csv'), 'a,b\n');
    await expect(readTable(path.join(d, 'a.pdf'))).rejects.toThrow(/Unsupported/);
    await expect(readTable(path.join(d, 'b.csv'))).rejects.toThrow(/no data rows/);
  });
});

describe('auto mapping', () => {
  it('maps Arabic and English headers, each column once', () => {
    const m = autoMap('contacts', ['الاسم', 'الجوال', 'الرقم الضريبي', 'النوع', 'حد الائتمان']);
    expect(m).toMatchObject({ nameAr: 0, phone: 1, vatNumber: 2, kind: 3, creditLimit: 4, email: null });
    expect(autoMap('openingBalances', ['Account', 'Debit', 'Credit'])).toMatchObject({ accountCode: 0, debit: 1, credit: 2 });
  });
});

describe('importers', () => {
  async function open(s: ReturnType<typeof setup>['s'], kind: 'accounts' | 'contacts' | 'items' | 'openingBalances', file: string) {
    const o = await s.imports.open(kind, path.join(SAMPLES, file));
    return o;
  }
  it('accounts: messy file → every bad row reported with its row number, nothing saved; skip-invalid imports the rest; parents before children', async () => {
    const { s, db } = setup();
    const o = await open(s, 'accounts', 'accounts-messy.csv');
    expect(o.mapping).toMatchObject({ code: 0, nameAr: 1, type: 2, parentCode: 3 });
    const before = (db.prepare('SELECT COUNT(*) n FROM accounts').get() as { n: number }).n;
    const r = s.imports.preview(o.id, o.mapping);
    expect(r.committed).toBe(false); expect(r.created).toBe(0);
    expect(r.errors.map((e) => e.row).sort()).toEqual([6, 7, 8]);     // duplicate code 9, bad code 9x, missing parent 98
    expect(r.errors.find((e) => e.row === 7)!.message).toMatch(/digits only/);
    expect(s.imports.errorReport(r)).toMatch(/row,severity,field,message/);
    expect((db.prepare('SELECT COUNT(*) n FROM accounts').get() as { n: number }).n).toBe(before);
    const c = s.imports.commit(o.id, o.mapping, { skipInvalid: true }, 'admin');
    expect(c.committed).toBe(true);
    expect(db.prepare(`SELECT code,is_postable p,type FROM accounts WHERE code IN ('9','91','9101','9102') ORDER BY code`).all()).toEqual([
      { code: '9', p: 0, type: 'asset' }, { code: '91', p: 0, type: 'asset' }, { code: '9101', p: 1, type: 'asset' }, { code: '9102', p: 1, type: 'asset' }]);
    expect(s.audit.verifyChain().valid).toBe(true);
  });
  it('accounts: child listed before its parent still imports; re-import skips existing', async () => {
    const { s } = setup();
    const f = path.join(tmp(), 'a.csv'); fs.writeFileSync(f, 'code,name_ar,type,parent_code\n9501,فرعي,,95\n95,رئيسي,expense,\n');
    const o = await s.imports.open('accounts', f);
    expect(s.imports.commit(o.id, o.mapping, {}, 'admin')).toMatchObject({ committed: true, created: 2 });
    const o2 = await s.imports.open('accounts', f);
    expect(s.imports.commit(o2.id, o2.mapping, {}, 'admin')).toMatchObject({ committed: true, created: 0, skipped: 2 });
  });
  it('contacts: Windows-1256 file, Arabic digits, kind words; unknown kind is a row error', async () => {
    const { s, db } = setup();
    const o = await open(s, 'contacts', 'contacts-cp1256.csv');
    const r = s.imports.preview(o.id, o.mapping);
    expect(r.errors).toHaveLength(1); expect(r.errors[0]).toMatchObject({ row: 4, field: 'kind' });
    const c = s.imports.commit(o.id, o.mapping, { skipInvalid: true }, 'admin');
    expect(c).toMatchObject({ committed: true, created: 2, failed: 1 });
    expect(db.prepare(`SELECT kind,phone,credit_limit_minor c,payment_terms_days t FROM contacts WHERE name_ar='شركة النور'`).get()).toMatchObject({ kind: 'customer', phone: '0911222333', c: 1250050, t: 30 });
  });
  it('items: prices with thousands marks, opening stock valued and posted to the ledger against the chosen equity account', async () => {
    const { s, db, bal } = setup();
    const o = await open(s, 'items', 'items-messy.csv');
    expect(o.mapping).toMatchObject({ sku: 0, nameAr: 1, salePrice: 2, openingQty: 3, openingCost: 4, barcode: 5 });
    let r = s.imports.preview(o.id, o.mapping, { skipInvalid: true });
    expect(r.errors.filter((e) => e.row > 1).map((e) => [e.row, e.field])).toEqual([[4, 'salePrice'], [5, 'openingCost']]);
    expect(r.errors[0]!.message).toMatch(/abc/);
    r = s.imports.preview(o.id, o.mapping, { skipInvalid: true });                // no equity account chosen
    expect(r.errors.some((e) => e.row === 1 && /equity account/.test(e.message))).toBe(true);
    const eq = (db.prepare(`SELECT code FROM accounts WHERE type='equity' AND is_postable=1 LIMIT 1`).get() as { code: string }).code;
    const c = s.imports.commit(o.id, o.mapping, { skipInvalid: true, offsetAccountCode: eq }, 'admin');
    expect(c).toMatchObject({ committed: true, created: 2, failed: 2 });
    const item = db.prepare(`SELECT id, sale_price_minor p FROM items WHERE sku='P-1'`).get() as { id: number; p: number };
    const mu = 10 ** s.settings.base().minorUnits;
    expect(item.p).toBe(Math.round(1250.5 * mu));
    expect(s.inventory.stockOf(item.id)).toEqual({ qtyMilli: 20000, valueMinor: Math.round(15 * mu) });
    const inv = bal((db.prepare(`SELECT value FROM settings WHERE key='acc_inventory'`).get() as { value: string }).value);
    expect(inv).toBe(s.inventory.stockOf(item.id).valueMinor); expect(inv).toBeGreaterThan(0);
    expect(bal(eq)).toBe(-inv);
    expect(db.prepare(`SELECT 1 FROM items WHERE sku IN ('P-3','P-4')`).all()).toHaveLength(0);       // failed rows left nothing behind
  });
  it('opening balances: balanced file posts ONE opening entry; unbalanced is refused with the difference; second import refused', async () => {
    const { s, db, bal } = setup();
    const accs = path.join(tmp(), 'a.csv'); fs.writeFileSync(accs, 'code,name_ar,type,parent_code\n9,تجريبي,asset,\n9101,صندوق,,9\n9102,بنك,,9\n93,رأس,equity,\n9301,رأس مال,,93\n');
    const oa = await s.imports.open('accounts', accs); expect(s.imports.commit(oa.id, oa.mapping, {}, 'admin').committed).toBe(true);
    const o = await open(s, 'openingBalances', 'opening-balances.csv');
    const r = s.imports.preview(o.id, o.mapping);
    expect(r.errors).toEqual([]); expect(r.totals).toEqual({ debitMinor: r.totals!.creditMinor, creditMinor: r.totals!.creditMinor });
    const c = s.imports.commit(o.id, o.mapping, { date: '2026-01-01' }, 'admin');
    expect(c.committed).toBe(true); expect(c.entryNo).toBeTruthy();
    expect(bal('9101') + bal('9102') + bal('9301')).toBe(0); expect(bal('9301')).toBeLessThan(0);
    expect(db.prepare(`SELECT COUNT(*) n FROM journal_entries WHERE source_type='opening'`).get()).toEqual({ n: 1 });
    const again = await open(s, 'openingBalances', 'opening-balances.csv');
    expect(s.imports.preview(again.id, again.mapping).errors[0]!.message).toMatch(/already exists/);
    const bad = path.join(tmp(), 'b.csv'); fs.writeFileSync(bad, 'Account,Debit,Credit\n9101,100,\n9301,,90\n');
    const ob = await s.imports.open('openingBalances', bad);
    expect(s.imports.preview(ob.id, ob.mapping, { allowSecondOpening: true }).errors[0]!.message).toMatch(/differ by 10\.\d+/);
  });
  it('preview never writes; the audit chain stays valid after previews and commits; unknown session and bad columns are refused', async () => {
    const { s, db } = setup();
    const o = await open(s, 'contacts', 'contacts-cp1256.csv');
    const n0 = (db.prepare('SELECT COUNT(*) n FROM audit_log').get() as { n: number }).n;
    s.imports.preview(o.id, o.mapping, { skipInvalid: true });
    expect((db.prepare('SELECT COUNT(*) n FROM audit_log').get() as { n: number }).n).toBe(n0);
    expect(() => s.imports.preview(o.id, { ...o.mapping, nameAr: 99 })).toThrow(/Invalid column/);
    expect(() => s.imports.preview('00000000-0000-4000-8000-000000000000', o.mapping)).toThrow(/not found/);
    expect(s.imports.preview(o.id, { ...o.mapping, nameAr: null }).errors[0]!.message).toMatch(/Map a column/);
    expect(s.audit.verifyChain().valid).toBe(true);
  });
  it('templates round-trip: the downloaded template imports cleanly', async () => {
    const { s } = setup();
    for (const kind of ['accounts', 'contacts', 'items'] as const) {
      for (const lang of ['ar', 'en'] as const) {
        const f = path.join(tmp(), `${kind}.csv`); fs.writeFileSync(f, s.imports.template(kind, lang));
        const o = await s.imports.open(kind, f);
        const r = s.imports.preview(o.id, o.mapping, { offsetAccountCode: '3101' });
        expect(r.errors.filter((e) => e.row > 1), `${kind}/${lang}`).toEqual([]);
        expect(Object.values(o.mapping).filter((v) => v !== null).length, `${kind}/${lang} mapped`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('channels & permissions', () => {
  it('import:* needs import.write: admin and accountant yes; sales, viewer, cashier no; the renderer cannot pass a path', async () => {
    const { s } = setup();
    const reg = buildRegistry(s, { backupDir: () => os.tmpdir(), restore: async () => undefined, importPick: async () => path.join(SAMPLES, 'contacts-cp1256.csv') } as never);
    const u = (role: string) => ({ id: 1, username: role, displayName: role, role });
    for (const role of ['sales', 'viewer', 'cashier', 'storekeeper']) expect(((await dispatch(reg, 'import:start', { kind: 'contacts' }, u(role))) as { error: { code: string } }).error.code, role).toBe('LEDGER_FORBIDDEN');
    const a = await dispatch(reg, 'import:start', { kind: 'contacts' }, u('accountant')) as { ok: boolean; data: { id: string; mapping: Record<string, number> } };
    expect(a.ok).toBe(true);
    const pv = await dispatch(reg, 'import:preview', { id: a.data.id, mapping: a.data.mapping, options: {} }, admin) as { ok: boolean; data: { errorCsv: string } };
    expect(pv.data.errorCsv).toContain('row,severity');
    const cm = await dispatch(reg, 'import:commit', { id: a.data.id, mapping: a.data.mapping, options: { skipInvalid: true } }, admin) as { data: { committed: boolean } };
    expect(cm.data.committed).toBe(true);
    const forged = await dispatch(reg, 'import:start', { kind: 'contacts', path: '/etc/passwd' }, admin) as { ok: boolean; data: unknown };
    expect(forged.ok).toBe(true);                       // unknown key is stripped; the file still comes only from the native picker
  });
});
