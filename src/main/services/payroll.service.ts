import type { DB } from '../db';
import { mulDivRound, parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { calcEndOfService, EOSB_COUNTRIES, EOSB_RULES_VERSION, type EosbReason } from './eosb';
import { LedgerError, bad, badState, notFound, inTx } from './errors';
import { daysBetween, daysInMonth, firstDayOfMonth, isIsoDate, lastDayOfMonth } from '../util/dates';

export interface EmployeeInput {
  code: string; nameAr: string; nameEn?: string; hireDate: string; country?: string; isNational?: boolean;
  basic: string; housing?: string; transport?: string; other?: string; isActive?: boolean;
}
interface EmpRow { id: number; code: string; name_ar: string; name_en: string | null; hire_date: string; termination_date: string | null; country: string; is_national: number; basic_minor: number; housing_minor: number; transport_minor: number; other_minor: number; is_active: number }
const mapEmp = (e: EmpRow) => ({ id: e.id, code: e.code, nameAr: e.name_ar, nameEn: e.name_en, hireDate: e.hire_date, terminationDate: e.termination_date, country: e.country, isNational: !!e.is_national, basicMinor: e.basic_minor, housingMinor: e.housing_minor, transportMinor: e.transport_minor, otherMinor: e.other_minor, isActive: !!e.is_active });
interface Rule { country: string; name: string; applies_to: string; base: 'basic' | 'basic_housing' | 'gross'; employee_bp: number; employer_bp: number; cap_minor: number }
interface Slip { id: number; employee_id: number; gross_minor: number; employee_insurance_minor: number; employer_insurance_minor: number; loan_deduction_minor: number; net_minor: number }

export class PayrollService {
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private audit: AuditService) {}

  // ───────────── employees ─────────────
  listEmployees(f: { includeInactive?: boolean } = {}) {
    return (this.db.prepare(`SELECT * FROM employees ${f.includeInactive ? '' : 'WHERE is_active = 1'} ORDER BY code`).all() as EmpRow[]).map(mapEmp);
  }
  getEmployee(id: number) {
    const r = this.db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as EmpRow | undefined;
    if (!r) throw notFound(`Employee ${id}`);
    return mapEmp(r);
  }
  createEmployee(i: EmployeeInput, actor = 'system') {
    if (!isIsoDate(i.hireDate)) throw bad('Invalid hire date');
    const mu = this.settings.base().minorUnits; const m = (s?: string) => (s ? parseMoney(s, mu) : 0);
    return inTx(this.db, () => {
      const r = this.db.prepare(
        `INSERT INTO employees(code,name_ar,name_en,hire_date,country,is_national,basic_minor,housing_minor,transport_minor,other_minor) VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(i.code.trim(), i.nameAr.trim(), i.nameEn ?? null, i.hireDate, (i.country ?? 'SA').toUpperCase(), i.isNational ? 1 : 0, m(i.basic), m(i.housing), m(i.transport), m(i.other));
      this.audit.append(actor, 'employee.create', 'employee', Number(r.lastInsertRowid), { code: i.code });
      return this.getEmployee(Number(r.lastInsertRowid));
    });
  }
  updateEmployee(id: number, i: Partial<EmployeeInput>, actor = 'system') {
    const mu = this.settings.base().minorUnits; const m = (s: string | undefined, cur: number) => (s !== undefined && s !== '' ? parseMoney(s, mu) : cur);
    return inTx(this.db, () => {
      const c = this.getEmployee(id);
      this.db.prepare('UPDATE employees SET name_ar=?, name_en=?, country=?, is_national=?, basic_minor=?, housing_minor=?, transport_minor=?, other_minor=?, is_active=? WHERE id=?')
        .run(i.nameAr ?? c.nameAr, i.nameEn ?? c.nameEn, (i.country ?? c.country).toUpperCase(), (i.isNational ?? c.isNational) ? 1 : 0, m(i.basic, c.basicMinor), m(i.housing, c.housingMinor), m(i.transport, c.transportMinor), m(i.other, c.otherMinor), (i.isActive ?? c.isActive) ? 1 : 0, id);
      this.audit.append(actor, 'employee.update', 'employee', id);
      return this.getEmployee(id);
    });
  }

  // ───────────── statutory rules (data, not code) ─────────────
  listRules() {
    return (this.db.prepare('SELECT * FROM payroll_rules ORDER BY country, name').all() as (Rule & { id: number })[])
      .map((r) => ({ id: r.id, country: r.country, name: r.name, appliesTo: r.applies_to, base: r.base, employeeBp: r.employee_bp, employerBp: r.employer_bp, capMinor: r.cap_minor }));
  }
  /** Rates are percentages with up to 2 decimals ("9.75"). The company is responsible for entering current statutory rates. */
  setRule(i: { country: string; name: string; appliesTo?: 'national' | 'expat' | 'all'; base?: 'basic' | 'basic_housing' | 'gross'; employeePct: string; employerPct: string; cap?: string }, actor = 'system') {
    const mu = this.settings.base().minorUnits;
    this.db.prepare(
      `INSERT INTO payroll_rules(country,name,applies_to,base,employee_bp,employer_bp,cap_minor) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(country,name) DO UPDATE SET applies_to=excluded.applies_to, base=excluded.base, employee_bp=excluded.employee_bp, employer_bp=excluded.employer_bp, cap_minor=excluded.cap_minor`
    ).run(i.country.toUpperCase(), i.name, i.appliesTo ?? 'all', i.base ?? 'basic', parseMoney(i.employeePct, 2), parseMoney(i.employerPct, 2), i.cap ? parseMoney(i.cap, mu) : 0);
    this.audit.append(actor, 'payroll.setRule', 'payroll_rule', `${i.country}/${i.name}`);
  }
  deleteRule(id: number) { this.db.prepare('DELETE FROM payroll_rules WHERE id = ?').run(id); }

  // ───────────── loans ─────────────
  listLoans(employeeId?: number) {
    const rows = (employeeId ? this.db.prepare('SELECT * FROM employee_loans WHERE employee_id = ? ORDER BY id DESC').all(employeeId) : this.db.prepare('SELECT * FROM employee_loans ORDER BY id DESC').all()) as
      { id: number; employee_id: number; issued_date: string; principal_minor: number; installment_minor: number; balance_minor: number; status: string }[];
    return rows.map((l) => ({ id: l.id, employeeId: l.employee_id, issuedDate: l.issued_date, principalMinor: l.principal_minor, installmentMinor: l.installment_minor, balanceMinor: l.balance_minor, status: l.status }));
  }
  issueLoan(i: { employeeId: number; amount: string; installment: string; date: string; paidFromAccountCode?: string }, actor = 'system') {
    const mu = this.settings.base().minorUnits;
    return inTx(this.db, () => {
      const emp = this.getEmployee(i.employeeId);
      const principal = parseMoney(i.amount, mu), inst = parseMoney(i.installment, mu);
      if (principal <= 0 || inst <= 0) throw bad('Amount and installment must be positive');
      const src = (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(i.paidFromAccountCode ?? this.settings.require('acc_bank')) as { id: number } | undefined)?.id;
      if (!src) throw bad('Payment account not found');
      const e = this.journal.postNow({ date: i.date, description: `Loan to ${emp.code}`, sourceType: 'employee_loan',
        lines: [{ accountId: this.settings.accountId('acc_loans'), debitMinor: principal, creditMinor: 0 }, { accountId: src, debitMinor: 0, creditMinor: principal }] }, actor);
      const r = this.db.prepare('INSERT INTO employee_loans(employee_id,issued_date,principal_minor,installment_minor,balance_minor,journal_entry_id) VALUES (?,?,?,?,?,?)').run(emp.id, i.date, principal, inst, principal, e.id);
      this.audit.append(actor, 'payroll.loan', 'employee_loan', Number(r.lastInsertRowid), { principal });
      return { id: Number(r.lastInsertRowid), entryNo: e.entryNo };
    });
  }

  // ───────────── payroll runs ─────────────
  createRun(period: string, actor = 'system') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw bad('Period must be yyyy-mm');
    return inTx(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM payroll_runs WHERE period = ?').get(period)) throw new LedgerError('LEDGER_DUPLICATE', `A payroll run for ${period} already exists`);
      const start = firstDayOfMonth(period), end = lastDayOfMonth(period), dim = daysInMonth(period);
      const emps = this.db.prepare(`SELECT * FROM employees WHERE is_active = 1 AND hire_date <= ? AND (termination_date IS NULL OR termination_date >= ?) ORDER BY code`).all(end, start) as EmpRow[];
      if (!emps.length) throw bad('No employees to pay for this period');
      const runId = Number(this.db.prepare('INSERT INTO payroll_runs(period) VALUES (?)').run(period).lastInsertRowid);
      for (const e of emps) {
        const from = e.hire_date > start ? e.hire_date : start;
        const to = e.termination_date && e.termination_date < end ? e.termination_date : end;
        const worked = daysBetween(from, to) + 1;
        const pr = (x: number) => (worked >= dim ? x : mulDivRound(x, worked, dim));
        const basic = pr(e.basic_minor), housing = pr(e.housing_minor);
        const allowances = pr(e.housing_minor) + pr(e.transport_minor) + pr(e.other_minor);
        const gross = basic + allowances;
        let empIns = 0, erIns = 0;
        for (const r of this.db.prepare(`SELECT * FROM payroll_rules WHERE country = ? AND (applies_to = 'all' OR applies_to = ?)`).all(e.country, e.is_national ? 'national' : 'expat') as Rule[]) {
          let b = r.base === 'basic' ? basic : r.base === 'basic_housing' ? basic + housing : gross;
          if (r.cap_minor > 0) b = Math.min(b, r.cap_minor);
          empIns += mulDivRound(b, r.employee_bp, 10000); erIns += mulDivRound(b, r.employer_bp, 10000);
        }
        const loanDue = (this.db.prepare(`SELECT COALESCE(SUM(MIN(installment_minor, balance_minor)),0) AS s FROM employee_loans WHERE employee_id = ? AND status = 'active'`).get(e.id) as { s: number }).s;
        const loan = Math.max(0, Math.min(loanDue, gross - empIns)); // never let a payslip go negative
        this.db.prepare(
          `INSERT INTO payslips(run_id,employee_id,basic_minor,allowances_minor,gross_minor,employee_insurance_minor,employer_insurance_minor,loan_deduction_minor,net_minor) VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(runId, e.id, basic, allowances, gross, empIns, erIns, loan, gross - empIns - loan);
      }
      this.audit.append(actor, 'payroll.createRun', 'payroll_run', runId, { period });
      return this.getRun(runId);
    });
  }
  deleteRun(runId: number, actor = 'system') {
    inTx(this.db, () => {
      const r = this.rawRun(runId);
      if (r.status !== 'draft') throw new LedgerError('LEDGER_POSTED_IMMUTABLE', 'Posted payroll runs cannot be deleted');
      this.db.prepare('DELETE FROM payroll_runs WHERE id = ?').run(runId);
      this.audit.append(actor, 'payroll.deleteRun', 'payroll_run', runId);
    });
  }
  private rawRun(id: number) {
    const r = this.db.prepare('SELECT * FROM payroll_runs WHERE id = ?').get(id) as { id: number; period: string; status: 'draft' | 'posted' | 'paid'; journal_entry_id: number | null; payment_entry_id: number | null } | undefined;
    if (!r) throw notFound(`Payroll run ${id}`);
    return r;
  }
  getRun(id: number) {
    const r = this.rawRun(id);
    const slips = this.db.prepare(
      `SELECT p.*, e.code, e.name_ar FROM payslips p JOIN employees e ON e.id = p.employee_id WHERE p.run_id = ? ORDER BY e.code`
    ).all(id) as (Slip & { code: string; name_ar: string; basic_minor: number; allowances_minor: number; other_deduction_minor: number })[];
    const sum = (k: keyof Slip) => slips.reduce((s, x) => s + (x[k] as number), 0);
    return {
      id: r.id, period: r.period, status: r.status, journalEntryId: r.journal_entry_id, paymentEntryId: r.payment_entry_id,
      totals: { grossMinor: sum('gross_minor'), employeeInsuranceMinor: sum('employee_insurance_minor'), employerInsuranceMinor: sum('employer_insurance_minor'), loanMinor: sum('loan_deduction_minor'), netMinor: sum('net_minor') },
      payslips: slips.map((s) => ({ id: s.id, employeeId: s.employee_id, code: s.code, nameAr: s.name_ar, basicMinor: s.basic_minor, allowancesMinor: s.allowances_minor, grossMinor: s.gross_minor,
        employeeInsuranceMinor: s.employee_insurance_minor, employerInsuranceMinor: s.employer_insurance_minor, loanDeductionMinor: s.loan_deduction_minor, netMinor: s.net_minor }))
    };
  }
  listRuns() { return (this.db.prepare('SELECT id FROM payroll_runs ORDER BY period DESC').all() as { id: number }[]).map((r) => this.getRun(r.id)); }

  /** Books the run to the ledger (salaries + employer insurance expense; payables; loan recoveries) and reduces loan balances. */
  postRun(runId: number, actor = 'system') {
    return inTx(this.db, () => {
      const run = this.getRun(runId);
      if (run.status !== 'draft') throw badState('Only draft runs can be posted');
      const t = run.totals;
      const lines: MinorLine[] = [
        { accountId: this.settings.accountId('acc_salaries'), debitMinor: t.grossMinor, creditMinor: 0 },
        { accountId: this.settings.accountId('acc_insurance_expense'), debitMinor: t.employerInsuranceMinor, creditMinor: 0 },
        { accountId: this.settings.accountId('acc_salaries_payable'), debitMinor: 0, creditMinor: t.netMinor },
        { accountId: this.settings.accountId('acc_insurance_payable'), debitMinor: 0, creditMinor: t.employeeInsuranceMinor + t.employerInsuranceMinor },
        { accountId: this.settings.accountId('acc_loans'), debitMinor: 0, creditMinor: t.loanMinor }
      ].filter((l) => l.debitMinor > 0 || l.creditMinor > 0);
      const e = this.journal.postNow({ date: lastDayOfMonth(run.period), description: `Payroll ${run.period}`, lines, sourceType: 'payroll', sourceId: String(runId) }, actor);
      for (const s of run.payslips) {
        let left = s.loanDeductionMinor;
        for (const l of this.db.prepare(`SELECT id, installment_minor, balance_minor FROM employee_loans WHERE employee_id = ? AND status = 'active' ORDER BY id`).all(s.employeeId) as { id: number; installment_minor: number; balance_minor: number }[]) {
          if (left <= 0) break;
          const d = Math.min(left, l.installment_minor, l.balance_minor);
          this.db.prepare(`UPDATE employee_loans SET balance_minor = balance_minor - ?, status = CASE WHEN balance_minor - ? = 0 THEN 'closed' ELSE 'active' END WHERE id = ?`).run(d, d, l.id);
          left -= d;
        }
      }
      this.db.prepare(`UPDATE payroll_runs SET status = 'posted', journal_entry_id = ? WHERE id = ?`).run(e.id, runId);
      this.audit.append(actor, 'payroll.post', 'payroll_run', runId, { entryNo: e.entryNo });
      return this.getRun(runId);
    });
  }

  payRun(runId: number, i: { date: string; accountCode?: string }, actor = 'system') {
    return inTx(this.db, () => {
      const run = this.getRun(runId);
      if (run.status !== 'posted') throw badState('Post the run before paying it');
      const acc = (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(i.accountCode ?? this.settings.require('acc_bank')) as { id: number } | undefined)?.id;
      if (!acc) throw bad('Payment account not found');
      const e = this.journal.postNow({ date: i.date, description: `Salary payment ${run.period}`, sourceType: 'payroll_payment', sourceId: String(runId),
        lines: [{ accountId: this.settings.accountId('acc_salaries_payable'), debitMinor: run.totals.netMinor, creditMinor: 0 }, { accountId: acc, debitMinor: 0, creditMinor: run.totals.netMinor }] }, actor);
      this.db.prepare(`UPDATE payroll_runs SET status = 'paid', payment_entry_id = ? WHERE id = ?`).run(e.id, runId);
      this.audit.append(actor, 'payroll.pay', 'payroll_run', runId);
      return this.getRun(runId);
    });
  }

  // ───────────── end of service ─────────────
  endOfService(employeeId: number, endDate: string, reason: EosbReason) {
    const e = this.getEmployee(employeeId);
    return { ...calcEndOfService({ country: e.country, hireDate: e.hireDate, endDate, basicMinor: e.basicMinor, allowancesMinor: e.housingMinor + e.transportMinor + e.otherMinor, reason }), verification: this.eosbVerification(e.country) };
  }
  /** Has a labour-law adviser signed off the rule table that is in this build for this country? Until then every result is flagged "unverified". */
  eosbVerification(country: string): { verified: boolean; by: string | null; date: string | null; rulesVersion: string; signedVersion: string | null } {
    let s: { by?: string; date?: string; version?: string } | undefined;
    try { s = (JSON.parse(this.settings.get('eosb_signoff') ?? '{}') as Record<string, { by?: string; date?: string; version?: string }>)[country.toUpperCase()]; } catch { s = undefined; }
    const ok = !!s && s.version === EOSB_RULES_VERSION && !!s.by;
    return { verified: ok, by: ok ? s!.by ?? null : null, date: ok ? s!.date ?? null : null, rulesVersion: EOSB_RULES_VERSION, signedVersion: s?.version ?? null };
  }
  /** Records the adviser's sign-off (name + date) for the rules version in this build. Bumping the version invalidates every earlier sign-off. */
  signOffEosb(country: string, adviser: string, date: string, actor = 'system') {
    const c = country.toUpperCase();
    if (!(EOSB_COUNTRIES as readonly string[]).includes(c)) throw bad(`No end-of-service rules for ${country}`);
    if (!adviser?.trim() || adviser.length > 120) throw bad('Adviser name is required');
    if (!isIsoDate(date)) throw bad('Invalid date');
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(this.settings.get('eosb_signoff') ?? '{}'); } catch { /* start fresh */ }
    all[c] = { by: adviser.trim(), date, version: EOSB_RULES_VERSION };
    this.settings.set('eosb_signoff', JSON.stringify(all));
    this.audit.append(actor, 'payroll.eosbSignOff', 'settings', c, { adviser: adviser.trim(), date, version: EOSB_RULES_VERSION });
    return this.eosbVerification(c);
  }
  /** Records the termination and books the gratuity (expense vs. provision/payable); settlement is paid later via a journal entry or bank payment. */
  terminate(employeeId: number, endDate: string, reason: EosbReason, actor = 'system') {
    return inTx(this.db, () => {
      const e = this.getEmployee(employeeId);
      if (e.terminationDate) throw badState('Employee is already terminated');
      const r = this.endOfService(employeeId, endDate, reason);
      let entryNo: string | null = null;
      if (r.amountMinor > 0) {
        entryNo = this.journal.postNow({ date: endDate, description: `End-of-service ${e.code}`, sourceType: 'end_of_service', sourceId: String(employeeId),
          lines: [{ accountId: this.settings.accountId('acc_eosb_expense'), debitMinor: r.amountMinor, creditMinor: 0 }, { accountId: this.settings.accountId('acc_eosb_provision'), debitMinor: 0, creditMinor: r.amountMinor }] }, actor).entryNo;
      }
      this.db.prepare('UPDATE employees SET termination_date = ?, is_active = 0 WHERE id = ?').run(endDate, employeeId);
      this.audit.append(actor, 'employee.terminate', 'employee', employeeId, { reason, amount: r.amountMinor, rule: r.rule, rulesVerified: r.verification.verified });
      return { ...r, entryNo };
    });
  }
}
