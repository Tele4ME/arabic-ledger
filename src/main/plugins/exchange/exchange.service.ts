import type { DB } from '../../db';
import { currentScope } from '../../db/scope';
import { normalizeDigits } from '../../../shared/money';
import { bad, badState, notFound, LedgerError, inTx } from '../../services/errors';
import { nextNumber } from '../../util/sequence';
import { today, isIsoDate } from '../../util/dates';
import type { Services } from '../../services';

type Row = Record<string, any>;
const ID_TYPES = ['national_id', 'passport', 'residence'] as const;
/** round(a × b / c) on integers of any size, half away from zero (all arguments non-negative here). */
const mulDiv = (a: number, b: bigint, c: bigint): number => Number((BigInt(a) * b * 2n + c) / (c * 2n));

/**
 * Money exchange. Every deal is in a FOREIGN currency against the BASE currency in the cash drawer. Each currency has a till kept at average
 * cost in base currency, so a sale's profit (price − average cost of the units given) is known at once. Large deals need the customer's ID.
 */
export class ExchangeService {
  private core!: Services;
  constructor(private db: DB) {}
  attach(core: Services): this { this.core = core; return this; }
  private sc() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private base() { return this.core.settings.base(); }
  private minor(cur: string): number {
    const r = this.db.prepare('SELECT minor_units AS m FROM currencies WHERE code = ?').get(cur) as { m: number } | undefined;
    if (!r) throw bad(`Unknown currency ${cur}`);
    return r.m;
  }
  private accId(code: string): number {
    const a = this.db.prepare('SELECT id FROM accounts WHERE company_id = ? AND code = ?').get(this.sc().companyId, code) as { id: number } | undefined;
    if (!a) throw bad(`Account ${code} does not exist — add it to the chart of accounts`);
    return a.id;
  }
  private foreign(cur: string): void { if (cur === this.base().code) throw bad('Exchange deals are in a foreign currency, not the base currency'); this.minor(cur); }
  private amount(v: string, mu: number, what: string): number {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(normalizeDigits(String(v)));
    if (!m || (m[2] ?? '').length > mu) throw bad(`${what} is invalid: "${v}"`);
    const n = Number(m[1]) * 10 ** mu + Number((m[2] ?? '').padEnd(mu, '0') || '0');
    if (!Number.isSafeInteger(n) || n <= 0) throw bad(`${what} must be positive`);
    return n;
  }
  private rate(v: string, what: string): number {
    const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(normalizeDigits(String(v)));
    if (!m) throw bad(`${what} is invalid: "${v}"`);
    const n = Number(m[1]) * 1e8 + Number((m[2] ?? '').padEnd(8, '0') || '0');
    if (!Number.isSafeInteger(n) || n <= 0) throw bad(`${what} must be positive`);
    return n;
  }
  /** Base-currency minor units for a foreign amount at a rate. */
  private toBase(fx: number, rateE8: number, cur: string): number {
    return mulDiv(fx, BigInt(rateE8) * 10n ** BigInt(this.base().minorUnits), 10n ** 8n * 10n ** BigInt(this.minor(cur)));
  }

  // ───────────── rates ─────────────
  /** Publishes new buy/sell rates. A move of more than `exch_max_rate_move_pct` (default 10) from the last mid needs `confirm` — it catches a typo like 3.75 → 37.5. */
  setRate(i: { currency: string; buy: string; sell: string; mid?: string; confirm?: boolean }, actor: string) {
    return inTx(this.db, () => {
      this.foreign(i.currency);
      const buy = this.rate(i.buy, 'Buy rate'), sell = this.rate(i.sell, 'Sell rate');
      if (sell < buy) throw bad('The sell rate cannot be lower than the buy rate');
      const mid = i.mid ? this.rate(i.mid, 'Mid rate') : Math.round((buy + sell) / 2);
      if (mid < buy || mid > sell) throw bad('The mid rate must lie between buy and sell');
      const last = this.current(i.currency);
      const max = Number(this.core.settings.get('exch_max_rate_move_pct') ?? 10);
      if (last && !i.confirm && Math.abs(mid - last.mid_rate_e8) * 100 > max * last.mid_rate_e8) throw badState(`The rate moved by more than ${max} % — confirm it is not a typing mistake`);
      this.db.prepare('INSERT INTO exch_rates(company_id,currency,buy_rate_e8,sell_rate_e8,mid_rate_e8,set_by) VALUES (?,?,?,?,?,?)').run(this.sc().companyId, i.currency, buy, sell, mid, actor);
      this.core.audit.append(actor, 'exchange.setRate', 'currency', i.currency, { buy, sell });
      return this.current(i.currency)!;
    });
  }
  current(currency: string): Row | undefined { return this.db.prepare('SELECT * FROM exch_rates WHERE company_id = ? AND currency = ? ORDER BY id DESC LIMIT 1').get(this.sc().companyId, currency) as Row | undefined; }
  rates() {
    return (this.db.prepare(`SELECT r.* FROM exch_rates r WHERE r.company_id = ? AND r.id = (SELECT MAX(id) FROM exch_rates x WHERE x.company_id = r.company_id AND x.currency = r.currency) ORDER BY r.currency`).all(this.sc().companyId)) as Row[];
  }
  rateHistory(currency: string) { return this.db.prepare('SELECT * FROM exch_rates WHERE company_id = ? AND currency = ? ORDER BY id DESC LIMIT 100').all(this.sc().companyId, currency) as Row[]; }

  // ───────────── tills ─────────────
  private till(cur: string): Row {
    const s = this.sc();
    this.db.prepare('INSERT OR IGNORE INTO exch_tills(company_id,branch_id,currency) VALUES (?,?,?)').run(s.companyId, s.branchId, cur);
    return this.db.prepare('SELECT * FROM exch_tills WHERE company_id = ? AND branch_id = ? AND currency = ?').get(s.companyId, s.branchId, cur) as Row;
  }
  tills(): Row[] {
    const s = this.sc();
    return (this.db.prepare('SELECT * FROM exch_tills WHERE company_id = ? AND branch_id = ? ORDER BY currency').all(s.companyId, s.branchId) as Row[]).map((t) => ({ ...t, avgCostE8: t.balance_minor > 0 ? this.avgRateE8(t) : null } as Row));
  }
  private avgRateE8(t: Row): number { return mulDiv(t.cost_base_minor, 10n ** 8n * 10n ** BigInt(this.minor(t.currency)), BigInt(t.balance_minor) * 10n ** BigInt(this.base().minorUnits)); }

  // ───────────── deals ─────────────
  /** What a deal would cost, at the published rate, without booking it. kind=buy: the customer SELLS foreign currency to us. */
  quote(i: { kind: 'buy' | 'sell'; currency: string; amount: string }) {
    this.foreign(i.currency);
    const r = this.current(i.currency); if (!r) throw badState(`No rate is published for ${i.currency}`);
    const fx = this.amount(i.amount, this.minor(i.currency), 'Amount'), rate = i.kind === 'buy' ? r.buy_rate_e8 : r.sell_rate_e8;
    return { kind: i.kind, currency: i.currency, fxMinor: fx, rateE8: rate, baseMinor: this.toBase(fx, rate, i.currency) };
  }
  deal(i: { kind: 'buy' | 'sell'; currency: string; amount: string; customerName?: string; idType?: (typeof ID_TYPES)[number]; idNumber?: string; nationality?: string; phone?: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc(), q = this.quote(i), date = i.date ?? today();
      if (!isIsoDate(date)) throw bad('Invalid date');
      // customer identification
      const idNo = i.idNumber ? normalizeDigits(i.idNumber).trim() : '';
      const threshold = this.thresholdMinor();
      const sameDay = idNo ? (this.db.prepare(`SELECT COALESCE(SUM(base_minor),0) AS v FROM exch_transactions WHERE company_id = ? AND id_number = ? AND business_date = ? AND status = 'ok'`).get(s.companyId, idNo, date) as { v: number }).v : 0;
      if (threshold > 0 && q.baseMinor + sameDay >= threshold && !(idNo && i.idType && i.customerName?.trim())) throw bad('Customer name, ID type and ID number are required for this amount');
      if (i.idType && !ID_TYPES.includes(i.idType)) throw bad('Unknown ID type');
      const limit = Number(this.core.settings.get('exch_daily_limit_minor') ?? 0);
      if (limit > 0 && idNo && q.baseMinor + sameDay > limit) throw new LedgerError('LEDGER_FORBIDDEN', 'This customer exceeds the daily exchange limit');
      const till = this.till(i.currency);
      let cost = 0, profit = 0, balAfter: number, costAfter: number;
      const cash = this.core.settings.accountId('acc_cash'), fxAcc = this.accId('1118'), margin = this.accId('4109');
      if (i.kind === 'buy') {
        balAfter = till.balance_minor + q.fxMinor; costAfter = till.cost_base_minor + q.baseMinor;
      } else {
        if (q.fxMinor > till.balance_minor) throw new LedgerError('LEDGER_INSUFFICIENT_STOCK', `The ${i.currency} till has only ${till.balance_minor} (minor units)`);
        cost = q.fxMinor === till.balance_minor ? till.cost_base_minor : mulDiv(till.cost_base_minor, BigInt(q.fxMinor), BigInt(till.balance_minor));
        profit = q.baseMinor - cost; balAfter = till.balance_minor - q.fxMinor; costAfter = till.cost_base_minor - cost;
      }
      const lines = i.kind === 'buy'
        ? [{ accountId: fxAcc, debitMinor: q.baseMinor, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: q.baseMinor }]
        : [{ accountId: cash, debitMinor: q.baseMinor, creditMinor: 0 }, { accountId: fxAcc, debitMinor: 0, creditMinor: cost }, ...(profit > 0 ? [{ accountId: margin, debitMinor: 0, creditMinor: profit }] : profit < 0 ? [{ accountId: margin, debitMinor: -profit, creditMinor: 0 }] : [])];
      const number = nextNumber(this.db, 'exchange', 'FX');
      const r = this.db.prepare(`INSERT INTO exch_transactions(company_id,branch_id,number,business_date,kind,currency,fx_minor,rate_e8,base_minor,cost_minor,profit_minor,till_balance_before,till_cost_before,till_balance_after,till_cost_after,customer_name,id_type,id_number,nationality,phone,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).get(s.companyId, s.branchId, number, date, i.kind, i.currency, q.fxMinor, q.rateE8, q.baseMinor, cost, profit, till.balance_minor, till.cost_base_minor, balAfter, costAfter,
        i.customerName ?? '', i.idType ?? null, idNo || null, i.nationality ?? null, i.phone ?? null, actor) as { id: string };
      const e = this.core.journal.postNow({ date, description: `Exchange ${i.kind} ${i.currency} — ${number}`, sourceType: 'exchange', sourceId: r.id, lines }, actor);
      this.db.prepare('UPDATE exch_transactions SET entry_id = ? WHERE id = ?').run(e.id, r.id);
      this.db.prepare('UPDATE exch_tills SET balance_minor = ?, cost_base_minor = ? WHERE id = ?').run(balAfter, costAfter, till.id);
      this.core.audit.append(actor, 'exchange.deal', 'exch_transaction', r.id, { number, kind: i.kind, currency: i.currency });
      return this.transaction(r.id);
    });
  }
  private thresholdMinor(): number {
    const v = this.core.settings.get('exch_id_threshold');
    if (v == null) return 300000;                                                         // default 3,000.00 in a 2-decimal base currency
    const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 300000;
  }
  transaction(id: string): Row {
    const t = this.db.prepare('SELECT * FROM exch_transactions WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!t) throw notFound('Transaction');
    return t;
  }
  transactions(date: string) {
    if (!isIsoDate(date)) throw bad('Invalid date');
    return this.db.prepare('SELECT * FROM exch_transactions WHERE company_id = ? AND branch_id = ? AND business_date = ? ORDER BY created_at, number').all(this.sc().companyId, this.sc().branchId, date) as Row[];
  }
  /** Only the most recent live deal of a currency can be voided: the till goes back to exactly how it was and the entry is reversed. */
  voidDeal(i: { id: string; reason: string }, actor: string) {
    return inTx(this.db, () => {
      const t = this.transaction(i.id);
      if (t.status !== 'ok') throw badState('Already void');
      if (!i.reason?.trim()) throw bad('A reason is required');
      const later = this.db.prepare(`SELECT 1 FROM exch_transactions WHERE company_id = ? AND branch_id = ? AND currency = ? AND status = 'ok' AND (created_at > ? OR (created_at = ? AND number > ?))`).get(t.company_id, t.branch_id, t.currency, t.created_at, t.created_at, t.number);
      if (later || this.db.prepare('SELECT 1 FROM exch_till_counts c JOIN exch_tills k ON k.id = c.till_id WHERE k.company_id = ? AND k.branch_id = ? AND k.currency = ? AND c.id > 0 AND c.count_date >= ?').get(t.company_id, t.branch_id, t.currency, t.business_date))
        throw badState('Only the latest deal of this currency can be voided (nothing may follow it, including a till count)');
      this.core.journal.reverse(t.entry_id, today(), actor);
      this.db.prepare('UPDATE exch_tills SET balance_minor = ?, cost_base_minor = ? WHERE company_id = ? AND branch_id = ? AND currency = ?').run(t.till_balance_before, t.till_cost_before, t.company_id, t.branch_id, t.currency);
      this.db.prepare(`UPDATE exch_transactions SET status = 'void', void_reason = ? WHERE id = ?`).run(i.reason, t.id);
      this.core.audit.append(actor, 'exchange.void', 'exch_transaction', t.id, { reason: i.reason });
      return this.transaction(t.id);
    });
  }
  /** Physical count of a till. The difference is booked against cash over/short at the till's average cost and the till is set to the counted figure. */
  countTill(i: { currency: string; counted: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      this.foreign(i.currency);
      const mu = this.minor(i.currency), date = i.date ?? today();
      const m = /^(\d+)(?:\.(\d+))?$/.exec(normalizeDigits(String(i.counted)));
      if (!m || (m[2] ?? '').length > mu) throw bad('Counted amount is invalid');
      const counted = Number(m[1]) * 10 ** mu + Number((m[2] ?? '').padEnd(mu, '0') || '0');
      const t = this.till(i.currency), diff = counted - t.balance_minor;
      let diffBase = 0, newCost = t.cost_base_minor, entryId: string | null = null;
      if (diff !== 0) {
        if (counted === 0) { diffBase = -t.cost_base_minor; newCost = 0; }
        else if (diff < 0) { diffBase = -mulDiv(t.cost_base_minor, BigInt(-diff), BigInt(t.balance_minor)); newCost = t.cost_base_minor + diffBase; }
        else { diffBase = t.balance_minor > 0 ? mulDiv(t.cost_base_minor, BigInt(diff), BigInt(t.balance_minor)) : 0; newCost = t.cost_base_minor + diffBase; }
        if (diffBase !== 0) entryId = this.core.journal.postNow({ date, description: `Till count ${i.currency}: ${diff > 0 ? 'over' : 'short'}`, sourceType: 'exchange_count', sourceId: String(t.id),
          lines: diffBase > 0 ? [{ accountId: this.accId('1118'), debitMinor: diffBase, creditMinor: 0 }, { accountId: this.accId('5216'), debitMinor: 0, creditMinor: diffBase }]
                              : [{ accountId: this.accId('5216'), debitMinor: -diffBase, creditMinor: 0 }, { accountId: this.accId('1118'), debitMinor: 0, creditMinor: -diffBase }] }, actor).id;
      }
      this.db.prepare('INSERT INTO exch_till_counts(till_id,count_date,system_minor,counted_minor,diff_minor,diff_base_minor,entry_id,counted_by) VALUES (?,?,?,?,?,?,?,?)').run(t.id, date, t.balance_minor, counted, diff, diffBase, entryId, actor);
      this.db.prepare('UPDATE exch_tills SET balance_minor = ?, cost_base_minor = ? WHERE id = ?').run(counted, counted === 0 ? 0 : newCost, t.id);
      this.core.audit.append(actor, 'exchange.count', 'exch_till', String(t.id), { diff });
      return { currency: i.currency, systemMinor: t.balance_minor, countedMinor: counted, diffMinor: diff, diffBaseMinor: diffBase };
    });
  }

  // ───────────── daily position ─────────────
  /** Per currency: opening and closing stock, bought and sold with average rates, profit realised that day, and the open position marked to the current mid rate. */
  position(date: string) {
    if (!isIsoDate(date)) throw bad('Invalid date');
    const s = this.sc();
    return this.tills().map((t) => {
      const mv = (cmp: string) => (this.db.prepare(`SELECT COALESCE(SUM(CASE kind WHEN 'buy' THEN fx_minor ELSE -fx_minor END),0) AS v FROM exch_transactions WHERE company_id = ? AND branch_id = ? AND currency = ? AND status = 'ok' AND business_date ${cmp} ?`).get(s.companyId, s.branchId, t.currency, date) as { v: number }).v
        + (this.db.prepare(`SELECT COALESCE(SUM(c.diff_minor),0) AS v FROM exch_till_counts c WHERE c.till_id = ? AND c.count_date ${cmp} ?`).get(t.id, date) as { v: number }).v;
      const closing = t.balance_minor - mv('>'), opening = closing - mv('=');
      const agg = (k: string) => this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(fx_minor),0) AS fx, COALESCE(SUM(base_minor),0) AS base, COALESCE(SUM(profit_minor),0) AS profit FROM exch_transactions WHERE company_id = ? AND branch_id = ? AND currency = ? AND status = 'ok' AND business_date = ? AND kind = ?`).get(s.companyId, s.branchId, t.currency, date, k) as Row;
      const b = agg('buy'), sl = agg('sell'), r = this.current(t.currency);
      const avgE8 = (a: Row) => (a.fx > 0 ? mulDiv(a.base, 10n ** 8n * 10n ** BigInt(this.minor(t.currency)), BigInt(a.fx) * 10n ** BigInt(this.base().minorUnits)) : null);
      const mark = r && t.balance_minor > 0 ? this.toBase(t.balance_minor, r.mid_rate_e8, t.currency) - t.cost_base_minor : null;
      return { currency: t.currency, openingMinor: opening, closingMinor: closing, boughtMinor: b.fx, boughtBaseMinor: b.base, buyCount: b.n, avgBuyRateE8: avgE8(b), soldMinor: sl.fx, soldBaseMinor: sl.base, sellCount: sl.n, avgSellRateE8: avgE8(sl),
        realisedProfitMinor: sl.profit, tillBalanceMinor: t.balance_minor, tillCostBaseMinor: t.cost_base_minor, unrealisedMinor: mark };
    });
  }
  /** Compliance extract: every deal at or above the ID threshold, with who it was. */
  idReport(from: string, to: string) {
    if (!isIsoDate(from) || !isIsoDate(to)) throw bad('Invalid date');
    return this.db.prepare(`SELECT number, business_date, kind, currency, fx_minor, base_minor, customer_name, id_type, id_number, nationality, phone FROM exch_transactions WHERE company_id = ? AND branch_id = ? AND status = 'ok' AND business_date BETWEEN ? AND ? AND id_number IS NOT NULL ORDER BY business_date, number`).all(this.sc().companyId, this.sc().branchId, from, to) as Row[];
  }
}
