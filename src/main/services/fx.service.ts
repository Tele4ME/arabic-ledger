import type { DB } from '../db';
import { fxConvert, parseRate } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { bad, inTx } from './errors';
import { isIsoDate } from '../util/dates';

export class FxService {
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private audit: AuditService) {}

  currencies() {
    return (this.db.prepare('SELECT code, name_ar, name_en, minor_units FROM currencies ORDER BY code').all() as
      { code: string; name_ar: string; name_en: string; minor_units: number }[])
      .map((c) => ({ code: c.code, nameAr: c.name_ar, nameEn: c.name_en, minorUnits: c.minor_units }));
  }

  rates(currency?: string) {
    const rows = currency
      ? this.db.prepare('SELECT currency, rate_date, rate_e8 FROM exchange_rates WHERE currency = ? ORDER BY rate_date DESC').all(currency)
      : this.db.prepare('SELECT currency, rate_date, rate_e8 FROM exchange_rates ORDER BY rate_date DESC, currency').all();
    return (rows as { currency: string; rate_date: string; rate_e8: number }[]).map((r) => ({ currency: r.currency, date: r.rate_date, rateE8: r.rate_e8 }));
  }

  /** rate = units of base currency per 1 unit of `currency`, as a decimal string (max 8 decimals). */
  setRate(currency: string, date: string, rate: string, actor = 'system'): void {
    if (currency === this.settings.base().code) throw bad('The base currency always has rate 1');
    if (!isIsoDate(date)) throw bad('Invalid date');
    this.settings.minorUnits(currency); // validates currency exists
    const e8 = parseRate(rate);
    this.db.prepare(
      'INSERT INTO exchange_rates(currency,rate_date,rate_e8) VALUES (?,?,?) ON CONFLICT(currency,rate_date) DO UPDATE SET rate_e8 = excluded.rate_e8'
    ).run(currency, date, e8);
    this.audit.append(actor, 'fx.setRate', 'exchange_rate', `${currency}@${date}`, { rateE8: e8 });
  }

  /**
   * Unrealised FX revaluation of every foreign-currency balance (AR, AP, bank…) as of `asOf`.
   * Idempotent: adjustment lines carry the currency tag with a zero foreign amount, so a second run
   * only books the incremental difference. Optionally reverses on `autoReverseOn` (typical month-end practice).
   */
  revalue(asOf: string, actor = 'system', autoReverseOn?: string): { entryNo: string | null; reversalNo: string | null; adjustments: { accountId: number; currency: string; adjustmentMinor: number }[] } {
    if (!isIsoDate(asOf)) throw bad('Invalid date');
    return inTx(this.db, () => {
      const fy = this.db.prepare(`SELECT id FROM fiscal_years WHERE status = 'open' AND ? BETWEEN start_date AND end_date`).get(asOf) as { id: number } | undefined;
      if (!fy) throw bad('No open fiscal year covers this date');
      const base = this.settings.base();
      const groups = this.db.prepare(
        `SELECT l.account_id, l.orig_currency AS cur, SUM(l.debit_minor - l.credit_minor) AS base_bal,
                SUM(CASE WHEN l.debit_minor > 0 THEN l.orig_amount_minor ELSE -l.orig_amount_minor END) AS foreign_bal
           FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.fiscal_year_id = ? AND e.entry_date <= ?
          WHERE l.orig_currency IS NOT NULL GROUP BY l.account_id, l.orig_currency`
      ).all(fy.id, asOf) as { account_id: number; cur: string; base_bal: number; foreign_bal: number }[];

      const lines: MinorLine[] = []; const adjustments: { accountId: number; currency: string; adjustmentMinor: number }[] = [];
      let gain = 0, loss = 0;
      for (const g of groups) {
        const rate = this.settings.rate(g.cur, asOf);
        const target = fxConvert(g.foreign_bal, this.settings.minorUnits(g.cur), base.minorUnits, rate);
        const adj = target - g.base_bal;
        if (adj === 0) continue;
        lines.push({ accountId: g.account_id, debitMinor: adj > 0 ? adj : 0, creditMinor: adj < 0 ? -adj : 0, origCurrency: g.cur, origAmountMinor: 0, fxRateE8: rate, memo: 'FX revaluation' });
        adjustments.push({ accountId: g.account_id, currency: g.cur, adjustmentMinor: adj });
        if (adj > 0) gain += adj; else loss += -adj;
      }
      if (!lines.length) return { entryNo: null, reversalNo: null, adjustments };
      if (gain) lines.push({ accountId: this.settings.accountId('acc_fx_gain'), debitMinor: 0, creditMinor: gain, memo: 'Unrealised FX gain' });
      if (loss) lines.push({ accountId: this.settings.accountId('acc_fx_loss'), debitMinor: loss, creditMinor: 0, memo: 'Unrealised FX loss' });
      const e = this.journal.postNow({ date: asOf, description: `FX revaluation as of ${asOf}`, lines, sourceType: 'revaluation' }, actor);
      const reversalNo = autoReverseOn ? this.journal.reverse(e.id, autoReverseOn, actor).entryNo : null;
      return { entryNo: e.entryNo, reversalNo, adjustments };
    });
  }
}
