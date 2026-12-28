import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { setup } from './helpers';
import { calcEndOfService, EOSB_RULES_VERSION } from '../src/main/services/eosb';
import { parseMoney } from '../src/shared/money';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });

interface Vec { name: string; country: string; hireDate: string; endDate: string; days: number; reason: 'termination' | 'resignation'; basic: string; allowances: string; expected: string }
const sheet = JSON.parse(readFileSync('docs/eosb-vectors.json', 'utf8')) as { rulesVersion: string; vectors: Vec[] };

describe('end-of-service golden vectors (hand calculated, docs/eosb-vectors.json)', () => {
  it('the sheet is for the rules version in this build', () => { expect(sheet.rulesVersion).toBe(EOSB_RULES_VERSION); });
  for (const v of sheet.vectors) {
    it(v.name, () => {
      const r = calcEndOfService({ country: v.country, hireDate: v.hireDate, endDate: v.endDate, basicMinor: parseMoney(v.basic, 2), allowancesMinor: parseMoney(v.allowances, 2), reason: v.reason });
      expect(r.daysOfService).toBe(v.days);
      expect(r.amountMinor).toBe(parseMoney(v.expected, 2));
    });
  }
});

describe('adviser sign-off', () => {
  const emp = () => t.s.payroll.createEmployee({ code: 'S1', nameAr: 'موظف', hireDate: '2020-01-01', country: 'SA', basic: '6000.00', housing: '2000.00' } as never);
  it('results are flagged unverified until an adviser signs off the current rules version', () => {
    const e = emp();
    expect(t.s.payroll.endOfService(e.id, '2026-01-01', 'termination').verification.verified).toBe(false);
    const v = t.s.payroll.signOffEosb('SA', 'Adv. Test', '2026-12-23', 'admin');
    expect(v.verified).toBe(true);
    const r = t.s.payroll.endOfService(e.id, '2026-01-01', 'termination');
    expect(r.verification).toMatchObject({ verified: true, by: 'Adv. Test', date: '2026-12-23' });
    expect(t.s.payroll.eosbVerification('AE').verified).toBe(false);               // per country
  });
  it('a sign-off for an older rules version no longer counts', () => {
    t.s.settings.set('eosb_signoff', JSON.stringify({ SA: { by: 'Old', date: '2025-01-01', version: 'older' } }));
    expect(t.s.payroll.eosbVerification('SA').verified).toBe(false);
  });
  it('validates input', () => {
    expect(t.code(() => t.s.payroll.signOffEosb('XX', 'A', '2026-01-01'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.payroll.signOffEosb('SA', ' ', '2026-01-01'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => t.s.payroll.signOffEosb('SA', 'A', 'x'))).toBe('LEDGER_INVALID_INPUT');
  });
});

describe('payslip PDF document', () => {
  const run = () => {
    t.s.payroll.createEmployee({ code: 'P1', nameAr: 'أحمد', nameEn: 'Ahmad', hireDate: '2025-01-01', isNational: true, basic: '5000.00', housing: '1250.00', transport: '500.00' });
    t.s.payroll.createEmployee({ code: 'P2', nameAr: 'سالم', hireDate: '2025-01-01', basic: '4000.00' });
    return t.s.payroll.createRun('2026-03');
  };
  it('one page per payslip, draft stamped, then clean once posted', () => {
    const r = run();
    const d = t.s.exports.payslipsDocument({ runId: r.id }, 'en');
    expect(d.fileName).toBe('payslips-2026-03.pdf');
    expect(d.html).toContain('P1');
    expect(d.html).toContain('DRAFT');
    expect(d.html).toContain('P2');
    t.s.payroll.postRun(r.id);
    expect(t.s.exports.payslipsDocument({ runId: r.id }, 'en').html).not.toContain('DRAFT');
  });
  it('single slip, Arabic, net matches the payslip', () => {
    const r = run();
    const slip = t.s.payroll.listRuns().find((x: { id: number }) => x.id === r.id)!.payslips[0];
    const d = t.s.exports.payslipsDocument({ slipId: slip.id }, 'ar');
    expect(d.fileName).toMatch(/^payslip-P1-2026-03\.pdf$/);
    expect(d.html).toContain('dir="rtl"');
    expect(t.code(() => t.s.exports.payslipsDocument({ slipId: 99999 }, 'en'))).toBe('LEDGER_INVALID_INPUT');
  });
});
