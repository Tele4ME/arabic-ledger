import type { DB } from '../db';
import { currentScope } from '../db/scope';
import { DEFAULT_HARDWARE, hardwareConfig, type HardwareConfig, type PosHardware } from '../../shared/hardware';
import { bad, notFound } from './errors';
import type { SettingsService } from './settings.service';
import type { InvoicesService } from './invoices.service';
import type { ContactsService } from './contacts.service';
import type { InventoryService } from './inventory.service';
import type { ReceiptData } from '../hardware/receipt';
import { sampleReceipt } from '../hardware/receipt';

/** Per-terminal hardware configuration, receipt data assembly and barcode lookup. (The devices themselves are driven by main/hardware/devices.ts.) */
export class HardwareService {
  constructor(private db: DB, private settings: SettingsService, private invoices: InvoicesService, private contacts: ContactsService, private inventory: InventoryService) {}

  private key(): string { let t = 'local'; try { t = currentScope().terminalId || 'local'; } catch { /* no scope in unit tests */ } return `hardware:${t}`; }

  get(): HardwareConfig {
    const raw = this.settings.get(this.key());
    if (!raw) return DEFAULT_HARDWARE;
    try { return hardwareConfig.parse(JSON.parse(raw)); } catch { return DEFAULT_HARDWARE; }      // a damaged value must never stop the till
  }
  set(input: unknown): HardwareConfig {
    const r = hardwareConfig.safeParse(input);
    if (!r.success) throw bad(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    this.settings.set(this.key(), JSON.stringify(r.data));
    return r.data;
  }
  forPos(): PosHardware {
    const c = this.get();
    return { autoPrint: c.printer.autoPrint, hasPrinter: !!c.printer.name, drawerOnCash: c.drawer.mode !== 'none' && c.drawer.openOnCash, scanner: c.scanner, displayAutoOpen: c.display.autoOpen };
  }

  /** Exact barcode (or SKU) match: what a scan means. Returns the same shape as items:list rows. */
  byBarcode(code: string) {
    const c = String(code ?? '').trim();
    if (!c) throw bad('Empty barcode');
    const row = this.db.prepare(`SELECT id FROM items WHERE is_active = 1 AND (barcode = ? OR sku = ?) ORDER BY (barcode = ?) DESC LIMIT 1`).get(c, c, c) as { id: number } | undefined;
    if (!row) throw notFound(`Item with barcode ${c}`);
    const stock = this.db.prepare('SELECT COALESCE(SUM(qty_milli), 0) AS q FROM item_stock WHERE item_id = ?').get(row.id) as { q: number } | undefined;
    return { ...this.inventory.getItem(row.id), onHandMilli: stock?.q ?? 0 };
  }

  /** Everything a receipt shows, from the stored invoice (so a reprint is identical to the original). */
  receiptFor(invoiceId: string, o: { cashier: string; tenderedMinor?: number; reprint?: boolean }): ReceiptData {
    const inv = this.invoices.get(invoiceId) as unknown as { number: string; kind: string; status: string; issueDate: string; contactId: number; currency: string; qrBase64: string | null; subtotalMinor: number; vatMinor: number; totalMinor: number; lines: { description: string; qtyMilli: number; unitPriceMinor: number; totalMinor: number }[] };
    if (inv.status === 'draft') throw bad('Only issued invoices have a receipt');
    const base = this.settings.base();
    const cur = (this.db.prepare('SELECT minor_units AS m FROM currencies WHERE code = ?').get(inv.currency) as { m: number } | undefined)?.m ?? base.minorUnits;
    const pays = this.db.prepare(`SELECT p.method AS method, SUM(a.amount_minor) AS amt FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.invoice_id = ? AND p.status != 'void' GROUP BY p.method`).all(invoiceId) as { method: string; amt: number }[];
    const paid = pays.reduce((s, p) => s + p.amt, 0);
    // the receipt shows what the customer HANDED OVER (cash 30.00, change 7.00), not only what was booked against the invoice (23.00)
    const extra = o.tenderedMinor && o.tenderedMinor > paid ? o.tenderedMinor - paid : 0;
    if (extra) { const cash = pays.find((p) => p.method === 'cash'); if (cash) cash.amt += extra; }
    const contact = this.contacts.get(inv.contactId);
    const walkIn = this.db.prepare(`SELECT code FROM contacts WHERE id = ?`).get(inv.contactId) as { code: string } | undefined;
    return {
      company: { name: this.settings.get('company_name') ?? '', vat: this.settings.get('company_vat'), address: this.settings.get('company_address'), phone: this.settings.get('company_phone') },
      number: inv.number, date: inv.issueDate, cashier: o.cashier, customer: walkIn?.code === 'CASH' ? null : contact.nameAr,
      lines: inv.lines.map((l) => ({ name: l.description, qtyMilli: l.qtyMilli, unitPriceMinor: l.unitPriceMinor, totalMinor: l.totalMinor })),
      subtotalMinor: inv.subtotalMinor, vatMinor: inv.vatMinor, totalMinor: inv.totalMinor,
      payments: pays.map((p) => ({ method: p.method, amountMinor: p.amt })),
      changeMinor: extra && pays.some((p) => p.method === 'cash') ? extra : 0,
      currency: inv.currency, minorUnits: cur, qrBase64: inv.qrBase64, reprint: o.reprint
    };
  }

  testReceipt(): ReceiptData {
    const b = this.settings.base();
    return sampleReceipt({ name: this.settings.get('company_name') || 'Arabic Ledger', vat: this.settings.get('company_vat') }, b.code, b.minorUnits);
  }
}
