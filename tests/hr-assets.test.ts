import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { calcEndOfService } from '../src/main/services/eosb';
import { monthlyDepreciation } from '../src/main/services/assets.service';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });

describe('fixed assets', () => {
  it('depreciates straight-line to exactly zero book value (remainder lands in the last month)', () => {
    const a = t.s.assets.register({ code: 'FA1', nameAr: 'سيارة', acquisitionDate: '2026-01-15', cost: '10000.00', lifeMonths: 3 });
    expect(t.bal('1201')).toBe(1000000); expect(t.bal('1102')).toBe(-1000000);
    expect(t.s.assets.runDepreciation('2026-01').totalMinor).toBe(333333);
    expect(t.s.assets.runDepreciation('2026-01').entryNo).toBeNull();              // no double run
    t.s.assets.runDepreciation('2026-02');
    t.s.assets.runDepreciation('2026-03');
    expect(t.s.assets.get(a.id).accumulatedMinor).toBe(1000000);
    expect(t.s.assets.get(a.id).bookValueMinor).toBe(0);
    expect(t.s.assets.runDepreciation('2026-04').entryNo).toBeNull();
    expect(t.bal('1202')).toBe(-1000000); expect(t.bal('5203')).toBe(1000000);
  });

  it('supports salvage value, declining balance and disposal gain/loss', () => {
    const base = { acquisitionDate: '2026-01-01', salvage: '0', lifeMonths: 100 };
    const a = t.s.assets.register({ code: 'FA2', nameAr: 'معدات', cost: '10000.00', ...base });
    for (const p of ['2026-01', '2026-02', '2026-03']) t.s.assets.runDepreciation(p);
    expect(t.s.assets.get(a.id).accumulatedMinor).toBe(30000);
    const d = t.s.assets.dispose({ assetId: a.id, date: '2026-03-31', proceeds: '9000.00' });
    expect(d.gainMinor).toBe(-70000);                                                // 9000 + 300 − 10000
    expect(t.bal('5206')).toBe(70000); expect(t.bal('1201')).toBe(0); expect(t.bal('1202')).toBe(0);
    expect(t.code(() => t.s.assets.dispose({ assetId: a.id, date: '2026-04-01' }))).toBe('LEDGER_BAD_STATE');

    const dec = { acquisition_date: '2026-01-01', cost_minor: 120000, salvage_minor: 20000, life_months: 60, method: 'declining' as const, declining_rate_bp: 3000, accumulated_minor: 0, status: 'active' as const };
    expect(monthlyDepreciation(dec, '2026-01')).toBe(3000);                          // 1200.00 × 30 % / 12
    expect(monthlyDepreciation({ ...dec, accumulated_minor: 99800 }, '2026-02')).toBe(200);  // formula gives 505, capped at the 200 left to depreciate
    expect(monthlyDepreciation(dec, '2025-12')).toBe(0);
  });
});

describe('input hardening', () => {
  it('rejects non-numeric integer fields that arrive as text from forms', () => {
    expect(t.code(() => t.s.assets.register({ code: 'X', nameAr: 'x', acquisitionDate: '2026-01-01', cost: '100.00', lifeMonths: 'abc' as unknown as number }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.contacts.create({ kind: 'customer', nameAr: 'x', paymentTermsDays: 'soon' as unknown as number }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.contacts.create({ kind: 'customer', nameAr: 'x', creditLimit: '12,5x' }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.s.assets.register({ code: 'Y', nameAr: 'y', acquisitionDate: '2026-01-01', cost: '100.00', lifeMonths: '12' as unknown as number }).lifeMonths).toBe(12);
  });
});

describe('payroll', () => {
  const setupPayroll = () => {
    t.s.payroll.setRule({ country: 'SA', name: 'GOSI', appliesTo: 'national', base: 'basic_housing', employeePct: '9', employerPct: '11' });
    return t.s.payroll.createEmployee({ code: 'E1', nameAr: 'موظف', hireDate: '2025-01-01', isNational: true, basic: '5000.00', housing: '1250.00', transport: '500.00' });
  };

  it('computes payslips, posts to the ledger, recovers loans and pays', () => {
    const e = setupPayroll();
    t.s.payroll.issueLoan({ employeeId: e.id, amount: '1000.00', installment: '400.00', date: '2026-02-20' });
    const run = t.s.payroll.createRun('2026-03');
    const s = run.payslips[0]!;
    expect(s.grossMinor).toBe(675000); expect(s.employeeInsuranceMinor).toBe(56250); expect(s.employerInsuranceMinor).toBe(68750);
    expect(s.loanDeductionMinor).toBe(40000); expect(s.netMinor).toBe(675000 - 56250 - 40000);
    expect(t.code(() => t.s.payroll.createRun('2026-03'))).toBe('LEDGER_DUPLICATE');

    t.s.payroll.postRun(run.id);
    expect(t.bal('5201')).toBe(675000); expect(t.bal('5204')).toBe(68750);
    expect(t.bal('2103')).toBe(-578750); expect(t.bal('2104')).toBe(-(56250 + 68750)); expect(t.bal('1106')).toBe(100000 - 40000);
    expect(t.s.payroll.listLoans(e.id)[0]!.balanceMinor).toBe(60000);
    expect(t.code(() => t.s.payroll.deleteRun(run.id))).toBe('LEDGER_POSTED_IMMUTABLE');
    t.s.payroll.payRun(run.id, { date: '2026-03-31' });
    expect(t.bal('2103')).toBe(0); expect(t.s.payroll.getRun(run.id).status).toBe('paid');
    expect(t.s.reports.trialBalance().balanced).toBe(true);
  });

  it('prorates a mid-month hire and applies no insurance without configured rules', () => {
    const e = t.s.payroll.createEmployee({ code: 'E2', nameAr: 'جديد', hireDate: '2026-03-16', basic: '5000.00' });
    const s = t.s.payroll.createRun('2026-03').payslips.find((x) => x.employeeId === e.id)!;
    expect(s.basicMinor).toBe(258065);                      // 16 of 31 days
    expect(s.employeeInsuranceMinor).toBe(0);
  });

  it('calculates end-of-service per country rules and books the provision', () => {
    const base = { hireDate: '2020-01-01', endDate: '2026-01-01', basicMinor: 800000, allowancesMinor: 0 };
    expect(calcEndOfService({ country: 'SA', reason: 'termination', ...base }).amountMinor).toBe(2804384);
    expect(calcEndOfService({ country: 'SA', reason: 'resignation', ...base }).amountMinor).toBe(1869589);   // ⅔ for 5–10 years
    expect(calcEndOfService({ country: 'SA', reason: 'resignation', ...base, hireDate: '2025-06-01' }).amountMinor).toBe(0);
    expect(calcEndOfService({ country: 'AE', reason: 'termination', ...base, basicMinor: 1000000 }).amountMinor).toBe(4505479);
    expect(() => calcEndOfService({ country: 'XX', reason: 'termination', ...base })).toThrow();

    const e = t.s.payroll.createEmployee({ code: 'E3', nameAr: 'منتهي', hireDate: '2020-01-01', basic: '8000.00' });
    const r = t.s.payroll.terminate(e.id, '2026-01-01', 'termination');
    expect(r.amountMinor).toBe(2804384); expect(t.bal('5209')).toBe(2804384); expect(t.bal('2105')).toBe(-2804384);
    expect(t.code(() => t.s.payroll.terminate(e.id, '2026-02-01', 'termination'))).toBe('LEDGER_BAD_STATE');
  });
});
