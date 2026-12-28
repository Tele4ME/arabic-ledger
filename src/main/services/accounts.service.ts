import type { DB } from '../db';
import type { Account, AccountType } from '../../shared/types';
import { AuditService } from './audit.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { parseCsv, toCsv } from '../util/csv';

interface AccountRow {
  id: number; code: string; name_ar: string; name_en: string | null; type: AccountType;
  parent_id: number | null; is_postable: number; is_active: number;
}
const toAccount = (r: AccountRow): Account => ({
  id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, type: r.type,
  parentId: r.parent_id, isPostable: !!r.is_postable, isActive: !!r.is_active
});
const TYPES: AccountType[] = ['asset', 'liability', 'equity', 'revenue', 'expense'];

export class AccountsService {
  constructor(private db: DB, private audit: AuditService) {}

  list(): Account[] {
    return (this.db.prepare('SELECT * FROM accounts ORDER BY code').all() as AccountRow[]).map(toAccount);
  }
  get(id: number): Account {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
    if (!r) throw notFound(`Account ${id}`);
    return toAccount(r);
  }
  /** Cumulative debit − credit over all posted entries. */
  balance(id: number): number {
    return (this.db.prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ?`
    ).get(id) as { b: number }).b;
  }
  private hasLines(id: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ? LIMIT 1').get(id);
  }

  create(input: { code: string; nameAr: string; nameEn?: string; type?: AccountType; parentId?: number; isPostable?: boolean }, actor = 'system'): Account {
    if (!/^\d{1,12}$/.test(input.code)) throw bad('Account code must be digits only');
    if (!input.nameAr?.trim()) throw bad('Arabic name is required');
    return inTx(this.db, () => {
      let type = input.type;
      if (input.parentId != null) {
        const p = this.get(input.parentId);
        if (p.isPostable) throw bad('Parent must be a group account');
        type = p.type;
      }
      if (!type || !TYPES.includes(type)) throw bad('Account type is required for a root account');
      const info = this.db.prepare(
        'INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES (?,?,?,?,?,?)'
      ).run(input.code, input.nameAr.trim(), input.nameEn?.trim() || null, type, input.parentId ?? null, input.isPostable === false ? 0 : 1);
      const acc = this.get(Number(info.lastInsertRowid));
      this.audit.append(actor, 'account.create', 'account', acc.id, { code: acc.code });
      return acc;
    });
  }

  update(id: number, patch: { nameAr?: string; nameEn?: string | null; isActive?: boolean; code?: string }, actor = 'system'): Account {
    return inTx(this.db, () => {
      const cur = this.get(id);
      if (patch.code !== undefined && patch.code !== cur.code) {
        if (this.hasLines(id)) throw badState('Account code cannot change once it has postings');
        if (!/^\d{1,12}$/.test(patch.code)) throw bad('Account code must be digits only');
      }
      if (patch.isActive === false && cur.isActive) this.assertCanDeactivate(id);
      this.db.prepare('UPDATE accounts SET code=?, name_ar=?, name_en=?, is_active=? WHERE id=?').run(
        patch.code ?? cur.code, patch.nameAr?.trim() || cur.nameAr,
        patch.nameEn === undefined ? cur.nameEn : patch.nameEn, (patch.isActive ?? cur.isActive) ? 1 : 0, id);
      this.audit.append(actor, 'account.update', 'account', id, patch);
      return this.get(id);
    });
  }

  private assertCanDeactivate(id: number): void {
    if (this.balance(id) !== 0) throw badState('Account has a non-zero balance');
    if (this.db.prepare('SELECT 1 FROM accounts WHERE parent_id = ? AND is_active = 1 LIMIT 1').get(id)) throw badState('Deactivate the child accounts first');
    if (this.db.prepare(`SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = ? AND e.status = 'draft' LIMIT 1`).get(id))
      throw badState('Account is used by draft entries');
  }

  /** Re-parent an account. The new parent must be a group of the same type; no cycles. */
  move(id: number, newParentId: number | null, actor = 'system'): Account {
    return inTx(this.db, () => {
      const acc = this.get(id);
      if (newParentId != null) {
        const parent = this.get(newParentId);
        if (parent.isPostable) throw bad('Parent must be a group account');
        if (parent.type !== acc.type) throw bad('Parent must have the same account type');
        for (let cur: Account | null = parent; cur; cur = cur.parentId ? this.get(cur.parentId) : null) {
          if (cur.id === id) throw bad('An account cannot be moved under its own descendant');
        }
      }
      this.db.prepare('UPDATE accounts SET parent_id = ? WHERE id = ?').run(newParentId, id);
      this.audit.append(actor, 'account.move', 'account', id, { newParentId });
      return this.get(id);
    });
  }

  exportCsv(): string {
    const byId = new Map(this.list().map((a) => [a.id, a]));
    return toCsv([['code', 'name_ar', 'name_en', 'type', 'parent_code', 'postable'],
      ...[...byId.values()].map((a) => [a.code, a.nameAr, a.nameEn ?? '', a.type, a.parentId ? byId.get(a.parentId)?.code ?? '' : '', a.isPostable ? 1 : 0])]);
  }

  /** Rows: code,name_ar,name_en,type,parent_code,postable. All-or-nothing; parents must precede children (or already exist). */
  importCsv(text: string, actor = 'system'): { created: number; skipped: number } {
    const rows = parseCsv(text);
    const head = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
    const col = (n: string) => head.indexOf(n);
    if (col('code') < 0 || col('name_ar') < 0) throw bad('CSV must have code and name_ar columns');
    return inTx(this.db, () => {
      let created = 0, skipped = 0;
      rows.forEach((r, i) => {
        const code = (r[col('code')] ?? '').trim();
        if (this.db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(code)) { skipped++; return; }
        const parentCode = (r[col('parent_code')] ?? '').trim();
        const parent = parentCode ? (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(parentCode) as { id: number } | undefined) : undefined;
        if (parentCode && !parent) throw bad(`Row ${i + 2}: parent ${parentCode} not found`);
        const postable = (r[col('postable')] ?? '1').trim() !== '0';
        try {
          this.create({ code, nameAr: r[col('name_ar')] ?? '', nameEn: r[col('name_en')], type: (r[col('type')] ?? '').trim() as AccountType,
            parentId: parent?.id, isPostable: postable }, actor);
        } catch (e) { throw bad(`Row ${i + 2}: ${(e as LedgerError).message}`); }
        created++;
      });
      return { created, skipped };
    });
  }

  // ───────────── cost centers ─────────────
  listCostCenters(): { id: number; code: string; nameAr: string; nameEn: string | null; parentId: number | null }[] {
    return (this.db.prepare('SELECT id, code, name_ar, name_en, parent_id FROM cost_centers ORDER BY code').all() as
      { id: number; code: string; name_ar: string; name_en: string | null; parent_id: number | null }[])
      .map((r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, parentId: r.parent_id }));
  }
  createCostCenter(i: { code: string; nameAr: string; nameEn?: string; parentId?: number }) {
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Code and Arabic name are required');
    return inTx(this.db, () => {
      const r = this.db.prepare('INSERT INTO cost_centers(code,name_ar,name_en,parent_id) VALUES (?,?,?,?)').run(i.code.trim(), i.nameAr.trim(), i.nameEn ?? null, i.parentId ?? null);
      return { id: Number(r.lastInsertRowid) };
    });
  }
}
