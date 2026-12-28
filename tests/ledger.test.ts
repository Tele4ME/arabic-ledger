import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { parseMoney, parseRate, fxConvert, lineAmounts, mulDivRound, toDecimalString } from '../src/shared/money';
import { buildPhase1Qr } from '../src/main/services/zatca';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
const sale = (acct: (c: string) => number, amount: string, date = '2026-03-01') => ({
  date, description: 'cash sale', lines: [{ accountId: acct('1101'), debit: amount }, { accountId: acct('4101'), credit: amount }]
});

describe('journal', () => {
  it('posts a balanced entry and shows it in the trial balance', () => {
    const e = t.s.journal.post(t.s.journal.createDraft(sale(t.acct, '1250.50')).id);
    expect(e.status).toBe('posted');
    expect(e.entryNo).toBe('JE-2026-T01-000001');
    const tb = t.s.reports.trialBalance();
    expect(tb.balanced).toBe(true);
    expect(tb.totalDebitMinor).toBe(125050);
  });

  it('rejects unbalanced, group-account and out-of-year entries with typed codes', () => {
    const d = t.s.journal.createDraft({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1101'), debit: '100.00' }, { accountId: t.acct('4101'), credit: '99.99' }] });
    expect(t.code(() => t.s.journal.post(d.id))).toBe('LEDGER_UNBALANCED');
    expect(t.code(() => t.s.journal.createDraft({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1'), debit: '5' }, { accountId: t.acct('4101'), credit: '5' }] }))).toBe('LEDGER_ACCOUNT_NOT_POSTABLE');
    expect(t.code(() => t.s.journal.createDraft(sale(t.acct, '5.00', '2030-01-01')))).toBe('LEDGER_NO_OPEN_YEAR');
    expect(t.code(() => t.s.journal.createDraft({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1101'), debit: '1', credit: '1' }, { accountId: t.acct('4101'), credit: '1' }] }))).toBe('LEDGER_INVALID_INPUT');
  });

  it('keeps drafts editable and posted entries immutable; reversal works once', () => {
    const d = t.s.journal.createDraft(sale(t.acct, '10.00'));
    const upd = t.s.journal.updateDraft(d.id, sale(t.acct, '20.00', '2026-04-01'));
    expect(upd.date).toBe('2026-04-01'); expect(upd.lines[0]!.debitMinor).toBe(2000);
    t.s.journal.deleteDraft(d.id);
    expect(t.code(() => t.s.journal.get(d.id))).toBe('LEDGER_NOT_FOUND');

    const p = t.s.journal.post(t.s.journal.createDraft(sale(t.acct, '40.00')).id);
    expect(t.code(() => t.s.journal.updateDraft(p.id, sale(t.acct, '1.00')))).toBe('LEDGER_POSTED_IMMUTABLE');
    expect(t.code(() => t.s.journal.deleteDraft(p.id))).toBe('LEDGER_POSTED_IMMUTABLE');
    const rev = t.s.journal.reverse(p.id, '2026-03-02');
    expect(rev.reversalOfId).toBe(p.id);
    expect(t.bal('1101')).toBe(0);
    expect(t.code(() => t.s.journal.reverse(p.id, '2026-03-03'))).toBe('LEDGER_BAD_STATE');
  });

  it('lists and filters entries', () => {
    t.s.journal.post(t.s.journal.createDraft(sale(t.acct, '1.00', '2026-01-05')).id);
    t.s.journal.post(t.s.journal.createDraft(sale(t.acct, '2.00', '2026-02-05')).id);
    t.s.journal.createDraft(sale(t.acct, '3.00', '2026-03-05'));
    expect(t.s.journal.list().total).toBe(3);
    expect(t.s.journal.list({ status: 'posted' }).total).toBe(2);
    expect(t.s.journal.list({ from: '2026-02-01', to: '2026-02-28' }).rows[0]!.totalMinor).toBe(200);
    expect(t.s.journal.list({ accountId: t.acct('4101') }).total).toBe(3);
    expect(t.s.journal.list({ search: 'JE-2026-T01-000002' }).total).toBe(1);
  });

  it('converts foreign-currency lines at the stored or given rate and keeps the original amount', () => {
    t.s.fx.setRate('USD', '2026-01-01', '3.75');
    const e = t.s.journal.createDraft({ date: '2026-03-01', description: 'usd', lines: [
      { accountId: t.acct('1102'), debit: '100.00', currency: 'USD' }, { accountId: t.acct('4101'), credit: '375.00' }] });
    expect(e.lines[0]!.debitMinor).toBe(37500);
    expect(e.lines[0]!.origCurrency).toBe('USD'); expect(e.lines[0]!.origAmountMinor).toBe(10000);
    expect(t.code(() => t.s.journal.createDraft({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1102'), debit: '1', currency: 'EGP' }, { accountId: t.acct('4101'), credit: '1' }] }))).toBe('LEDGER_NO_RATE');
  });
});

describe('year-end', () => {
  it('closes revenue/expense into retained earnings and carries balances into the next year', () => {
    const { s, acct } = t;
    s.journal.postNow({ date: '2026-03-01', description: 'sale', lines: [{ accountId: acct('1101'), debitMinor: 100000, creditMinor: 0 }, { accountId: acct('4101'), debitMinor: 0, creditMinor: 100000 }] });
    s.journal.postNow({ date: '2026-04-01', description: 'rent', lines: [{ accountId: acct('5202'), debitMinor: 30000, creditMinor: 0 }, { accountId: acct('1101'), debitMinor: 0, creditMinor: 30000 }] });
    expect(s.reports.incomeStatement().netIncomeMinor).toBe(70000);

    const draft = s.journal.createDraft(sale(acct, '1.00'));
    expect(t.code(() => s.periods.closeYear(1))).toBe('LEDGER_BAD_STATE'); // draft entries block closing
    s.journal.deleteDraft(draft.id);

    const r = s.periods.closeYear(1);
    expect(r.closingEntryNo).not.toBeNull(); expect(r.openingEntryNo).not.toBeNull();
    expect(s.periods.list().map((y) => y.status)).toEqual(['closed', 'open']);
    expect(t.code(() => s.journal.createDraft(sale(acct, '5.00', '2026-05-01')))).toBe('LEDGER_NO_OPEN_YEAR');

    // closed year: P&L still reports the year's result, balance sheet balances with zero current earnings
    expect(s.reports.incomeStatement({ fiscalYearId: 1 }).netIncomeMinor).toBe(70000);
    const bs1 = s.reports.balanceSheet({ fiscalYearId: 1 });
    expect(bs1.balanced).toBe(true); expect(bs1.currentEarningsMinor).toBe(0);
    expect(bs1.equity.rows.find((x) => x.code === '3201')!.amountMinor).toBe(70000);
    // next year opens with the balances
    const bs2 = s.reports.balanceSheet({ fiscalYearId: 2, asOf: '2027-01-01' });
    expect(bs2.balanced).toBe(true); expect(bs2.assets.total).toBe(70000);
    expect(s.reports.trialBalance({ fiscalYearId: 2 }).balanced).toBe(true);
    expect(t.code(() => s.periods.closeYear(1))).toBe('LEDGER_BAD_STATE');
  });

  it('carries foreign-currency tags into opening balances', () => {
    t.s.fx.setRate('USD', '2026-01-01', '3.75');
    t.s.journal.postNow({ date: '2026-02-01', description: 'usd ar', lines: [
      { accountId: t.acct('1103'), debitMinor: 37500, creditMinor: 0, origCurrency: 'USD', origAmountMinor: 10000, fxRateE8: 375000000 },
      { accountId: t.acct('4101'), debitMinor: 0, creditMinor: 37500 }] });
    t.s.periods.closeYear(1);
    const opening = t.s.journal.list({ sourceType: 'opening' }).rows[0]!;
    const e = t.s.journal.get(opening.id);
    const ar = e.lines.find((l) => l.accountId === t.acct('1103'))!;
    expect(ar.origCurrency).toBe('USD'); expect(ar.origAmountMinor).toBe(10000);
  });
});

describe('recurring + revaluation', () => {
  it('posts every due occurrence and auto-reverses when asked', () => {
    const lines = [{ accountId: t.acct('5202'), debit: '1000.00' }, { accountId: t.acct('1101'), credit: '1000.00' }];
    t.s.recurring.create({ name: 'Rent', frequency: 'monthly', startDate: '2026-01-05', lines });
    t.s.recurring.create({ name: 'Accrual', frequency: 'monthly', startDate: '2026-02-10', autoReverse: true, lines });
    const r = t.s.recurring.runDue('2026-03-10');
    expect(r.entries.length).toBe(3 + 2);      // rent Jan/Feb/Mar + accrual Feb/Mar
    expect(r.reversals.length).toBe(2);
    expect(t.bal('5202')).toBe(300000);        // 5 postings − 2 reversals = 3 × 1000.00
    expect(t.s.recurring.list().find((x) => x.name === 'Rent')!.nextDate).toBe('2026-04-05');
    expect(t.s.recurring.runDue('2026-03-10').entries.length).toBe(0);
    expect(t.code(() => t.s.recurring.create({ name: 'bad', frequency: 'monthly', startDate: '2026-01-01', lines: [{ accountId: t.acct('5202'), debit: '1.00' }, { accountId: t.acct('1101'), credit: '2.00' }] }))).toBe('LEDGER_UNBALANCED');
  });
});

describe('accounts', () => {
  it('manages the tree: inherit type, move, deactivate rules, csv round trip', () => {
    const g = t.s.accounts.create({ code: '13', nameAr: 'استثمارات', type: 'asset', isPostable: false });
    const c = t.s.accounts.create({ code: '1301', nameAr: 'أسهم', parentId: g.id });
    expect(c.type).toBe('asset');
    expect(t.code(() => t.s.accounts.create({ code: '110101', nameAr: 'x', parentId: t.acct('1101') }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.accounts.move(c.id, t.acct('2')))).toBe('LEDGER_INVALID_INPUT');       // different type
    expect(t.s.accounts.move(c.id, t.acct('12')).parentId).toBe(t.acct('12'));
    t.s.journal.postNow({ date: '2026-03-01', description: 'x', lines: [{ accountId: c.id, debitMinor: 500, creditMinor: 0 }, { accountId: t.acct('3101'), debitMinor: 0, creditMinor: 500 }] });
    expect(t.code(() => t.s.accounts.update(c.id, { isActive: false }))).toBe('LEDGER_BAD_STATE');     // balance ≠ 0
    expect(t.code(() => t.s.accounts.update(c.id, { code: '9999' }))).toBe('LEDGER_BAD_STATE');         // has postings
    const csv = t.s.accounts.exportCsv();
    expect(csv).toContain('1301');
    const imp = t.s.accounts.importCsv('code,name_ar,name_en,type,parent_code,postable\n7,أخرى,Other,expense,,0\n7001,متفرقات,Misc,,7,1\n1101,dup,,asset,,1\n');
    expect(imp).toEqual({ created: 2, skipped: 1 });
  });
});

describe('money', () => {
  it('parses Arabic-Indic digits and never uses floats', () => {
    expect(parseMoney('١٢٥٠٫٥٠')).toBe(125050);
    expect(parseMoney('0.1') + parseMoney('0.2')).toBe(30);
    expect(() => parseMoney('1.005')).toThrow();
    expect(parseRate('3.75')).toBe(375000000);
    expect(toDecimalString(-1205, 2)).toBe('-12.05'); expect(toDecimalString(5, 3)).toBe('0.005');
  });
  it('rounds half away from zero and converts between minor-unit scales', () => {
    expect(mulDivRound(1, 1, 2)).toBe(1); expect(mulDivRound(-1, 1, 2)).toBe(-1); expect(mulDivRound(1, 1, 3)).toBe(0);
    expect(fxConvert(10000, 2, 2, 375000000)).toBe(37500);       // 100.00 USD → 375.00 SAR
    expect(fxConvert(10000, 2, 3, 30000000)).toBe(30000);        // 100.00 @0.30 → 30.000 (3-decimal currency)
    expect(lineAmounts(3000, 3333, 0, 1500)).toEqual({ gross: 9999, discount: 0, net: 9999, vat: 1500, total: 11499 });
    expect(lineAmounts(2000, 10000, 1000, 1500).net).toBe(18000);
  });
  it('builds a decodable phase-1 ZATCA QR', () => {
    const b = Buffer.from(buildPhase1Qr({ sellerName: 'شركة', vatNumber: '300000000000003', timestampIso: '2026-11-28T10:30:00Z', totalWithVat: '115.00', vatAmount: '15.00' }), 'base64');
    expect(b[0]).toBe(1);
    expect(b.subarray(2, 2 + b[1]!).toString('utf8')).toBe('شركة');
  });
});

describe('audit + settings', () => {
  it('detects tampering with the audit chain', () => {
    t.s.journal.createDraft(sale(t.acct, '1.00'));
    expect(t.s.audit.verifyChain().valid).toBe(true);
    t.db.exec('DROP TRIGGER trg_audit_no_update');
    t.db.exec(`UPDATE audit_log SET actor = 'mallory' WHERE id = 1`);
    expect(t.s.audit.verifyChain()).toEqual({ valid: false, brokenAtId: 1 });
  });
  it('validates setting updates', () => {
    expect(() => t.s.settings.update({ nope: 'x' })).toThrow();
    expect(() => t.s.settings.update({ acc_sales: '999999' })).toThrow();
    t.s.settings.update({ company_name: 'شركة الاختبار', acc_sales: '4101' });
    expect(t.s.settings.get('company_name')).toBe('شركة الاختبار');
    t.s.journal.postNow({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1101'), debitMinor: 1, creditMinor: 0 }, { accountId: t.acct('4101'), debitMinor: 0, creditMinor: 1 }] });
    expect(() => t.s.settings.update({ base_currency: 'USD' })).toThrow();   // locked once entries exist
  });
});
