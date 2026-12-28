import type { DB } from '../db';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { bad, badState, notFound, inTx } from './errors';
import { addDays, isIsoDate } from '../util/dates';

export interface FiscalYear { id: number; name: string; startDate: string; endDate: string; status: 'open' | 'closed' }
interface Row { id: number; name: string; start_date: string; end_date: string; status: 'open' | 'closed' }
const toFy = (r: Row): FiscalYear => ({ id: r.id, name: r.name, startDate: r.start_date, endDate: r.end_date, status: r.status });

export class PeriodsService {
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private audit: AuditService) {}

  list(): FiscalYear[] {
    return (this.db.prepare('SELECT * FROM fiscal_years ORDER BY start_date').all() as Row[]).map(toFy);
  }

  create(i: { name: string; startDate: string; endDate: string }, actor = 'system'): FiscalYear {
    if (!isIsoDate(i.startDate) || !isIsoDate(i.endDate) || i.endDate <= i.startDate) throw bad('Invalid fiscal year dates');
    return inTx(this.db, () => {
      const overlap = this.db.prepare('SELECT 1 FROM fiscal_years WHERE start_date <= ? AND end_date >= ?').get(i.endDate, i.startDate);
      if (overlap) throw bad('Fiscal year overlaps an existing year');
      const r = this.db.prepare('INSERT INTO fiscal_years(name,start_date,end_date) VALUES (?,?,?)').run(i.name.trim(), i.startDate, i.endDate);
      this.audit.append(actor, 'fiscalYear.create', 'fiscal_year', Number(r.lastInsertRowid), i);
      return toFy(this.db.prepare('SELECT * FROM fiscal_years WHERE id = ?').get(r.lastInsertRowid) as Row);
    });
  }

  /**
   * Year-end: (1) post a closing entry zeroing revenue/expense into retained earnings,
   * (2) carry every balance-sheet balance (per account and foreign currency) into the next year
   * as an opening entry, (3) lock the year. All-or-nothing.
   */
  closeYear(fyId: number, actor = 'system'): { closingEntryNo: string | null; openingEntryNo: string | null; nextYearId: number } {
    return inTx(this.db, () => {
      const fy = this.db.prepare('SELECT * FROM fiscal_years WHERE id = ?').get(fyId) as Row | undefined;
      if (!fy) throw notFound('Fiscal year');
      if (fy.status !== 'open') throw badState('Fiscal year is already closed');
      if ((this.db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE fiscal_year_id = ? AND status = 'draft'`).get(fyId) as { n: number }).n)
        throw badState('Post or delete all draft entries before closing the year');

      const nextStart = addDays(fy.end_date, 1);
      let next = this.db.prepare('SELECT * FROM fiscal_years WHERE start_date = ?').get(nextStart) as Row | undefined;
      if (!next) {
        const end = `${Number(fy.end_date.slice(0, 4)) + 1}${fy.end_date.slice(4)}`;
        let name = `FY ${nextStart.slice(0, 4)}`;
        if (this.db.prepare('SELECT 1 FROM fiscal_years WHERE name = ?').get(name)) name = `${name} (${nextStart})`;
        const r = this.db.prepare('INSERT INTO fiscal_years(name,start_date,end_date) VALUES (?,?,?)').run(name, nextStart, end);
        next = this.db.prepare('SELECT * FROM fiscal_years WHERE id = ?').get(r.lastInsertRowid) as Row;
      } else if (next.status !== 'open') throw badState('The next fiscal year is closed');

      // 1) closing entry
      const pl = this.db.prepare(
        `SELECT a.id AS account_id, SUM(l.debit_minor - l.credit_minor) AS bal
           FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.fiscal_year_id = ?
           JOIN accounts a ON a.id = l.account_id AND a.type IN ('revenue','expense')
          GROUP BY a.id HAVING bal <> 0 ORDER BY a.code`
      ).all(fyId) as { account_id: number; bal: number }[];
      let closingNo: string | null = null;
      if (pl.length) {
        const lines: MinorLine[] = pl.map((r) => ({ accountId: r.account_id, debitMinor: r.bal < 0 ? -r.bal : 0, creditMinor: r.bal > 0 ? r.bal : 0 }));
        const net = pl.reduce((s, r) => s + r.bal, 0); // > 0 = net loss
        const re = this.settings.accountId('acc_retained');
        lines.push({ accountId: re, debitMinor: net > 0 ? net : 0, creditMinor: net < 0 ? -net : 0 });
        closingNo = this.journal.postNow({ date: fy.end_date, description: `Closing entry ${fy.name}`, lines, sourceType: 'closing' }, actor).entryNo;
      }

      // 2) opening entry in the next year
      const groups = this.db.prepare(
        `SELECT a.id AS account_id, l.orig_currency AS cur, SUM(l.debit_minor - l.credit_minor) AS base,
                SUM(CASE WHEN l.orig_currency IS NULL THEN 0 WHEN l.debit_minor > 0 THEN l.orig_amount_minor ELSE -l.orig_amount_minor END) AS foreign_bal
           FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.fiscal_year_id = ?
           JOIN accounts a ON a.id = l.account_id AND a.type IN ('asset','liability','equity')
          GROUP BY a.id, l.orig_currency HAVING base <> 0 ORDER BY a.code`
      ).all(fyId) as { account_id: number; cur: string | null; base: number; foreign_bal: number }[];
      let openingNo: string | null = null;
      if (groups.length) {
        const lines: MinorLine[] = groups.map((g) => {
          const tagged = g.cur && g.foreign_bal !== 0 && (g.foreign_bal > 0) === (g.base > 0);
          return {
            accountId: g.account_id, debitMinor: g.base > 0 ? g.base : 0, creditMinor: g.base < 0 ? -g.base : 0,
            origCurrency: tagged ? g.cur : null, origAmountMinor: tagged ? Math.abs(g.foreign_bal) : null,
            fxRateE8: tagged ? Math.round((Math.abs(g.base) / Math.abs(g.foreign_bal)) * 1e8) : null
          };
        });
        openingNo = this.journal.postNow({ date: next.start_date, description: `Opening balances ${next.name}`, lines, sourceType: 'opening' }, actor).entryNo;
      }

      // 3) lock
      this.db.prepare(`UPDATE fiscal_years SET status = 'closed' WHERE id = ?`).run(fyId);
      this.audit.append(actor, 'fiscalYear.close', 'fiscal_year', fyId, { closingNo, openingNo });
      return { closingEntryNo: closingNo, openingEntryNo: openingNo, nextYearId: next.id };
    });
  }
}
