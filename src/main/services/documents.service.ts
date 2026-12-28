import type { PricingService } from './pricing.service';
import type { DB } from '../db';
import { idOfRow } from '../db/rowid';
import { RATE_ONE, lineAmounts, parseRate, toDecimalString } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { ContactsService } from './contacts.service';
import { InvoicesService, type InvoiceLineInput } from './invoices.service';
import { bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';

export type DocKind = 'sales_quotation' | 'sales_order' | 'purchase_order';
const PREFIX: Record<DocKind, string> = { sales_quotation: 'QT', sales_order: 'SO', purchase_order: 'PO' };
interface DocRow { id: string; kind: DocKind; number: string; contact_id: number; doc_date: string; valid_until: string | null; status: 'draft' | 'confirmed' | 'converted' | 'cancelled'; currency: string; fx_rate_e8: number; notes: string; converted_to_kind: string | null; converted_to_id: string | null; source_document_id: string | null }
interface LineRow { line_no: number; item_id: number | null; description: string; qty_milli: number; unit_price_minor: number; discount_bp: number; vat_bp: number; account_id: number | null; warehouse_id: number | null; vat_category: string; cost_center_id: number | null }

/** Quotation → order → invoice chain (sales) and purchase order → purchase invoice. No accounting effect until an invoice is issued. */
export class DocumentsService {
  constructor(private db: DB, private settings: SettingsService, private contacts: ContactsService, private invoices: InvoicesService, private audit: AuditService, private pricing?: PricingService) {}

  create(i: { kind: DocKind; contactId: number; date: string; validUntil?: string; currency?: string; fxRate?: string; notes?: string; lines: InvoiceLineInput[] }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const contact = this.contacts.get(i.contactId);
      const sales = i.kind !== 'purchase_order';
      if (sales && contact.kind === 'supplier') throw bad('The selected contact is not a customer');
      if (!sales && contact.kind === 'customer') throw bad('The selected contact is not a supplier');
      const base = this.settings.base();
      const currency = i.currency ?? base.code;
      const rate = currency === base.code ? RATE_ONE : i.fxRate ? parseRate(i.fxRate) : this.settings.rate(currency, i.date);
      const lines = this.invoices.prepareLines(sales ? 'quote_sales' : 'quote_purchase', i.lines, currency, sales ? this.pricing?.contactList(i.contactId) : null);
      const number = nextNumber(this.db, `doc_${i.kind}`, `${PREFIX[i.kind]}-${i.date.slice(0, 4)}`);
      const r = this.db.prepare('INSERT INTO commercial_documents(kind,number,contact_id,doc_date,valid_until,currency,fx_rate_e8,notes,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(i.kind, number, i.contactId, i.date, i.validUntil ?? null, currency, rate, i.notes ?? '', actor);
      const id = idOfRow(this.db, 'commercial_documents', r.lastInsertRowid);
      this.writeLines(id, lines);
      this.audit.append(actor, 'document.create', 'commercial_document', id, { number });
      return this.get(id);
    });
  }

  private writeLines(id: string, lines: ReturnType<InvoicesService['prepareLines']>) {
    const ins = this.db.prepare('INSERT INTO commercial_document_lines(document_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp,vat_bp,account_id,warehouse_id,vat_category,cost_center_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    lines.forEach((l, n) => ins.run(id, n + 1, l.itemId, l.description, l.qtyMilli, l.unitPriceMinor, l.discountBp, l.vatBp, l.accountId, l.warehouseId, l.vatCategory, l.costCenterId));
  }

  private raw(id: string): DocRow {
    const r = this.db.prepare('SELECT * FROM commercial_documents WHERE id = ?').get(id) as DocRow | undefined;
    if (!r) throw notFound(`Document ${id}`);
    return r;
  }

  get(id: string) {
    const d = this.raw(id);
    const lines = (this.db.prepare('SELECT * FROM commercial_document_lines WHERE document_id = ? ORDER BY line_no').all(id) as LineRow[]).map((l) => {
      const a = lineAmounts(l.qty_milli, l.unit_price_minor, l.discount_bp, l.vat_bp);
      return { lineNo: l.line_no, itemId: l.item_id, description: l.description, qtyMilli: l.qty_milli, unitPriceMinor: l.unit_price_minor, discountBp: l.discount_bp, vatBp: l.vat_bp, accountId: l.account_id, warehouseId: l.warehouse_id, netMinor: a.net, vatMinor: a.vat, totalMinor: a.total };
    });
    return {
      id: d.id, kind: d.kind, number: d.number, contactId: d.contact_id, contactName: this.contacts.get(d.contact_id).nameAr, date: d.doc_date, validUntil: d.valid_until,
      status: d.status, currency: d.currency, fxRateE8: d.fx_rate_e8, notes: d.notes, convertedToKind: d.converted_to_kind, convertedToId: d.converted_to_id,
      sourceDocumentId: d.source_document_id, subtotalMinor: lines.reduce((s, l) => s + l.netMinor, 0), vatMinor: lines.reduce((s, l) => s + l.vatMinor, 0),
      totalMinor: lines.reduce((s, l) => s + l.totalMinor, 0), lines
    };
  }

  list(f: { kind?: DocKind; status?: string; contactId?: number } = {}) {
    const w: string[] = []; const a: unknown[] = [];
    if (f.kind) { w.push('kind = ?'); a.push(f.kind); }
    if (f.status) { w.push('status = ?'); a.push(f.status); }
    if (f.contactId) { w.push('contact_id = ?'); a.push(f.contactId); }
    const ids = this.db.prepare(`SELECT id FROM commercial_documents ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY doc_date DESC, id DESC LIMIT 300`).all(...a) as { id: string }[];
    return ids.map((r) => this.get(r.id));
  }

  setStatus(id: string, status: 'confirmed' | 'cancelled', actor = 'system') {
    return inTx(this.db, () => {
      const d = this.raw(id);
      if (status === 'confirmed' && d.status !== 'draft') throw badState('Only draft documents can be confirmed');
      if (status === 'cancelled' && !['draft', 'confirmed'].includes(d.status)) throw badState('This document can no longer be cancelled');
      this.db.prepare('UPDATE commercial_documents SET status = ? WHERE id = ?').run(status, id);
      this.audit.append(actor, `document.${status}`, 'commercial_document', id);
      return this.get(id);
    });
  }

  /** quotation → sales order (draft) · sales order → draft sales invoice · purchase order → draft purchase invoice. */
  convert(id: string, date: string, actor = 'system') {
    return inTx(this.db, () => {
      const d = this.raw(id);
      if (d.status !== 'confirmed') throw badState('Confirm the document before converting it');
      const mu = this.settings.minorUnits(d.currency);
      const lines: InvoiceLineInput[] = (this.db.prepare('SELECT * FROM commercial_document_lines WHERE document_id = ? ORDER BY line_no').all(id) as LineRow[]).map((l) => ({
        itemId: l.item_id ?? undefined, description: l.description, qty: toDecimalString(l.qty_milli, 3), unitPrice: toDecimalString(l.unit_price_minor, mu),
        discountPct: toDecimalString(l.discount_bp, 2), vatPct: toDecimalString(l.vat_bp, 2), accountId: l.account_id ?? undefined, warehouseId: l.warehouse_id ?? undefined,
        vatCategory: l.vat_category as 'standard', costCenterId: l.cost_center_id ?? undefined
      }));
      const fxRate = d.currency === this.settings.base().code ? undefined : toDecimalString(d.fx_rate_e8, 8);
      let toKind: string; let toId: string;
      if (d.kind === 'sales_quotation') {
        const o = this.create({ kind: 'sales_order', contactId: d.contact_id, date, currency: d.currency, fxRate, notes: d.notes, lines }, actor);
        this.db.prepare('UPDATE commercial_documents SET source_document_id = ? WHERE id = ?').run(id, o.id);
        toKind = 'sales_order'; toId = o.id;
      } else {
        const inv = this.invoices.createDraft({ kind: d.kind === 'sales_order' ? 'sales' : 'purchase', contactId: d.contact_id, issueDate: date, currency: d.currency, fxRate, notes: d.notes, lines }, actor);
        toKind = 'invoice'; toId = inv.id;
      }
      this.db.prepare(`UPDATE commercial_documents SET status = 'converted', converted_to_kind = ?, converted_to_id = ? WHERE id = ?`).run(toKind, toId, id);
      this.audit.append(actor, 'document.convert', 'commercial_document', id, { toKind, toId });
      return { toKind, toId };
    });
  }
}
