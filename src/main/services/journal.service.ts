import type { DB } from '../db';
import { idOfRow } from '../db/rowid';
import type { JournalEntry, JournalEntryInput, JournalLine } from '../../shared/types';
import { parseMoney, parseRate, fxConvert } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { isIsoDate } from '../util/dates';
import { nextNumber } from '../util/sequence';

/** A line already expressed in integer base-currency minor units. Other services post through this. */
export interface MinorLine {
  accountId: number; debitMinor: number; creditMinor: number;
  costCenterId?: number | null; memo?: string;
  origCurrency?: string | null; origAmountMinor?: number | null; fxRateE8?: number | null;
}
export interface MinorEntry {
  date: string; description: string; lines: MinorLine[];
  sourceType?: string; sourceId?: string | null; reversalOfId?: string | null;
}
export interface EntryFilter {
  status?: 'draft' | 'posted'; from?: string; to?: string; accountId?: number;
  search?: string; sourceType?: string; limit?: number; offset?: number;
}
export interface EntrySummary {
  id: string; entryNo: string; date: string; description: string;
  status: 'draft' | 'posted'; sourceType: string | null; totalMinor: number;
}

interface EntryRow {
  id: string; entry_no: string; entry_date: string; description: string; status: 'draft' | 'posted';
  fiscal_year_id: number; source_type: string | null; source_id: string | null; reversal_of_id: string | null;
}
interface LineRow {
  id: number; line_no: number; account_id: number; cost_center_id: number | null;
  debit_minor: number; credit_minor: number; memo: string;
  orig_currency: string | null; orig_amount_minor: number | null; fx_rate_e8: number | null;
}

export class JournalService {
  constructor(private db: DB, private audit: AuditService, private settings: SettingsService) {}

  // ───────────── creation ─────────────

  /** Public path: decimal-string lines (UI / API). */
  createDraft(input: JournalEntryInput, actor = 'system'): JournalEntry {
    return this.insertDraft(this.toMinor(input), actor);
  }

  /** Decimal-string variant of postNow (recurring entries, API). */
  postInput(input: JournalEntryInput, actor = 'system'): JournalEntry {
    return this.postNow(this.toMinor(input), actor);
  }

  /** Checks a template/input without saving: line shape, accounts exist and are postable, entry balances. */
  validateInput(input: JournalEntryInput): void {
    const e = this.toMinor(input);
    this.validate(e);
    for (const l of e.lines) {
      const a = this.db.prepare('SELECT is_postable, is_active FROM accounts WHERE id = ?').get(l.accountId) as { is_postable: number; is_active: number } | undefined;
      if (!a) throw notFound(`Account ${l.accountId}`);
      if (!a.is_postable || !a.is_active) throw new LedgerError('LEDGER_ACCOUNT_NOT_POSTABLE', 'Account is a group or inactive');
    }
    const diff = e.lines.reduce((s, l) => s + l.debitMinor - l.creditMinor, 0);
    if (diff !== 0) throw new LedgerError('LEDGER_UNBALANCED', 'Total debits must equal total credits');
  }

  /** Creates and posts atomically — used by every module that books to the ledger. */
  postNow(entry: MinorEntry, actor = 'system'): JournalEntry {
    return inTx(this.db, () => this.post(this.insertDraft(entry, actor).id, actor));
  }

  insertDraft(e: MinorEntry, actor = 'system'): JournalEntry {
    this.validate(e);
    return inTx(this.db, () => {
      const fyId = this.fiscalYearFor(e.date);
      const entryNo = this.nextEntryNo(e.date.slice(0, 4));
      const res = this.db.prepare(
        `INSERT INTO journal_entries(entry_no,entry_date,description,fiscal_year_id,source_type,source_id,reversal_of_id,created_by)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(entryNo, e.date, e.description, fyId, e.sourceType ?? 'manual', e.sourceId ?? null, e.reversalOfId ?? null, actor);
      const id = idOfRow(this.db, 'journal_entries', res.lastInsertRowid);
      this.writeLines(id, e.lines);
      this.audit.append(actor, 'journal.createDraft', 'journal_entry', id, { entryNo, source: e.sourceType ?? 'manual' });
      return this.get(id);
    });
  }

  updateDraft(id: string, input: JournalEntryInput, actor = 'system'): JournalEntry {
    const e = this.toMinor(input);
    this.validate(e);
    return inTx(this.db, () => {
      const cur = this.header(id);
      if (cur.status !== 'draft') throw new LedgerError('LEDGER_POSTED_IMMUTABLE', 'Only draft entries can be edited');
      this.db.prepare('UPDATE journal_entries SET entry_date=?, description=?, fiscal_year_id=? WHERE id=?')
        .run(e.date, e.description, this.fiscalYearFor(e.date), id);
      this.db.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(id);
      this.writeLines(id, e.lines);
      this.audit.append(actor, 'journal.updateDraft', 'journal_entry', id);
      return this.get(id);
    });
  }

  deleteDraft(id: string, actor = 'system'): void {
    inTx(this.db, () => {
      if (this.header(id).status !== 'draft') throw new LedgerError('LEDGER_POSTED_IMMUTABLE', 'Posted entries cannot be deleted — reverse them');
      this.db.prepare('DELETE FROM journal_entries WHERE id = ?').run(id);
      this.audit.append(actor, 'journal.deleteDraft', 'journal_entry', id);
    });
  }

  /** The database triggers enforce balance / period / account rules; here we only translate errors. */
  post(entryId: string, actor = 'system'): JournalEntry {
    return inTx(this.db, () => {
      this.db.prepare(
        `UPDATE journal_entries SET status='posted', posted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`
      ).run(entryId);
      this.audit.append(actor, 'journal.post', 'journal_entry', entryId);
      return this.get(entryId);
    });
  }

  /** Posted entries are never edited: a reversal is a new posted entry with sides swapped (FX tags preserved). */
  reverse(entryId: string, date: string, actor = 'system'): JournalEntry {
    return inTx(this.db, () => {
      const orig = this.get(entryId);
      if (orig.status !== 'posted') throw badState('Only posted entries can be reversed');
      if (this.db.prepare('SELECT 1 FROM journal_entries WHERE reversal_of_id = ?').get(entryId)) throw badState(`${orig.entryNo} is already reversed`);
      const draft = this.insertDraft({
        date, description: `Reversal of ${orig.entryNo}`, sourceType: 'reversal', sourceId: orig.id, reversalOfId: orig.id,
        lines: orig.lines.map((l) => ({
          accountId: l.accountId, debitMinor: l.creditMinor, creditMinor: l.debitMinor, costCenterId: l.costCenterId,
          memo: l.memo, origCurrency: l.origCurrency, origAmountMinor: l.origAmountMinor, fxRateE8: l.fxRateE8
        }))
      }, actor);
      return this.post(draft.id, actor);
    });
  }

  // ───────────── queries ─────────────

  get(entryId: string): JournalEntry {
    const e = this.header(entryId);
    const lines = (this.db.prepare('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY line_no').all(entryId) as LineRow[])
      .map((l): JournalLine => ({
        id: l.id, lineNo: l.line_no, accountId: l.account_id, costCenterId: l.cost_center_id,
        debitMinor: l.debit_minor, creditMinor: l.credit_minor, memo: l.memo,
        origCurrency: l.orig_currency, origAmountMinor: l.orig_amount_minor, fxRateE8: l.fx_rate_e8
      }));
    return {
      id: e.id, entryNo: e.entry_no, date: e.entry_date, description: e.description, status: e.status,
      fiscalYearId: e.fiscal_year_id, sourceType: e.source_type, sourceId: e.source_id, reversalOfId: e.reversal_of_id, lines
    };
  }

  list(f: EntryFilter = {}): { rows: EntrySummary[]; total: number } {
    const where: string[] = []; const args: unknown[] = [];
    if (f.status) { where.push('e.status = ?'); args.push(f.status); }
    if (f.from) { where.push('e.entry_date >= ?'); args.push(f.from); }
    if (f.to) { where.push('e.entry_date <= ?'); args.push(f.to); }
    if (f.sourceType) { where.push('e.source_type = ?'); args.push(f.sourceType); }
    if (f.accountId) { where.push('EXISTS (SELECT 1 FROM journal_lines x WHERE x.entry_id = e.id AND x.account_id = ?)'); args.push(f.accountId); }
    if (f.search) { where.push('(e.entry_no LIKE ? OR e.description LIKE ?)'); args.push(`%${f.search}%`, `%${f.search}%`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM journal_entries e ${w}`).get(...args) as { n: number }).n;
    const rows = (this.db.prepare(
      `SELECT e.id, e.entry_no, e.entry_date, e.description, e.status, e.source_type,
              COALESCE((SELECT SUM(debit_minor) FROM journal_lines WHERE entry_id = e.id), 0) AS total_minor
         FROM journal_entries e ${w} ORDER BY e.entry_date DESC, e.id DESC LIMIT ? OFFSET ?`
    ).all(...args, Math.min(f.limit ?? 100, 500), f.offset ?? 0) as
      { id: string; entry_no: string; entry_date: string; description: string; status: 'draft' | 'posted'; source_type: string | null; total_minor: number }[])
      .map((r): EntrySummary => ({ id: r.id, entryNo: r.entry_no, date: r.entry_date, description: r.description, status: r.status, sourceType: r.source_type, totalMinor: r.total_minor }));
    return { rows, total };
  }

  // ───────────── internals ─────────────

  private header(id: string): EntryRow {
    const e = this.db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(id) as EntryRow | undefined;
    if (!e) throw notFound(`Entry ${id}`);
    return e;
  }

  private fiscalYearFor(date: string): number {
    const fy = this.db.prepare(`SELECT id FROM fiscal_years WHERE status = 'open' AND ? BETWEEN start_date AND end_date`).get(date) as { id: number } | undefined;
    if (!fy) throw new LedgerError('LEDGER_NO_OPEN_YEAR', `No open fiscal year covers ${date}`);
    return fy.id;
  }

  private validate(e: MinorEntry): void {
    if (!isIsoDate(e.date)) throw bad('Date must be a valid yyyy-mm-dd');
    if (e.lines.length < 2) throw new LedgerError('LEDGER_TOO_FEW_LINES', 'Entry needs at least two lines');
    e.lines.forEach((l, i) => {
      if (!Number.isSafeInteger(l.debitMinor) || !Number.isSafeInteger(l.creditMinor)) throw bad(`Line ${i + 1}: invalid amount`);
      if ((l.debitMinor > 0) === (l.creditMinor > 0)) throw bad(`Line ${i + 1}: use either a debit or a credit amount`);
    });
  }

  private writeLines(entryId: string, lines: MinorLine[]): void {
    const ins = this.db.prepare(
      `INSERT INTO journal_lines(entry_id,line_no,account_id,cost_center_id,debit_minor,credit_minor,orig_currency,orig_amount_minor,fx_rate_e8,memo)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    );
    lines.forEach((l, i) => ins.run(entryId, i + 1, l.accountId, l.costCenterId ?? null, l.debitMinor, l.creditMinor,
      l.origCurrency ?? null, l.origAmountMinor ?? null, l.fxRateE8 ?? null, l.memo ?? ''));
  }

  private toMinor(input: JournalEntryInput): MinorEntry {
    const base = this.settings.base();
    const lines = input.lines.map((l, i): MinorLine => {
      try {
        const amountStr = l.debit && l.debit !== '0' ? l.debit : l.credit;
        const isDebit = !!l.debit && l.debit !== '0';
        if (isDebit === (!!l.credit && l.credit !== '0')) throw new Error('use either a debit or a credit amount');
        const foreign = !!l.currency && l.currency !== base.code;
        const mu = foreign ? this.settings.minorUnits(l.currency as string) : base.minorUnits;
        const amount = parseMoney(amountStr as string, mu);
        if (!foreign) return { accountId: l.accountId, debitMinor: isDebit ? amount : 0, creditMinor: isDebit ? 0 : amount, costCenterId: l.costCenterId, memo: l.memo };
        const rate = l.fxRate ? parseRate(l.fxRate) : this.settings.rate(l.currency as string, input.date);
        const baseAmt = fxConvert(amount, mu, base.minorUnits, rate);
        return {
          accountId: l.accountId, debitMinor: isDebit ? baseAmt : 0, creditMinor: isDebit ? 0 : baseAmt, costCenterId: l.costCenterId,
          memo: l.memo, origCurrency: l.currency, origAmountMinor: amount, fxRateE8: rate
        };
      } catch (e) {
        if (e instanceof LedgerError) throw e;
        throw bad(`Line ${i + 1}: ${(e as Error).message}`);
      }
    });
    return { date: input.date, description: input.description, lines, sourceType: input.sourceType, sourceId: input.sourceId };
  }

  private nextEntryNo(year: string): string {
    return nextNumber(this.db, 'journal_entry', `JE-${year}`);   // per-terminal sequence → unique across offline tills
  }
}
