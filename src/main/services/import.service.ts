import { randomUUID } from 'node:crypto';
import type { DB } from '../db';
import type { AccountType } from '../../shared/types';
import { parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { AccountsService } from './accounts.service';
import { ContactsService } from './contacts.service';
import { InventoryService } from './inventory.service';
import { JournalService } from './journal.service';
import { bad, badState, notFound, inTx, LedgerError } from './errors';
import { readTable, type Table } from '../import/read';
import { FIELDS, IMPORT_KINDS, autoMap, type ImportKind } from '../import/kinds';
import { clean, parseBool, parseDate, parseDecimal, stripMarks } from '../import/values';
import { toCsv } from '../util/csv';

export interface ImportOptions {
  /** true: rows that are wrong are left out and reported, the valid rows are imported. false (default): any error cancels everything. */
  skipInvalid?: boolean;
  /** openingBalances: date of the entry (default: start of the oldest open fiscal year). */
  date?: string;
  /** items with opening stock / openingBalances imbalance: the equity account that receives the other side of the opening stock. */
  offsetAccountCode?: string;
  /** openingBalances: allow a second opening entry (normally refused: importing the same file twice doubles the balances). */
  allowSecondOpening?: boolean;
}
export interface RowIssue { row: number; field?: string; message: string }
export interface ImportReport {
  kind: ImportKind; fileName: string; totalRows: number; created: number; skipped: number; failed: number;
  errors: RowIssue[]; warnings: RowIssue[]; sample: { row: number; summary: string }[];
  committed: boolean; note?: string; entryNo?: string | null; totals?: { debitMinor: number; creditMinor: number; stockValueMinor?: number };
}
export interface Session { id: string; kind: ImportKind; table: Table; at: number }

const DRY = '__LEDGER_IMPORT_DRY_RUN__';
const TYPE_WORDS: Record<AccountType, string[]> = {
  asset: ['asset', 'assets', 'اصول', 'اصل', 'موجودات', 'الاصول'],
  liability: ['liability', 'liabilities', 'خصوم', 'التزامات', 'مطلوبات', 'الخصوم'],
  equity: ['equity', 'capital', 'حقوق الملكيه', 'حقوق ملكيه', 'رأس المال', 'راس المال', 'حقوق الملكية'],
  revenue: ['revenue', 'income', 'sales', 'ايرادات', 'ايراد', 'دخل', 'الايرادات'],
  expense: ['expense', 'expenses', 'cost', 'مصروفات', 'مصاريف', 'مصروف', 'تكاليف', 'المصروفات']
};
const typeOf = (v: string): AccountType | null => {
  const s = stripMarks(v);
  return (Object.keys(TYPE_WORDS) as AccountType[]).find((t) => TYPE_WORDS[t].map(stripMarks).includes(s)) ?? null;
};
const kindOf = (v: string): 'customer' | 'supplier' | 'both' | null => {
  const s = stripMarks(v);
  if (['customer', 'client', 'عميل', 'زبون', 'عملاء', 'customers'].map(stripMarks).includes(s)) return 'customer';
  if (['supplier', 'vendor', 'مورد', 'موردين', 'suppliers'].map(stripMarks).includes(s)) return 'supplier';
  if (['both', 'كلاهما', 'عميل ومورد', 'عميل مورد'].map(stripMarks).includes(s)) return 'both';
  return null;
};

export class ImportService {
  private sessions = new Map<string, Session>();
  constructor(private db: DB, private audit: AuditService, private settings: SettingsService, private accounts: AccountsService,
    private contacts: ContactsService, private inventory: InventoryService, private journal: JournalService) {}

  // ───────────── sessions ─────────────
  async open(kind: ImportKind, file: string): Promise<{ id: string; kind: ImportKind; fileName: string; sheet?: string; headers: string[]; rowCount: number; preview: string[][]; mapping: Record<string, number | null> }> {
    if (!IMPORT_KINDS.includes(kind)) throw bad('Unknown import type');
    const table = await readTable(file);
    for (const [id, s] of this.sessions) if (Date.now() - s.at > 3_600_000) this.sessions.delete(id);
    if (this.sessions.size >= 5) this.sessions.delete(this.sessions.keys().next().value as string);
    const id = randomUUID();
    this.sessions.set(id, { id, kind, table, at: Date.now() });
    return { id, kind, fileName: table.fileName, sheet: table.sheet, headers: table.headers, rowCount: table.rows.length, preview: table.rows.slice(0, 8), mapping: autoMap(kind, table.headers) };
  }
  close(id: string): void { this.sessions.delete(id); }
  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw notFound('Import session (open the file again)');
    s.at = Date.now();
    return s;
  }

  /** Header row + one example row, in Arabic or English. */
  template(kind: ImportKind, lang: 'ar' | 'en' = 'ar'): string {
    if (!IMPORT_KINDS.includes(kind)) throw bad('Unknown import type');
    const f = FIELDS[kind];
    return toCsv([f.map((x) => (lang === 'ar' ? x.ar : x.en)), f.map((x) => x.example)]);
  }
  errorReport(r: ImportReport): string {
    return toCsv([['row', 'severity', 'field', 'message'], ...r.errors.map((e) => [e.row, 'error', e.field ?? '', e.message]), ...r.warnings.map((e) => [e.row, 'warning', e.field ?? '', e.message])]);
  }

  // ───────────── run ─────────────
  preview(id: string, mapping: Record<string, number | null>, o: ImportOptions = {}): ImportReport { return this.run(id, mapping, o, false, 'system'); }
  commit(id: string, mapping: Record<string, number | null>, o: ImportOptions, actor: string): ImportReport {
    const r = this.run(id, mapping, o, true, actor);
    if (r.committed) this.sessions.delete(id);
    return r;
  }

  private run(id: string, mapping: Record<string, number | null>, o: ImportOptions, commit: boolean, actor: string): ImportReport {
    const s = this.session(id);
    const defs = FIELDS[s.kind];
    for (const f of defs) {
      const c = mapping[f.key];
      if (c != null && (!Number.isInteger(c) || c < 0 || c >= s.table.headers.length)) throw bad(`Invalid column for ${f.en}`);
    }
    const miss = defs.filter((f) => f.required && mapping[f.key] == null).map((f) => f.en);
    const report: ImportReport = { kind: s.kind, fileName: s.table.fileName, totalRows: s.table.rows.length, created: 0, skipped: 0, failed: 0, errors: [], warnings: [], sample: [], committed: false };
    if (miss.length) { report.errors.push({ row: 1, message: `Map a column for: ${miss.join(', ')}` }); report.note = 'Mapping incomplete'; return report; }
    const get = (row: string[], key: string): string => { const c = mapping[key]; return c == null ? '' : clean(row[c]); };
    const raw = (row: string[], key: string): string => { const c = mapping[key]; return c == null ? '' : String(row[c] ?? '').trim(); };
    const ctx: Ctx = { rep: report, rows: s.table.rows, get, raw, o, actor, mapping };

    let outcome: { final: ImportReport };
    try {
      inTx(this.db, () => {
        if (s.kind === 'accounts') this.doAccounts(ctx);
        else if (s.kind === 'contacts') this.doContacts(ctx);
        else if (s.kind === 'items') this.doItems(ctx);
        else this.doOpening(ctx);
        report.failed = new Set(report.errors.filter((e) => e.row > 1).map((e) => e.row)).size;
        const fileLevel = report.errors.some((e) => e.row <= 1);
        const abort = fileLevel || (report.failed > 0 && !o.skipInvalid);
        if (abort) { report.created = 0; report.note = fileLevel ? 'Nothing imported: fix the file-level problem first' : 'Nothing imported: fix the listed rows (or choose "skip invalid rows")'; throw new Error(DRY); }
        if (!commit) { report.note = 'Preview only — nothing has been saved'; throw new Error(DRY); }
        this.audit.append(actor, 'import.commit', 'import', s.kind, { file: s.table.fileName, created: report.created, skipped: report.skipped, failed: report.failed });
        report.committed = true;
      });
    } catch (e) {
      if (!(e instanceof Error) || !e.message.includes(DRY)) throw e;
    }
    outcome = { final: report };
    if (!commit || !report.committed) report.committed = false;
    if (report.errors.length && report.created && !commit) report.note ??= 'Preview only — nothing has been saved';
    return outcome.final;
  }

  /** Runs `fn` for each row inside its own savepoint, so one bad row leaves no half-written data. */
  private each(c: Ctx, fn: (row: string[], n: number) => string | void, nums?: number[]): void {
    c.rows.forEach((row, i) => {
      const n = nums ? nums[i]! : i + 2;
      try {
        const summary = inTx(this.db, () => fn(row, n));
        if (summary) { c.rep.created++; if (c.rep.sample.length < 15) c.rep.sample.push({ row: n, summary }); }
      } catch (e) {
        if ((e as Error).message === SKIP) { c.rep.skipped++; return; }
        const m = e instanceof LedgerError ? e.message : (e as Error).message;
        c.rep.errors.push({ row: n, field: (e as { field?: string }).field, message: m });
      }
    });
  }

  private doAccounts(c: Ctx): void {
    const { get } = c;
    // parents may appear after their children: process rows ordered by depth of the parent chain within the file
    const byCode = new Map<string, number>();
    const dup = new Set<number>();
    c.rows.forEach((r, i) => { const k = get(r, 'code'); if (!k) return; if (byCode.has(k)) dup.add(i); else byCode.set(k, i); });
    const parentsInFile = new Set(c.rows.map((r) => get(r, 'parentCode')).filter(Boolean));
    const depth = (i: number, seen = new Set<number>()): number => {
      const p = get(c.rows[i]!, 'parentCode'); const pi = p ? byCode.get(p) : undefined;
      if (pi == null || seen.has(i)) return 0;
      return 1 + depth(pi, new Set(seen).add(i));
    };
    const order = c.rows.map((_, i) => i).sort((a, b) => depth(a) - depth(b) || a - b);
    const rows = order.map((i) => c.rows[i]!); const nums = order.map((i) => i + 2);
    this.each({ ...c, rows }, (row, n) => {
      const code = get(row, 'code'), nameAr = get(row, 'nameAr');
      if (!/^\d{1,12}$/.test(code)) throw fieldErr('code', 'Account code must be digits only');
      if (dup.has(n - 2)) throw fieldErr('code', `Code ${code} appears more than once in the file`);
      if (!nameAr) throw fieldErr('nameAr', 'Arabic name is required');
      if (this.db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(code)) { c.rep.warnings.push({ row: n, field: 'code', message: `Account ${code} already exists — skipped` }); throw new Error(SKIP); }
      const pc = get(row, 'parentCode');
      let parentId: number | undefined;
      if (pc) {
        const p = this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(pc) as { id: number } | undefined;
        if (!p) throw fieldErr('parentCode', `Parent account ${pc} does not exist (and is not an earlier row of this file)`);
        parentId = p.id;
      }
      const tv = get(row, 'type');
      let type = tv ? typeOf(tv) : null;
      if (tv && !type) throw fieldErr('type', `Unknown account type "${tv}" (use asset, liability, equity, revenue or expense)`);
      if (!parentId && !type) {
        type = ({ '1': 'asset', '2': 'liability', '3': 'equity', '4': 'revenue', '5': 'expense' } as Record<string, AccountType>)[code[0]!] ?? null;
        if (!type) throw fieldErr('type', 'Type is required for a top-level account');
        c.rep.warnings.push({ row: n, field: 'type', message: `Type taken from the first digit of the code: ${type}` });
      }
      const pv = get(row, 'postable');
      const flag = pv === '' ? null : parseBool(pv);
      if (pv !== '' && flag === null) throw fieldErr('postable', `Cannot read "${pv}" as yes/no`);
      const postable = flag ?? !parentsInFile.has(code);
      const a = this.accounts.create({ code, nameAr, nameEn: get(row, 'nameEn') || undefined, type: type ?? undefined, parentId, isPostable: postable }, c.actor);
      return `${a.code} ${a.nameAr}`;
    }, nums);
  }

  private doContacts(c: Ctx): void {
    const { get } = c; const seen = new Set<string>();
    this.each(c, (row, n) => {
      const nameAr = get(row, 'nameAr');
      if (!nameAr) throw fieldErr('nameAr', 'Arabic name is required');
      const kv = get(row, 'kind'); const kind = kv ? kindOf(kv) : 'customer';
      if (!kind) throw fieldErr('kind', `Unknown kind "${kv}" (customer, supplier or both)`);
      const code = get(row, 'code');
      if (code) {
        if (seen.has(code)) throw fieldErr('code', `Code ${code} appears more than once in the file`);
        seen.add(code);
        if (this.db.prepare('SELECT 1 FROM contacts WHERE code = ?').get(code)) { c.rep.warnings.push({ row: n, field: 'code', message: `Contact ${code} already exists — skipped` }); throw new Error(SKIP); }
      }
      const vat = get(row, 'vatNumber').replace(/\s/g, '');
      if (vat && !/^\d{10,15}$/.test(vat)) c.rep.warnings.push({ row: n, field: 'vatNumber', message: 'VAT number is not 10–15 digits — imported as written' });
      const email = get(row, 'email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fieldErr('email', `"${email}" is not an email address`);
      const lim = get(row, 'creditLimit'); const limit = lim ? parseDecimal(lim) : null;
      if (lim && (limit === null || limit.startsWith('-'))) throw fieldErr('creditLimit', `"${lim}" is not a valid amount`);
      const td = get(row, 'paymentTermsDays'); const terms = td ? parseDecimal(td) : null;
      if (td && (terms === null || !/^\d+$/.test(terms))) throw fieldErr('paymentTermsDays', `"${td}" is not a whole number of days`);
      const ct = this.contacts.create({ kind, code: code || undefined, nameAr, nameEn: get(row, 'nameEn') || undefined, vatNumber: vat || undefined, phone: get(row, 'phone') || undefined,
        email: email || undefined, address: c.raw(row, 'address') || undefined, creditLimit: limit ?? undefined, paymentTermsDays: terms ? Number(terms) : undefined }, c.actor);
      return `${ct.code} ${ct.nameAr}`;
    });
  }

  private doItems(c: Ctx): void {
    const { get } = c; const skus = new Set<string>(); const barcodes = new Set<string>();
    const mu = this.settings.base().minorUnits;
    const stockLines: { itemId: number; wh: number; qtyMilli: number; valueMinor: number; sku: string }[] = [];
    const date = c.o.date ?? this.defaultDate();
    this.each(c, (row, n) => {
      const sku = get(row, 'sku'), nameAr = get(row, 'nameAr');
      if (!sku) throw fieldErr('sku', 'SKU is required');
      if (!nameAr) throw fieldErr('nameAr', 'Arabic name is required');
      if (skus.has(sku)) throw fieldErr('sku', `SKU ${sku} appears more than once in the file`);
      skus.add(sku);
      if (this.db.prepare('SELECT 1 FROM items WHERE sku = ?').get(sku)) { c.rep.warnings.push({ row: n, field: 'sku', message: `Item ${sku} already exists — skipped` }); throw new Error(SKIP); }
      const barcode = get(row, 'barcode').replace(/\s/g, '');
      if (barcode) {
        if (barcodes.has(barcode)) throw fieldErr('barcode', `Barcode ${barcode} appears more than once in the file`);
        barcodes.add(barcode);
        if (this.db.prepare('SELECT 1 FROM items WHERE barcode = ?').get(barcode)) throw fieldErr('barcode', `Barcode ${barcode} belongs to another item`);
      }
      const num = (key: string, label: string, dp: number, max?: number): string | undefined => {
        const t = get(row, key); if (!t) return undefined;
        const v = parseDecimal(t);
        if (v === null || v.startsWith('-')) throw fieldErr(key, `${label}: "${t}" is not a valid non-negative number`);
        if ((v.split('.')[1] ?? '').length > dp) throw fieldErr(key, `${label}: "${t}" has more than ${dp} decimals`);
        if (max !== undefined && Number(v) > max) throw fieldErr(key, `${label}: "${t}" is above ${max}`);
        return v;
      };
      const price = num('salePrice', 'Sale price', mu), vat = num('vatPct', 'VAT %', 2, 100), reorder = num('reorderPoint', 'Reorder point', 3);
      const qty = num('openingQty', 'Opening quantity', 3), cost = num('openingCost', 'Opening unit cost', mu);
      const sv = get(row, 'isStock'); const isStock = sv === '' ? true : parseBool(sv);
      if (isStock === null) throw fieldErr('isStock', `Cannot read "${sv}" as yes/no`);
      if (qty && Number(qty) > 0) {
        if (!isStock) throw fieldErr('openingQty', 'A non-stock item cannot have an opening quantity');
        if (cost === undefined) throw fieldErr('openingCost', 'Opening unit cost is required when there is an opening quantity');
      }
      const whCode = get(row, 'warehouse');
      let wh: number | undefined;
      if (qty && Number(qty) > 0) {
        wh = whCode ? (this.db.prepare('SELECT id FROM warehouses WHERE code = ? AND is_active = 1').get(whCode) as { id: number } | undefined)?.id : this.inventory.defaultWarehouseId();
        if (!wh) throw fieldErr('warehouse', `Warehouse ${whCode} does not exist`);
      }
      const item = this.inventory.createItem({ sku, barcode: barcode || undefined, nameAr, nameEn: get(row, 'nameEn') || undefined, unit: get(row, 'unit') || undefined, isStock,
        salePrice: price, vatPct: vat, reorderPoint: reorder }, c.actor);
      if (wh && qty && cost !== undefined && Number(qty) > 0) {
        const qtyMilli = parseMoney(qty, 3);
        const value = Math.round(Number(BigInt(qtyMilli) * BigInt(parseMoney(cost, mu)) / 1000n));
        stockLines.push({ itemId: item.id, wh, qtyMilli, valueMinor: value, sku });
      }
      return `${item.sku} ${item.nameAr}${qty ? ` ×${qty}` : ''}`;
    });
    // stock is received only for rows that survived (a failed row's savepoint was rolled back before we got here)
    if (stockLines.length) {
      const total = stockLines.reduce((t, l) => t + l.valueMinor, 0);
      const oc = c.o.offsetAccountCode?.trim();
      if (!oc) { c.rep.errors.push({ row: 1, message: 'Opening stock needs an equity account for the other side of the entry — enter its code (e.g. opening balances / capital)' }); return; }
      const off = this.db.prepare('SELECT id, is_postable FROM accounts WHERE code = ?').get(oc) as { id: number; is_postable: number } | undefined;
      if (!off || !off.is_postable) { c.rep.errors.push({ row: 1, message: `Account ${oc} does not exist or is not a postable account` }); return; }
      const live = stockLines.filter((l) => this.db.prepare('SELECT 1 FROM items WHERE id = ?').get(l.itemId) && true);
      for (const l of live) this.inventory.receive({ itemId: l.itemId, warehouseId: l.wh, qtyMilli: l.qtyMilli, valueMinor: l.valueMinor, date, kind: 'adjustment', sourceType: 'opening_stock' });
      const value = live.reduce((t, l) => t + l.valueMinor, 0);
      if (value > 0) {
        const e = this.journal.postNow({ date, description: 'مخزون افتتاحي / Opening stock (import)', sourceType: 'opening', lines: [
          { accountId: this.settings.accountId('acc_inventory'), debitMinor: value, creditMinor: 0 }, { accountId: off.id, debitMinor: 0, creditMinor: value }] }, c.actor);
        c.rep.entryNo = e.entryNo; c.rep.totals = { debitMinor: value, creditMinor: value, stockValueMinor: value };
      }
      void total;
    }
  }

  private defaultDate(): string {
    const fy = this.db.prepare(`SELECT start_date FROM fiscal_years WHERE status = 'open' ORDER BY start_date LIMIT 1`).get() as { start_date: string } | undefined;
    if (!fy) throw badState('No open fiscal year');
    return fy.start_date;
  }

  private doOpening(c: Ctx): void {
    const { get } = c; const mu = this.settings.base().minorUnits; const seen = new Set<string>();
    const date = c.o.date ?? this.defaultDate();
    if (!parseDate(date)) { c.rep.errors.push({ row: 1, message: `Invalid date "${date}"` }); return; }
    if (this.db.prepare(`SELECT 1 FROM journal_entries WHERE source_type = 'opening' LIMIT 1`).get() && !c.o.allowSecondOpening) {
      c.rep.errors.push({ row: 1, message: 'An opening-balances entry already exists. Importing again would double the balances. Tick "allow a second opening entry" only if you are sure.' }); return;
    }
    const lines: { accountId: number; debitMinor: number; creditMinor: number; memo: string }[] = [];
    this.each(c, (row, n) => {
      const code = get(row, 'accountCode');
      if (!code) throw fieldErr('accountCode', 'Account code is required');
      if (seen.has(code)) throw fieldErr('accountCode', `Account ${code} appears more than once — combine its rows`);
      seen.add(code);
      const a = this.db.prepare('SELECT id, is_postable, is_active FROM accounts WHERE code = ?').get(code) as { id: number; is_postable: number; is_active: number } | undefined;
      if (!a) throw fieldErr('accountCode', `Account ${code} does not exist — import the chart of accounts first`);
      if (!a.is_postable || !a.is_active) throw fieldErr('accountCode', `Account ${code} is a group or inactive — balances go on postable accounts`);
      const amt = (key: string): number => {
        const t = get(row, key); if (!t) return 0;
        const v = parseDecimal(t);
        if (v === null) throw fieldErr(key, `"${t}" is not a valid amount`);
        if ((v.split('.')[1] ?? '').length > mu) throw fieldErr(key, `"${t}" has more than ${mu} decimals`);
        return parseMoney(v, mu);
      };
      let d = amt('debit'), cr = amt('credit'); const b = amt('balance');
      if (d < 0 || cr < 0) throw fieldErr('debit', 'Debit and credit must not be negative — use the other column or the signed balance column');
      if (b !== 0) { if (d || cr) throw fieldErr('balance', 'Use either debit/credit or balance in a row, not both'); if (b > 0) d = b; else cr = -b; }
      if (d && cr) { c.rep.warnings.push({ row: n, message: 'Both debit and credit given — the difference was used' }); if (d >= cr) { d -= cr; cr = 0; } else { cr -= d; d = 0; } }
      if (!d && !cr) { c.rep.warnings.push({ row: n, message: 'Zero balance — ignored' }); throw new Error(SKIP); }
      lines.push({ accountId: a.id, debitMinor: d, creditMinor: cr, memo: 'رصيد افتتاحي / Opening balance' });
      return `${code}: ${d ? 'Dr ' + d : 'Cr ' + cr}`;
    });
    const dr = lines.reduce((t, l) => t + l.debitMinor, 0), cr = lines.reduce((t, l) => t + l.creditMinor, 0);
    c.rep.totals = { debitMinor: dr, creditMinor: cr };
    if (!lines.length) { c.rep.errors.push({ row: 1, message: 'No usable balance rows' }); return; }
    if (c.rep.errors.length && !c.o.skipInvalid) return;
    if (dr !== cr) { c.rep.errors.push({ row: 1, message: `Debits and credits differ by ${(Math.abs(dr - cr) / 10 ** mu).toFixed(mu)} (${dr > cr ? 'debit' : 'credit'} is larger) — an opening entry must balance` }); return; }
    const e = this.journal.postNow({ date, description: 'أرصدة افتتاحية / Opening balances (import)', sourceType: 'opening', lines }, c.actor);
    c.rep.entryNo = e.entryNo;
  }
}

const SKIP = '__skip__';
interface Ctx { rep: ImportReport; rows: string[][]; get(r: string[], k: string): string; raw(r: string[], k: string): string; o: ImportOptions; actor: string; mapping: Record<string, number | null> }
function fieldErr(field: string, message: string): Error { return Object.assign(bad(message), { field }); }
