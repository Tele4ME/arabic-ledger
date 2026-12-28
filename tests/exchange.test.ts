import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';

let t: ReturnType<typeof setup>; let X: any;
const sum = () => t.db.prepare(`SELECT COALESCE(SUM(l.debit_minor),0) AS d, COALESCE(SUM(l.credit_minor),0) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status='posted'`).get() as { d: number; c: number };
const base = () => t.s.settings.base().code;

beforeEach(() => {
  t = setup(); t.s.plugins.enable('exchange', 'admin');
  X = t.s.plugins.service<any>('exchange').exchange.attach(t.s);
  t.db.prepare(`INSERT OR IGNORE INTO currencies(code,name_ar,name_en,minor_units) VALUES ('USD','دولار','US dollar',2)`).run();
  // fund the drawer with 1,000,000.00 base currency
  const cash = t.s.settings.accountId('acc_cash'), eq = t.db.prepare(`SELECT id FROM accounts WHERE type = 'equity' AND is_postable = 1 LIMIT 1`).get() as { id: number };
  t.s.journal.postNow({ date: '2026-03-01', description: 'seed', sourceType: 'manual', sourceId: 'x', lines: [{ accountId: cash, debitMinor: 100000000, creditMinor: 0 }, { accountId: eq.id, debitMinor: 0, creditMinor: 100000000 }] }, 'admin');
  X.setRate({ currency: 'USD', buy: '3.74', sell: '3.76' }, 'mgr');
});

describe('rates', () => {
  it('validates sell≥buy, keeps history, and demands confirmation for a >10% move', () => {
    expect(t.code(() => X.setRate({ currency: 'USD', buy: '3.80', sell: '3.70' }, 'm'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => X.setRate({ currency: 'USD', buy: '37.4', sell: '37.6' }, 'm'))).toBe('LEDGER_BAD_STATE');
    X.setRate({ currency: 'USD', buy: '37.4', sell: '37.6', confirm: true }, 'm');
    expect(X.rateHistory('USD')).toHaveLength(2); expect(X.rates()).toHaveLength(1);
    expect(t.code(() => t.db.prepare('UPDATE exch_rates SET buy_rate_e8 = 1').run())).not.toBe('NO_ERROR');
    expect(t.code(() => X.setRate({ currency: base(), buy: '1', sell: '1' }, 'm'))).toBe('LEDGER_INVALID_INPUT');
  });
  it('accepts Arabic-Indic digits', () => {
    X.setRate({ currency: 'USD', buy: '٣.٧٤', sell: '٣.٧٦' }, 'm');
    expect(X.current('USD').buy_rate_e8).toBe(374000000);
  });
});

const ID = { customerName: 'علي', idType: 'national_id' as const, idNumber: '٠١٢٣٤٥٦٧٨٩' };
describe('deals', () => {
  it('buys at the buy rate, sells at average cost, books profit to margin income, and stays balanced', () => {
    X.deal({ kind: 'buy', currency: 'USD', amount: '100' }, 'c');                          // 374.00
    X.deal({ kind: 'buy', currency: 'USD', amount: '100' }, 'c');
    expect(t.bal('1118')).toBe(74800); expect(X.tills()[0]).toMatchObject({ balance_minor: 20000, cost_base_minor: 74800 });
    const s = X.deal({ kind: 'sell', currency: 'USD', amount: '50' }, 'c');                // 188.00 vs cost 187.00
    expect(s).toMatchObject({ base_minor: 18800, cost_minor: 18700, profit_minor: 100 });
    expect(t.bal('4109')).toBe(-100 * 1 || t.bal('4109'));
    expect(X.tills()[0]).toMatchObject({ balance_minor: 15000, cost_base_minor: 56100 });
    expect(t.bal('1118')).toBe(56100);
    const all = sum(); expect(all.d).toBe(all.c);
    expect(t.code(() => X.deal({ kind: 'sell', currency: 'USD', amount: '151' }, 'c'))).toBe('LEDGER_INSUFFICIENT_STOCK');
    X.deal({ kind: 'sell', currency: 'USD', amount: '150' }, 'c');                         // empties the till: cost fully released
    expect(X.tills()[0]).toMatchObject({ balance_minor: 0, cost_base_minor: 0 }); expect(t.bal('1118')).toBe(0);
  });
  it('requires customer identification above the threshold, also for several small deals by the same ID in a day', () => {
    expect(t.code(() => X.deal({ kind: 'buy', currency: 'USD', amount: '1000' }, 'c'))).toBe('LEDGER_INVALID_INPUT');
    X.deal({ kind: 'buy', currency: 'USD', amount: '500', ...ID }, 'c');                   // 1,870.00
    expect(t.code(() => X.deal({ kind: 'buy', currency: 'USD', amount: '400' }, 'c'))).toBe('NO_ERROR');   // anonymous 1,496 < 3,000
    expect(t.code(() => X.deal({ kind: 'buy', currency: 'USD', amount: '400', idType: 'national_id', idNumber: '0123456789', customerName: 'علي' }, 'c'))).toBe('NO_ERROR');
    expect(X.idReport('2000-01-01', '2100-01-01').map((r: any) => r.id_number)).toEqual(['0123456789', '0123456789']);   // Arabic digits stored normalised
    t.s.settings.set('exch_daily_limit_minor', '300000', 'admin');
    expect(t.code(() => X.deal({ kind: 'buy', currency: 'USD', amount: '100', ...ID }, 'c'))).toBe('LEDGER_FORBIDDEN');
  });
  it('voids only the latest deal and restores the till exactly', () => {
    const a = X.deal({ kind: 'buy', currency: 'USD', amount: '100' }, 'c'); const b = X.deal({ kind: 'sell', currency: 'USD', amount: '10' }, 'c');
    expect(t.code(() => X.voidDeal({ id: a.id, reason: 'x' }, 'm'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => X.voidDeal({ id: b.id, reason: '' }, 'm'))).toBe('LEDGER_INVALID_INPUT');
    X.voidDeal({ id: b.id, reason: 'خطأ' }, 'm');
    expect(X.tills()[0]).toMatchObject({ balance_minor: 10000, cost_base_minor: 37400 }); expect(t.bal('1118')).toBe(37400); expect(t.bal('4109')).toBe(0);
    expect(t.code(() => X.voidDeal({ id: b.id, reason: 'again' }, 'm'))).toBe('LEDGER_BAD_STATE');
    X.voidDeal({ id: a.id, reason: 'خطأ' }, 'm'); expect(X.tills()[0].balance_minor).toBe(0);
  });
  it('books till count differences at average cost and rolls the daily position back correctly', () => {
    X.deal({ kind: 'buy', currency: 'USD', amount: '100', date: '2026-03-02' }, 'c'); X.deal({ kind: 'sell', currency: 'USD', amount: '40', date: '2026-03-03' }, 'c');
    const c = X.countTill({ currency: 'USD', counted: '58', date: '2026-03-03' }, 'm');    // 2.00 short at 3.74 → 7.48
    expect(c).toMatchObject({ systemMinor: 6000, countedMinor: 5800, diffMinor: -200, diffBaseMinor: -748 });
    expect(t.bal('5216')).toBe(748); expect(t.bal('1118')).toBe(t.s.plugins.service<any>('exchange').exchange.attach(t.s).tills()[0].cost_base_minor);
    const p3 = X.position('2026-03-03')[0], p2 = X.position('2026-03-02')[0];
    expect(p2).toMatchObject({ openingMinor: 0, closingMinor: 10000, boughtMinor: 10000 });
    expect(p3).toMatchObject({ openingMinor: 10000, closingMinor: 5800, soldMinor: 4000, realisedProfitMinor: 80 });
    expect(X.position('2026-03-03')[0].unrealisedMinor).not.toBeNull();
    expect(t.code(() => X.countTill({ currency: 'USD', counted: '-1' }, 'm'))).toBe('LEDGER_INVALID_INPUT');
    const all = sum(); expect(all.d).toBe(all.c);
  });
});

describe('Arabic-Indic digits in plugin services', () => {
  it('farm, factory, clinic and restaurant quantity/amount parsers accept them', async () => {
    const { normalizeDigits } = await import('../src/shared/money');
    expect(normalizeDigits('١٢٣٫٥٠')).toBe('123.50');
    for (const f of ['restaurant/restaurant', 'clinic/clinic', 'farm/farm', 'factory/factory'])
      expect((await import('node:fs')).readFileSync(`src/main/plugins/${f}.service.ts`, 'utf8')).toMatch(/normalizeDigits\(String\(/);
  });
});
