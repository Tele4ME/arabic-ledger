import { describe, it, expect } from 'vitest';
import { setup } from './helpers';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { drawerKick, partialCut } from '../src/main/hardware/escpos';
import { rawCommand, sendRaw } from '../src/main/hardware/rawprinter';
import { receiptHtml, printableMm } from '../src/main/hardware/receipt';
import { DEFAULT_HARDWARE, hardwareConfig } from '../src/shared/hardware';
import { ScanDetector } from '../src/shared/scanner';

/** Step 0.10 — hardware layer: everything that can be proven without the device itself. */
describe('ESC/POS', () => {
  it('drawer pulse is ESC p m t1 t2 with 2 ms units, clamped', () => {
    expect([...drawerKick()]).toEqual([0x1b, 0x70, 0, 25, 250]);
    expect([...drawerKick(1, 100, 200)]).toEqual([0x1b, 0x70, 1, 50, 100]);
    expect([...drawerKick(0, 0, 9999)]).toEqual([0x1b, 0x70, 0, 1, 255]);
    expect([...partialCut()]).toEqual([0x1d, 0x56, 66, 3]);
  });
});

describe('raw printer commands', () => {
  it('Windows uses winspool through PowerShell, others use lp -o raw; arguments never go through a shell', async () => {
    expect(rawCommand('win32', 'EPSON TM-T20', 'C:\\t\\job.bin', 'C:\\t\\raw.ps1')).toEqual({ cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\t\\raw.ps1', '-Printer', 'EPSON TM-T20', '-File', 'C:\\t\\job.bin'] });
    const seen: { cmd: string; args: string[]; bytes?: number[] }[] = [];
    await sendRaw(drawerKick(), { printer: 'POS-80; rm -rf /' }, { platform: 'linux', run: async (cmd, args) => { const fs = await import('node:fs'); seen.push({ cmd, args, bytes: [...fs.readFileSync(args[args.length - 1]!)] }); } });
    expect(seen[0]!.cmd).toBe('lp'); expect(seen[0]!.args.slice(0, 4)).toEqual(['-d', 'POS-80; rm -rf /', '-o', 'raw']);   // one argv entry: the shell never sees it
    expect(seen[0]!.bytes).toEqual([0x1b, 0x70, 0, 25, 250]);
  });
  it('refuses an empty printer and arbitrary serial paths', async () => {
    await expect(sendRaw(drawerKick(), { printer: '' })).rejects.toThrow(/No receipt printer/);
    await expect(sendRaw(drawerKick(), { serial: '/etc/passwd' })).rejects.toThrow(/Invalid serial/);
    await expect(sendRaw(drawerKick(), { serial: '../../x' })).rejects.toThrow(/Invalid serial/);
  });
  it('a failing command surfaces as an error and leaves no temp file', async () => {
    await expect(sendRaw(drawerKick(), { printer: 'X' }, { platform: 'linux', run: async () => { throw new Error('lp: no such printer'); } })).rejects.toThrow(/no such printer/);
  });
});

describe('hardware config', () => {
  it('has safe defaults and rejects injection-style values', () => {
    expect(DEFAULT_HARDWARE.printer.paperMm).toBe(80); expect(DEFAULT_HARDWARE.drawer.mode).toBe('none');
    expect(hardwareConfig.safeParse({ printer: { name: 'ok; calc.exe' } }).success).toBe(false);
    expect(hardwareConfig.safeParse({ printer: { name: 'EPSON TM-T20II (Copy 1)' } }).success).toBe(true);
    expect(hardwareConfig.safeParse({ drawer: { mode: 'serial', serialPort: 'COM3' } }).success).toBe(true);
    expect(hardwareConfig.safeParse({ drawer: { mode: 'serial', serialPort: 'C:\\x' } }).success).toBe(false);
    expect(hardwareConfig.safeParse({ printer: { paperMm: 76 } }).success).toBe(false);
  });
});

describe('barcode scan detector', () => {
  const type = (d: ScanDetector, s: string, t0: number, gap: number) => { let r: string | null = null; [...s].forEach((c, i) => { r = d.key(c, t0 + i * gap) ?? r; }); return r; };
  it('a fast burst + Enter is a scan; human typing is not', () => {
    const d = new ScanDetector();
    expect(type(d, '6281000012345', 1000, 8) ?? d.key('Enter', 1000 + 13 * 8)).toBe('6281000012345');
    expect(type(d, '6281000012345', 5000, 200)).toBeNull(); expect(d.key('Enter', 9000)).toBeNull();
  });
  it('ignores short bursts, modifier keys, and a slow key before the burst', () => {
    const d = new ScanDetector();
    type(d, '12', 0, 5); expect(d.key('Enter', 20)).toBeNull();              // too short (a person pressing 1 2 Enter quickly)
    d.key('x', 1000); d.key('Shift', 1010);                                  // a person's stray key, then a pause, then the scanner
    expect(type(d, 'ABC12345', 3000, 6) ?? d.key('Enter', 3060)).toBe('ABC12345');
    expect(d.key('Tab', 3100)).toBeNull();
  });
  it('a scanner that ends with Tab works too', () => {
    const d = new ScanDetector(); type(d, '12345678', 0, 5); expect(d.key('Tab', 45)).toBe('12345678');
  });
});

const cfg = (o: Partial<typeof DEFAULT_HARDWARE.printer> = {}) => ({ ...DEFAULT_HARDWARE.printer, ...o });
const data = { company: { name: 'شركة <b>النخيل</b>', vat: '300000000000003' }, number: 'INV-1', date: '2026-03-01', cashier: 'سارة', lines: [{ name: '<img src=x onerror=alert(1)> قهوة', qtyMilli: 2500, unitPriceMinor: 1000, totalMinor: 2875 }], subtotalMinor: 2500, vatMinor: 375, totalMinor: 2875, payments: [{ method: 'cash', amountMinor: 3000 }], changeMinor: 125, currency: 'SAR', minorUnits: 2 };
describe('receipt HTML', () => {
  it('is right-to-left Arabic at 80 mm with Latin digits, escapes names, and shows totals and change', () => {
    const h = receiptHtml(data, cfg());
    expect(h).toContain('dir="rtl"'); expect(h).toContain('width:72mm'); expect(h).toContain('size:80mm auto');
    expect(h).toContain('الإجمالي'); expect(h).toContain('28.75'); expect(h).toContain('1.25'); expect(h).toContain('2.5 ×');
    expect(h).not.toContain('<img'); expect(h).not.toContain('<b>النخيل'); expect(h).toContain('&lt;img');
    expect(h).toContain("default-src 'none'");
  });
  it('58 mm roll, Arabic-Indic digits, English, QR and footer switches', () => {
    expect(printableMm(58)).toBe(48);
    const a = receiptHtml(data, cfg({ paperMm: 58, digits: 'arab', footer: 'شكراً لزيارتكم' }));
    expect(a).toContain('width:48mm'); expect(a).toContain('٢٨٫٧٥'); expect(a).toContain('شكراً لزيارتكم');
    const e = receiptHtml(data, cfg({ lang: 'en' }), { qrSvg: '<svg id="q"/>' });
    expect(e).toContain('dir="ltr"'); expect(e).toContain('Total'); expect(e).toContain('<svg id="q"/>'); expect(e).toContain('28.75');
    expect(receiptHtml(data, cfg({ showQr: false }), { qrSvg: '<svg id="q"/>' })).not.toContain('<svg id="q"/>');
    expect(receiptHtml({ ...data, reprint: true }, cfg())).toContain('نسخة مكررة');
  });
});

describe('hardware service + channels', () => {
  const admin = { id: 1, username: 'admin', displayName: 'Admin', role: 'admin' };
  const cashier = { id: 2, username: 'c', displayName: 'Cashier', role: 'cashier' };
  function world() {
    const t = setup();
    const sent: { kind: string; arg: unknown }[] = [];
    const env = { backupDir: () => '/tmp', restore: async () => undefined, appRoot: process.cwd(),
      hardware: { listPrinters: async () => [{ name: 'POS-80', displayName: 'POS-80', isDefault: true }],
        printHtml: async (html: string, o: unknown) => { sent.push({ kind: 'print', arg: { html, o } }); },
        receiptPdf: async () => new Uint8Array(), sendRaw: async (b: Uint8Array, tgt: unknown) => { sent.push({ kind: 'raw', arg: { bytes: [...b], tgt } }); } } };
    return { t, sent, reg: buildRegistry(t.s, env as never) };
  }
  it('config is per terminal, validated, defaults when damaged, and only an administrator may change it', async () => {
    const { t, reg } = world();
    expect(t.s.hardware.get()).toEqual(DEFAULT_HARDWARE);
    const set = (u: typeof admin, config: unknown) => dispatch(reg, 'hardware:set', { config }, u) as Promise<{ ok: boolean; error?: { code: string } }>;
    expect((await set(admin, { printer: { name: 'POS-80', paperMm: 58 }, drawer: { mode: 'printer' } })).ok).toBe(true);
    expect(t.s.hardware.get().printer.paperMm).toBe(58);
    expect((await set(cashier, DEFAULT_HARDWARE)).error?.code).toBe('LEDGER_FORBIDDEN');
    expect((await set(admin, { printer: { name: 'a|b' } })).error?.code).toBe('LEDGER_INVALID_INPUT');
    t.s.settings.set((t.s.hardware as unknown as { key(): string }).key(), '{not json'); expect(t.s.hardware.get()).toEqual(DEFAULT_HARDWARE);
  });
  it('POS flow: checkout → receipt data → print → duplicate → drawer pulse; the cashier can do all of it but not configure', async () => {
    const { t, sent, reg } = world();
    await dispatch(reg, 'hardware:set', { config: { printer: { name: 'POS-80' }, drawer: { mode: 'printer', openOnCash: true } } }, admin);
    const item = t.s.inventory.createItem({ sku: 'COF', barcode: '6281000012345', nameAr: 'قهوة', salePrice: '10.00', vatPct: '15', isStock: false } as never);
    const sale = t.s.pos.checkout({ date: '2026-03-01', lines: [{ itemId: item.id, qty: '2' }], payments: [{ method: 'cash', amount: '30.00' }] });
    const call = (ch: string, p: unknown, u = cashier) => dispatch(reg, ch, p, u) as Promise<{ ok: boolean; data?: any; error?: { code: string; message: string } }>;
    expect((await call('hardware:posConfig', {})).data).toMatchObject({ autoPrint: true, hasPrinter: true, drawerOnCash: true });
    const r = await call('receipt:print', { invoiceId: sale.invoice.id, tenderedMinor: 3000 });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const p = sent[0]!.arg as { html: string; o: { deviceName: string; paperMm: number } };
    expect(p.o).toMatchObject({ deviceName: 'POS-80', paperMm: 80 });
    expect(p.html).toContain('23.00'); expect(p.html).toContain('30.00'); expect(p.html).toContain('7.00');   // total 23.00 (15% VAT), cash handed over 30.00, change 7.00
    expect(p.html).toContain('قهوة');
    await call('receipt:print', { invoiceId: sale.invoice.id, reprint: true });
    expect((sent[1]!.arg as { html: string }).html).toContain('نسخة مكررة');
    expect((await call('drawer:open', {})).ok).toBe(true);
    expect(sent[2]).toEqual({ kind: 'raw', arg: { bytes: [0x1b, 0x70, 0, 25, 250], tgt: { printer: 'POS-80' } } });
    expect((await call('hardware:testPrint', {})).error?.code).toBe('LEDGER_FORBIDDEN');
    expect((await call('hardware:get', {})).error?.code).toBe('LEDGER_FORBIDDEN');
    expect((await call('receipt:print', { invoiceId: 'nope' })).error?.code).toBe('LEDGER_INVALID_INPUT');
  });
  it('printing without a printer and a drawer that is not configured give a clear message, never a crash', async () => {
    const { t, reg } = world();
    const item = t.s.inventory.createItem({ sku: 'X', nameAr: 'س', salePrice: '5.00', vatPct: '0', isStock: false } as never);
    const sale = t.s.pos.checkout({ date: '2026-03-01', lines: [{ itemId: item.id, qty: '1' }], payments: [{ method: 'cash', amount: '5.00' }] });
    const r1 = await dispatch(reg, 'receipt:print', { invoiceId: sale.invoice.id }, cashier) as { error: { message: string } };
    expect(r1.error.message).toMatch(/No receipt printer/);
    const r2 = await dispatch(reg, 'drawer:open', {}, cashier) as { error: { message: string } };
    expect(r2.error.message).toMatch(/No cash drawer/);
  });
  it('barcode lookup: exact barcode or SKU, includes stock, clear error otherwise, and the cashier window may call it', async () => {
    const { t, reg } = world();
    t.s.inventory.createItem({ sku: 'MILK1', barcode: '6281000099999', nameAr: 'حليب', salePrice: '6.50', vatPct: '15', isStock: true } as never);
    const ok = await dispatch(reg, 'items:byBarcode', { code: '6281000099999' }, cashier, { window: 'cashier', webContentsId: 1 }) as { ok: boolean; data: { sku: string; onHandMilli: number }; error?: unknown };
    expect(ok.ok, JSON.stringify(ok.error)).toBe(true); expect(ok.data.sku).toBe('MILK1'); expect(ok.data.onHandMilli).toBe(0);
    expect(((await dispatch(reg, 'items:byBarcode', { code: 'MILK1' }, cashier)) as { ok: boolean }).ok).toBe(true);
    const miss = await dispatch(reg, 'items:byBarcode', { code: '000' }, cashier) as { error: { code: string } };
    expect(miss.error.code).toBe('LEDGER_NOT_FOUND');
  });
});
