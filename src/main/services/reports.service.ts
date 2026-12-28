import type { DB } from '../db';
import type { AccountType, TrialBalance, TrialBalanceRow } from '../../shared/types';
import { mulDivRound, parseMoney } from '../../shared/money';
import { SettingsService } from './settings.service';
import { LedgerError, bad } from './errors';
import { daysBetween, today, addDays, addMonths } from '../util/dates';
import { fxConvert } from '../../shared/money';

interface Fy { id: number; name: string; start: string; end: string; status: string }
interface AccRow { id: number; code: string; name_ar: string; name_en: string | null; type: AccountType }
export interface AmountRow { accountId: number; code: string; nameAr: string; nameEn: string | null; amountMinor: number }

export class ReportsService {
  constructor(private db: DB, private settings: SettingsService) {}

  // ───────────── helpers ─────────────
  fiscalYear(o: { fiscalYearId?: number; date?: string } = {}): Fy {
    const q = o.fiscalYearId != null ? this.db.prepare('SELECT * FROM fiscal_years WHERE id = ?').get(o.fiscalYearId)
      : o.date ? this.db.prepare('SELECT * FROM fiscal_years WHERE ? BETWEEN start_date AND end_date').get(o.date)
      : this.db.prepare(`SELECT * FROM fiscal_years ORDER BY (status = 'open') DESC, start_date DESC LIMIT 1`).get();
    const r = q as { id: number; name: string; start_date: string; end_date: string; status: string } | undefined;
    if (!r) throw new LedgerError('LEDGER_NO_OPEN_YEAR', 'No fiscal year found');
    return { id: r.id, name: r.name, start: r.start_date, end: r.end_date, status: r.status };
  }
  private accounts(): Map<number, AccRow> {
    return new Map((this.db.prepare('SELECT id, code, name_ar, name_en, type FROM accounts').all() as AccRow[]).map((a) => [a.id, a]));
  }
  /** A cost center and everything below it. */
  costCenterScope(id: number): number[] {
    if (!this.db.prepare('SELECT 1 FROM cost_centers WHERE id = ?').get(id)) throw bad('Cost center not found');
    return (this.db.prepare(`WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT c.id FROM cost_centers c JOIN t ON c.parent_id = t.id) SELECT id FROM t`).all(id) as { id: number }[]).map((r) => r.id);
  }
  /** fyId = null: by date only, across fiscal years (comparatives); costCenterId: only lines tagged with that center or its children. */
  private movements(fyId: number | null, o: { from?: string; to?: string; excludeSources?: string[]; costCenterId?: number } = {}): Map<number, { debit: number; credit: number }> {
    const w = [`e.status = 'posted'`]; const a: unknown[] = [];
    if (fyId != null) { w.push('e.fiscal_year_id = ?'); a.push(fyId); }
    if (o.costCenterId != null) { const ids = this.costCenterScope(o.costCenterId); w.push(`l.cost_center_id IN (${ids.map(() => '?').join(',')})`); a.push(...ids); }
    if (o.from) { w.push('e.entry_date >= ?'); a.push(o.from); }
    if (o.to) { w.push('e.entry_date <= ?'); a.push(o.to); }
    if (o.excludeSources?.length) { w.push(`COALESCE(e.source_type,'') NOT IN (${o.excludeSources.map(() => '?').join(',')})`); a.push(...o.excludeSources); }
    const rows = this.db.prepare(
      `SELECT l.account_id, SUM(l.debit_minor) AS d, SUM(l.credit_minor) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE ${w.join(' AND ')} GROUP BY l.account_id`
    ).all(...a) as { account_id: number; d: number; c: number }[];
    return new Map(rows.map((r) => [r.account_id, { debit: r.d, credit: r.c }]));
  }
  private rowsOf(types: AccountType[], mv: Map<number, { debit: number; credit: number }>, sign: 1 | -1): { rows: AmountRow[]; total: number } {
    const acc = this.accounts(); const rows: AmountRow[] = [];
    for (const [id, m] of mv) {
      const a = acc.get(id);
      if (!a || !types.includes(a.type)) continue;
      const amt = sign * (m.debit - m.credit);
      if (amt !== 0) rows.push({ accountId: id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, amountMinor: amt });
    }
    rows.sort((x, y) => x.code.localeCompare(y.code));
    return { rows, total: rows.reduce((s, r) => s + r.amountMinor, 0) };
  }

  // ───────────── statements ─────────────
  trialBalance(o: { fiscalYearId?: number; asOf?: string; costCenterId?: number } = {}): TrialBalance {
    const fy = this.fiscalYear(o);
    const asOf = o.asOf ?? fy.end;
    const acc = this.accounts();
    const rows: TrialBalanceRow[] = [];
    for (const [id, m] of this.movements(fy.id, { to: asOf, costCenterId: o.costCenterId })) {
      const a = acc.get(id) as AccRow;
      rows.push({ accountId: id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, type: a.type, debitMinor: m.debit, creditMinor: m.credit });
    }
    rows.sort((x, y) => x.code.localeCompare(y.code));
    const totalDebitMinor = rows.reduce((s, r) => s + r.debitMinor, 0);
    const totalCreditMinor = rows.reduce((s, r) => s + r.creditMinor, 0);
    return { fiscalYearId: fy.id, asOf, rows, totalDebitMinor, totalCreditMinor, balanced: totalDebitMinor === totalCreditMinor };
  }

  incomeStatement(o: { fiscalYearId?: number; from?: string; to?: string; costCenterId?: number } = {}) {
    const fy = this.fiscalYear(o);
    const from = o.from ?? fy.start, to = o.to ?? fy.end;
    const mv = this.movements(fy.id, { from, to, excludeSources: ['closing'], costCenterId: o.costCenterId });
    const revenue = this.rowsOf(['revenue'], mv, -1);
    const expenses = this.rowsOf(['expense'], mv, 1);
    return { fiscalYearId: fy.id, from, to, revenue, expenses, netIncomeMinor: revenue.total - expenses.total };
  }

  balanceSheet(o: { fiscalYearId?: number; asOf?: string; costCenterId?: number } = {}) {
    const fy = this.fiscalYear(o);
    const asOf = o.asOf ?? fy.end;
    const mv = this.movements(fy.id, { to: asOf, costCenterId: o.costCenterId });
    const assets = this.rowsOf(['asset'], mv, 1);
    const liabilities = this.rowsOf(['liability'], mv, -1);
    const equity = this.rowsOf(['equity'], mv, -1);
    const earnings = this.rowsOf(['revenue', 'expense'], mv, -1).total; // zero once the year is closed
    return {
      fiscalYearId: fy.id, asOf, assets, liabilities, equity, currentEarningsMinor: earnings,
      totalLiabilitiesAndEquityMinor: liabilities.total + equity.total + earnings,
      balanced: assets.total === liabilities.total + equity.total + earnings
    };
  }

  generalLedger(o: { accountId: number; fiscalYearId?: number; from?: string; to?: string; costCenterId?: number }) {
    const ccIds = o.costCenterId != null ? this.costCenterScope(o.costCenterId) : null;
    const ccSql = ccIds ? ` AND l.cost_center_id IN (${ccIds.join(',')})` : '';
    const fy = this.fiscalYear(o);
    const from = o.from ?? fy.start, to = o.to ?? fy.end;
    const acc = this.accounts().get(o.accountId);
    if (!acc) throw bad('Account not found');
    const opening = (this.db.prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor),0) AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.status='posted' AND e.fiscal_year_id = ? AND e.entry_date < ?${ccSql}`
    ).get(o.accountId, fy.id, from) as { b: number }).b;
    const rows = this.db.prepare(
      `SELECT e.id AS entry_id, e.entry_no, e.entry_date, e.description, l.memo, l.debit_minor, l.credit_minor
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.status='posted' AND e.fiscal_year_id = ? AND e.entry_date BETWEEN ? AND ?${ccSql}
        ORDER BY e.entry_date, e.id, l.line_no`
    ).all(o.accountId, fy.id, from, to) as { entry_id: number; entry_no: string; entry_date: string; description: string; memo: string; debit_minor: number; credit_minor: number }[];
    let running = opening, totalDebit = 0, totalCredit = 0;
    const lines = rows.map((r) => {
      running += r.debit_minor - r.credit_minor; totalDebit += r.debit_minor; totalCredit += r.credit_minor;
      return { entryId: r.entry_id, entryNo: r.entry_no, date: r.entry_date, description: r.memo || r.description, debitMinor: r.debit_minor, creditMinor: r.credit_minor, balanceMinor: running };
    });
    return { account: { id: acc.id, code: acc.code, nameAr: acc.name_ar, nameEn: acc.name_en, type: acc.type }, from, to, openingMinor: opening, lines, totalDebitMinor: totalDebit, totalCreditMinor: totalCredit, closingMinor: running };
  }

  /** Direct-method cash flow: every non-cash leg of an entry that touches a cash/bank account is a cash inflow (credit) or outflow (debit). */
  cashFlow(o: { fiscalYearId?: number; from?: string; to?: string } = {}) {
    const fy = this.fiscalYear(o);
    const from = o.from ?? fy.start, to = o.to ?? fy.end;
    const cashIds = (this.settings.get('cash_account_codes') ?? '').split(',').map((c) => c.trim()).filter(Boolean)
      .map((code) => (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id).filter((x): x is number => x != null);
    if (!cashIds.length) throw bad('No cash accounts configured (setting cash_account_codes)');
    const ph = cashIds.map(() => '?').join(',');
    const cashBal = (extra: string, args: unknown[]) => (this.db.prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor),0) AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
        WHERE e.status='posted' AND e.fiscal_year_id = ? AND l.account_id IN (${ph}) ${extra}`
    ).get(fy.id, ...cashIds, ...args) as { b: number }).b;
    const opening = cashBal(`AND (e.entry_date < ? OR e.source_type = 'opening')`, [from]);
    const actualClosing = cashBal(`AND e.entry_date <= ?`, [to]);
    const legs = this.db.prepare(
      `SELECT a.id, a.code, a.name_ar, a.name_en, a.type, SUM(l.credit_minor - l.debit_minor) AS inflow
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted' AND e.fiscal_year_id = ?
              AND e.entry_date BETWEEN ? AND ? AND COALESCE(e.source_type,'') NOT IN ('opening','closing')
         JOIN accounts a ON a.id = l.account_id
        WHERE l.account_id NOT IN (${ph})
          AND l.entry_id IN (SELECT entry_id FROM journal_lines WHERE account_id IN (${ph}))
        GROUP BY a.id HAVING inflow <> 0 ORDER BY a.code`
    ).all(fy.id, from, to, ...cashIds, ...cashIds) as { id: number; code: string; name_ar: string; name_en: string | null; type: AccountType; inflow: number }[];
    const cats: Record<'operating' | 'investing' | 'financing', AmountRow[]> = { operating: [], investing: [], financing: [] };
    for (const g of legs) {
      const key = g.code.startsWith('12') ? 'investing' : g.type === 'equity' ? 'financing' : 'operating';
      cats[key].push({ accountId: g.id, code: g.code, nameAr: g.name_ar, nameEn: g.name_en, amountMinor: g.inflow });
    }
    const sections = (['operating', 'investing', 'financing'] as const).map((k) => ({ key: k, rows: cats[k], totalMinor: cats[k].reduce((s, r) => s + r.amountMinor, 0) }));
    const net = sections.reduce((s, c) => s + c.totalMinor, 0);
    return { fiscalYearId: fy.id, from, to, openingCashMinor: opening, sections, netChangeMinor: net, closingCashMinor: opening + net, reconciled: opening + net === actualClosing };
  }

  // ───────────── comparatives (step 0.13) ─────────────
  /** The comparison period for [from,to]: `previous` = the same number of days just before, `year` = the same dates one year earlier. */
  comparePeriod(from: string, to: string, mode: 'previous' | 'year'): { from: string; to: string } {
    if (from > to) throw bad('"From" is after "to"');
    if (mode === 'year') return { from: addMonths(from, -12), to: addMonths(to, -12) };
    const days = daysBetween(from, to) + 1;
    return { from: addDays(from, -days), to: addDays(from, -1) };
  }
  private diff(cur: number, prev: number) { return { changeMinor: cur - prev, changePct: prev !== 0 ? Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10 : null }; }
  /** Income statement for two periods side by side (periods may lie in different fiscal years). */
  incomeStatementComparative(o: { from?: string; to?: string; compare?: 'previous' | 'year' | 'custom'; compareFrom?: string; compareTo?: string; costCenterId?: number; fiscalYearId?: number } = {}) {
    const fy = this.fiscalYear(o);
    const from = o.from ?? fy.start, to = o.to ?? fy.end;
    const prev = o.compare === 'custom'
      ? (o.compareFrom && o.compareTo && o.compareFrom <= o.compareTo ? { from: o.compareFrom, to: o.compareTo } : (() => { throw bad('Comparison dates are required'); })())
      : this.comparePeriod(from, to, o.compare ?? 'previous');
    const mv = (f: string, t: string) => this.movements(null, { from: f, to: t, excludeSources: ['closing'], costCenterId: o.costCenterId });
    const cur = mv(from, to), old = mv(prev.from, prev.to);
    const section = (types: AccountType[], sign: 1 | -1) => {
      const a = this.rowsOf(types, cur, sign), b = this.rowsOf(types, old, sign);
      const prevBy = new Map(b.rows.map((r) => [r.accountId, r.amountMinor]));
      const curBy = new Map(a.rows.map((r) => [r.accountId, r.amountMinor]));
      const meta = new Map([...a.rows, ...b.rows].map((r) => [r.accountId, r]));
      const rows = [...meta.values()].sort((x, y) => x.code.localeCompare(y.code)).map((r) => {
        const c = curBy.get(r.accountId) ?? 0, p = prevBy.get(r.accountId) ?? 0;
        return { accountId: r.accountId, code: r.code, nameAr: r.nameAr, nameEn: r.nameEn, currentMinor: c, previousMinor: p, ...this.diff(c, p) };
      });
      return { rows, currentMinor: a.total, previousMinor: b.total, ...this.diff(a.total, b.total) };
    };
    const revenue = section(['revenue'], -1), expenses = section(['expense'], 1);
    const net = { currentMinor: revenue.currentMinor - expenses.currentMinor, previousMinor: revenue.previousMinor - expenses.previousMinor };
    return { current: { from, to }, previous: prev, costCenterId: o.costCenterId ?? null, revenue, expenses, net: { ...net, ...this.diff(net.currentMinor, net.previousMinor) } };
  }
  /** Balance sheet at two dates (each date uses its own fiscal year's ledger). */
  balanceSheetComparative(o: { asOf: string; compareAsOf?: string; costCenterId?: number }) {
    const prevDate = o.compareAsOf ?? addMonths(o.asOf, -12);
    const at = (d: string) => this.balanceSheet({ fiscalYearId: this.fiscalYear({ date: d }).id, asOf: d, costCenterId: o.costCenterId });
    const cur = at(o.asOf), old = at(prevDate);
    const sec = (k: 'assets' | 'liabilities' | 'equity') => {
      const meta = new Map([...cur[k].rows, ...old[k].rows].map((r) => [r.accountId, r]));
      const c = new Map(cur[k].rows.map((r) => [r.accountId, r.amountMinor])), p = new Map(old[k].rows.map((r) => [r.accountId, r.amountMinor]));
      const rows = [...meta.values()].sort((x, y) => x.code.localeCompare(y.code)).map((r) => ({ accountId: r.accountId, code: r.code, nameAr: r.nameAr, nameEn: r.nameEn,
        currentMinor: c.get(r.accountId) ?? 0, previousMinor: p.get(r.accountId) ?? 0, ...this.diff(c.get(r.accountId) ?? 0, p.get(r.accountId) ?? 0) }));
      return { rows, currentMinor: cur[k].total, previousMinor: old[k].total, ...this.diff(cur[k].total, old[k].total) };
    };
    return { asOf: o.asOf, compareAsOf: prevDate, assets: sec('assets'), liabilities: sec('liabilities'), equity: sec('equity'),
      earnings: { currentMinor: cur.currentEarningsMinor, previousMinor: old.currentEarningsMinor, ...this.diff(cur.currentEarningsMinor, old.currentEarningsMinor) },
      balanced: cur.balanced && old.balanced };
  }
  /** Revenue and expenses per cost center: one column per center (children roll up into their own column only), plus "unassigned". */
  incomeByCostCenter(o: { from?: string; to?: string; fiscalYearId?: number } = {}) {
    const fy = this.fiscalYear(o);
    const from = o.from ?? fy.start, to = o.to ?? fy.end;
    const centers = this.db.prepare('SELECT id, code, name_ar, name_en FROM cost_centers ORDER BY code').all() as { id: number; code: string; name_ar: string; name_en: string | null }[];
    const acc = this.accounts();
    const data = this.db.prepare(
      `SELECT l.account_id, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.entry_date BETWEEN ? AND ? AND COALESCE(e.source_type,'') <> 'closing'
         JOIN accounts a ON a.id = l.account_id AND a.type IN ('revenue','expense') GROUP BY l.account_id, l.cost_center_id`
    ).all(from, to) as { account_id: number; cc: number | null; net: number }[];
    const cols = [...centers.map((c) => ({ id: c.id as number | null, code: c.code, nameAr: c.name_ar, nameEn: c.name_en })), { id: null, code: '', nameAr: 'غير موزّع', nameEn: 'Unassigned' }];
    const key = (id: number | null) => (id == null ? 'none' : String(id));
    const build = (type: AccountType) => {
      const sign = type === 'revenue' ? -1 : 1;
      const byAcc = new Map<number, Record<string, number>>();
      for (const d of data) { const a = acc.get(d.account_id); if (!a || a.type !== type) continue; const r = byAcc.get(d.account_id) ?? {}; r[key(d.cc)] = (r[key(d.cc)] ?? 0) + sign * d.net; byAcc.set(d.account_id, r); }
      const rows = [...byAcc.entries()].map(([id, byCenter]) => { const a = acc.get(id) as AccRow; return { accountId: id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, byCenter, totalMinor: Object.values(byCenter).reduce((s, x) => s + x, 0) }; }).sort((x, y) => x.code.localeCompare(y.code));
      const totals: Record<string, number> = {};
      for (const r of rows) for (const [k, v] of Object.entries(r.byCenter)) totals[k] = (totals[k] ?? 0) + v;
      return { rows, totals, totalMinor: rows.reduce((s, r) => s + r.totalMinor, 0) };
    };
    const revenue = build('revenue'), expenses = build('expense');
    const used = new Set([...Object.keys(revenue.totals), ...Object.keys(expenses.totals)]);
    const columns = cols.filter((c) => used.has(key(c.id)));
    const net: Record<string, number> = {}; for (const c of columns) net[key(c.id)] = (revenue.totals[key(c.id)] ?? 0) - (expenses.totals[key(c.id)] ?? 0);
    return { from, to, columns: columns.map((c) => ({ ...c, key: key(c.id) })), revenue, expenses, netByCenter: net, netMinor: revenue.totalMinor - expenses.totalMinor };
  }

  // ───────────── budgets ─────────────
  setBudget(fiscalYearId: number, accountId: number, month: number, amount: string): void {
    if (!Number.isInteger(month) || month < 1 || month > 12) throw bad('Month must be 1–12');
    this.db.prepare(
      `INSERT INTO budgets(fiscal_year_id,account_id,month,amount_minor) VALUES (?,?,?,?) ON CONFLICT(fiscal_year_id,account_id,month) DO UPDATE SET amount_minor = excluded.amount_minor`
    ).run(fiscalYearId, accountId, month, parseMoney(amount, this.settings.base().minorUnits));
  }
  listBudgets(fiscalYearId: number) {
    return (this.db.prepare('SELECT account_id, month, amount_minor FROM budgets WHERE fiscal_year_id = ? ORDER BY account_id, month').all(fiscalYearId) as { account_id: number; month: number; amount_minor: number }[])
      .map((b) => ({ accountId: b.account_id, month: b.month, amountMinor: b.amount_minor }));
  }
  /** Months are fiscal-year relative (1 = first month of the year). Amounts follow each account's natural direction. */
  budgetVariance(o: { fiscalYearId?: number; fromMonth?: number; toMonth?: number } = {}) {
    const fy = this.fiscalYear(o);
    const fromM = o.fromMonth ?? 1, toM = o.toMonth ?? 12;
    const startIdx = Number(fy.start.slice(0, 4)) * 12 + Number(fy.start.slice(5, 7));
    const acc = this.accounts();
    const budget = new Map((this.db.prepare('SELECT account_id, SUM(amount_minor) AS s FROM budgets WHERE fiscal_year_id = ? AND month BETWEEN ? AND ? GROUP BY account_id').all(fy.id, fromM, toM) as { account_id: number; s: number }[]).map((r) => [r.account_id, r.s]));
    const actual = this.db.prepare(
      `SELECT l.account_id, SUM(l.debit_minor - l.credit_minor) AS net
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted' AND e.fiscal_year_id = ? AND COALESCE(e.source_type,'') <> 'closing'
        WHERE (CAST(strftime('%Y', e.entry_date) AS INTEGER) * 12 + CAST(strftime('%m', e.entry_date) AS INTEGER)) - ? + 1 BETWEEN ? AND ?
        GROUP BY l.account_id`
    ).all(fy.id, startIdx, fromM, toM) as { account_id: number; net: number }[];
    const act = new Map(actual.map((r) => [r.account_id, r.net]));
    const ids = new Set([...budget.keys(), ...act.keys()]);
    const rows = [...ids].flatMap((id) => {
      const a = acc.get(id); if (!a || !budget.has(id)) return [];
      const natural = a.type === 'asset' || a.type === 'expense' ? 1 : -1;
      const actualMinor = natural * (act.get(id) ?? 0); const budgetMinor = budget.get(id) ?? 0;
      return [{ accountId: id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, budgetMinor, actualMinor, varianceMinor: actualMinor - budgetMinor,
        variancePct: budgetMinor ? Math.round(((actualMinor - budgetMinor) / budgetMinor) * 1000) / 10 : null }];
    }).sort((x, y) => x.code.localeCompare(y.code));
    return { fiscalYearId: fy.id, fromMonth: fromM, toMonth: toM, rows };
  }

  // ───────────── tax ─────────────
  /** Per-rate / per-category VAT return in base currency: standard-rated (one row per rate), zero-rated, exempt, out of scope; returns are netted. */
  vatReturn(o: { from: string; to: string }) {
    const base = this.settings.base();
    const lines = this.db.prepare(
      `SELECT i.id AS inv, i.kind, i.currency, i.fx_rate_e8 AS fx, l.vat_category AS cat, l.vat_bp AS bp, l.net_minor AS net, l.vat_minor AS vat
         FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id WHERE i.status = 'issued' AND i.issue_date BETWEEN ? AND ?`
    ).all(o.from, o.to) as { inv: string; kind: string; currency: string; fx: number; cat: string; bp: number; net: number; vat: number }[];
    type Row = { side: 'output' | 'input'; category: string; vatBp: number; taxableMinor: number; vatMinor: number; docs: Set<string> };
    const map = new Map<string, Row>(); const docs = { output: new Set<string>(), input: new Set<string>() };
    for (const l of lines) {
      const side = l.kind === 'sales' || l.kind === 'sales_return' ? 'output' : 'input';
      const sign = l.kind.endsWith('_return') ? -1 : 1;
      const foreign = l.currency !== base.code, mu = foreign ? this.settings.minorUnits(l.currency) : base.minorUnits;
      const conv = (x: number) => (foreign ? fxConvert(x, mu, base.minorUnits, l.fx) : x);
      const bp = l.cat === 'standard' ? l.bp : 0;
      const k = `${side}|${l.cat}|${bp}`;
      const r = map.get(k) ?? { side, category: l.cat, vatBp: bp, taxableMinor: 0, vatMinor: 0, docs: new Set<string>() };
      r.taxableMinor += sign * conv(l.net); r.vatMinor += sign * conv(l.vat); r.docs.add(l.inv); docs[side].add(l.inv);
      map.set(k, r);
    }
    const order = { standard: 0, zero: 1, exempt: 2, out_of_scope: 3 } as Record<string, number>;
    const rows = [...map.values()].map(({ docs: d, ...r }) => ({ ...r, documents: d.size }))
      .sort((x, y) => (x.side === y.side ? 0 : x.side === 'output' ? -1 : 1) || (order[x.category] ?? 9) - (order[y.category] ?? 9) || y.vatBp - x.vatBp);
    const tot = (side: 'output' | 'input') => ({ taxableMinor: rows.filter((r) => r.side === side).reduce((t, r) => t + r.taxableMinor, 0), vatMinor: rows.filter((r) => r.side === side).reduce((t, r) => t + r.vatMinor, 0), documents: docs[side].size });
    const out = tot('output'), inp = tot('input');
    return { from: o.from, to: o.to, rows, output: out, input: inp, netPayableMinor: out.vatMinor - inp.vatMinor };
  }

  // ───────────── ageing ─────────────
  /** Outstanding issued invoices grouped by contact and days overdue, in base currency (settlement state as of today). */
  ageing(o: { kind: 'sales' | 'purchase'; asOf?: string }) {
    const asOf = o.asOf ?? today();
    const rows = this.db.prepare(
      `SELECT i.id, i.number, i.contact_id, c.name_ar, i.issue_date, i.due_date, i.total_minor, i.base_total_minor, b.paid_minor, b.credited_minor
         FROM invoices i JOIN contacts c ON c.id = i.contact_id JOIN v_invoice_balances b ON b.invoice_id = i.id
        WHERE i.status = 'issued' AND i.kind = ? AND i.issue_date <= ? AND i.total_minor - b.paid_minor - b.credited_minor > 0`
    ).all(o.kind, asOf) as { id: number; number: string; contact_id: number; name_ar: string; issue_date: string; due_date: string | null; total_minor: number; base_total_minor: number; paid_minor: number; credited_minor: number }[];
    const buckets = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90plus'] as const;
    type B = (typeof buckets)[number];
    const byContact = new Map<number, { contactId: number; contactName: string } & Record<B, number> & { totalMinor: number }>();
    for (const r of rows) {
      const out = mulDivRound(r.total_minor - r.paid_minor - r.credited_minor, r.base_total_minor, r.total_minor);
      const late = daysBetween(r.due_date ?? r.issue_date, asOf);
      const b: B = late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : late <= 90 ? 'd61_90' : 'd90plus';
      const c = byContact.get(r.contact_id) ?? { contactId: r.contact_id, contactName: r.name_ar, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, totalMinor: 0 };
      c[b] += out; c.totalMinor += out; byContact.set(r.contact_id, c);
    }
    const list = [...byContact.values()].sort((a, b) => b.totalMinor - a.totalMinor);
    const totals = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, totalMinor: 0 };
    for (const c of list) for (const k of [...buckets, 'totalMinor'] as const) totals[k] += c[k];
    return { kind: o.kind, asOf, rows: list, totals };
  }

  // ───────────── dashboard ─────────────
  dashboard() {
    const fy = this.fiscalYear();
    const t = today();
    const to = t < fy.start ? fy.start : t > fy.end ? fy.end : t;
    const mv = this.movements(fy.id, { to });
    const bal = (code: string) => { const id = (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id; const m = id ? mv.get(id) : undefined; return m ? m.debit - m.credit : 0; };
    const cash = (this.settings.get('cash_account_codes') ?? '').split(',').map((c) => c.trim()).filter(Boolean).reduce((s, c) => s + bal(c), 0);
    const is = this.incomeStatement({ fiscalYearId: fy.id, from: fy.start, to });
    const series = this.db.prepare(
      `SELECT strftime('%Y-%m', e.entry_date) AS ym,
              SUM(CASE WHEN a.type = 'revenue' THEN l.credit_minor - l.debit_minor ELSE 0 END) AS revenue,
              SUM(CASE WHEN a.type = 'expense' THEN l.debit_minor - l.credit_minor ELSE 0 END) AS expenses
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted' AND e.fiscal_year_id = ? AND COALESCE(e.source_type,'') <> 'closing'
         JOIN accounts a ON a.id = l.account_id AND a.type IN ('revenue','expense') GROUP BY ym ORDER BY ym`
    ).all(fy.id) as { ym: string; revenue: number; expenses: number }[];
    const overdue = this.db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(i.total_minor - b.paid_minor - b.credited_minor),0) AS amt FROM invoices i JOIN v_invoice_balances b ON b.invoice_id = i.id
        WHERE i.status='issued' AND i.kind='sales' AND COALESCE(i.due_date, i.issue_date) < ? AND i.total_minor - b.paid_minor - b.credited_minor > 0`
    ).get(t) as { n: number; amt: number };
    const low = (this.db.prepare(
      `SELECT COUNT(*) AS n FROM items i LEFT JOIN item_stock s ON s.item_id = i.id WHERE i.is_active = 1 AND i.is_stock = 1 AND i.reorder_point_milli > 0 AND COALESCE(s.qty_milli,0) <= i.reorder_point_milli`
    ).get() as { n: number }).n;
    return {
      fiscalYear: { id: fy.id, name: fy.name, start: fy.start, end: fy.end }, asOf: to, cashMinor: cash, receivableMinor: bal(this.settings.require('acc_ar')),
      payableMinor: -bal(this.settings.require('acc_ap')), revenueMinor: is.revenue.total, expensesMinor: is.expenses.total, netIncomeMinor: is.netIncomeMinor,
      overdueInvoices: overdue.n, overdueAmountMinor: overdue.amt, lowStockItems: low, monthly: series.map((s) => ({ month: s.ym, revenueMinor: s.revenue, expensesMinor: s.expenses }))
    };
  }
}
