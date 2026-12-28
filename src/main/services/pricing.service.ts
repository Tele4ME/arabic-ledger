import type { DB } from '../db';
import { parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { bad, inTx, notFound } from './errors';

interface ListRow { id: number; code: string; name_ar: string; name_en: string | null; is_active: number }
const map = (r: ListRow) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, isActive: !!r.is_active });

/** Price lists in the base currency: one price per item and quantity tier; a customer may be tied to one list. */
export class PricingService {
  constructor(private db: DB, private settings: SettingsService, private audit: AuditService) {}

  list() {
    const n = this.db.prepare('SELECT price_list_id AS id, COUNT(*) AS n FROM price_list_items GROUP BY price_list_id').all() as { id: number; n: number }[];
    const c = this.db.prepare('SELECT price_list_id AS id, COUNT(*) AS n FROM contacts WHERE price_list_id IS NOT NULL GROUP BY price_list_id').all() as { id: number; n: number }[];
    return (this.db.prepare('SELECT * FROM price_lists ORDER BY code').all() as ListRow[]).map((r) => ({ ...map(r), itemCount: n.find((x) => x.id === r.id)?.n ?? 0, customerCount: c.find((x) => x.id === r.id)?.n ?? 0 }));
  }
  create(i: { code: string; nameAr: string; nameEn?: string }, actor = 'system') {
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Code and Arabic name are required');
    return inTx(this.db, () => {
      const r = this.db.prepare('INSERT INTO price_lists(code,name_ar,name_en) VALUES (?,?,?)').run(i.code.trim(), i.nameAr.trim(), i.nameEn ?? null);
      this.audit.append(actor, 'priceList.create', 'price_list', Number(r.lastInsertRowid), { code: i.code });
      return this.get(Number(r.lastInsertRowid));
    });
  }
  get(id: number) {
    const r = this.db.prepare('SELECT * FROM price_lists WHERE id = ?').get(id) as ListRow | undefined;
    if (!r) throw notFound(`Price list ${id}`);
    const rows = this.db.prepare(
      `SELECT p.item_id, i.sku, i.name_ar, p.min_qty_milli, p.price_minor FROM price_list_items p JOIN items i ON i.id = p.item_id WHERE p.price_list_id = ? ORDER BY i.sku, p.min_qty_milli`
    ).all(id) as { item_id: number; sku: string; name_ar: string; min_qty_milli: number; price_minor: number }[];
    return { ...map(r), items: rows.map((x) => ({ itemId: x.item_id, sku: x.sku, nameAr: x.name_ar, minQtyMilli: x.min_qty_milli, priceMinor: x.price_minor })) };
  }
  setActive(id: number, active: boolean) { this.get(id); this.db.prepare('UPDATE price_lists SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id); }
  setPrice(listId: number, itemId: number, price: string, minQty = '0', actor = 'system') {
    return inTx(this.db, () => {
      this.get(listId);
      if (!this.db.prepare('SELECT 1 FROM items WHERE id = ?').get(itemId)) throw notFound(`Item ${itemId}`);
      const p = parseMoney(price, this.settings.base().minorUnits), q = parseMoney(minQty || '0', 3);
      if (p < 0 || q < 0) throw bad('Price and minimum quantity must not be negative');
      this.db.prepare(`INSERT INTO price_list_items(price_list_id,item_id,min_qty_milli,price_minor) VALUES (?,?,?,?)
                       ON CONFLICT(price_list_id,item_id,min_qty_milli) DO UPDATE SET price_minor = excluded.price_minor`).run(listId, itemId, q, p);
      this.audit.append(actor, 'priceList.setPrice', 'price_list', listId, { itemId, minQty: q, price: p });
    });
  }
  removePrice(listId: number, itemId: number, minQty = '0') {
    this.db.prepare('DELETE FROM price_list_items WHERE price_list_id = ? AND item_id = ? AND min_qty_milli = ?').run(listId, itemId, parseMoney(minQty || '0', 3));
  }
  setContactList(contactId: number, listId: number | null, actor = 'system') {
    return inTx(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(contactId)) throw notFound(`Contact ${contactId}`);
      if (listId != null) this.get(listId);
      this.db.prepare('UPDATE contacts SET price_list_id = ? WHERE id = ?').run(listId, contactId);
      this.audit.append(actor, 'priceList.assign', 'contact', contactId, { listId });
    });
  }
  contactList(contactId: number): number | null {
    return (this.db.prepare('SELECT price_list_id AS id FROM contacts WHERE id = ?').get(contactId) as { id: number | null } | undefined)?.id ?? null;
  }
  /** The price-list price for this quantity, or null when the list has none (the item's own sale price then applies). */
  priceFor(listId: number | null | undefined, itemId: number, qtyMilli: number): number | null {
    if (!listId) return null;
    const r = this.db.prepare(
      `SELECT p.price_minor FROM price_list_items p JOIN price_lists l ON l.id = p.price_list_id AND l.is_active = 1
        WHERE p.price_list_id = ? AND p.item_id = ? AND p.min_qty_milli <= ? ORDER BY p.min_qty_milli DESC LIMIT 1`
    ).get(listId, itemId, qtyMilli) as { price_minor: number } | undefined;
    return r?.price_minor ?? null;
  }
  /** What a screen shows when an item is picked for a customer. */
  resolve(itemId: number, contactId: number | null, qty = '1') {
    const item = this.db.prepare('SELECT sale_price_minor FROM items WHERE id = ?').get(itemId) as { sale_price_minor: number } | undefined;
    if (!item) throw notFound(`Item ${itemId}`);
    const listId = contactId ? this.contactList(contactId) : null;
    const lp = this.priceFor(listId, itemId, parseMoney(qty, 3));
    return { priceMinor: lp ?? item.sale_price_minor, source: lp != null ? 'priceList' as const : 'item' as const, priceListId: lp != null ? listId : null };
  }
}
