import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers';
import { BUSINESS_TYPES, COUNTRIES, HOME_KEYS, type BusinessTypeId } from '../src/shared/businessTypes';
import { TEMPLATES } from '../src/main/services/onboarding.service';
import { BUILTIN_PLUGINS } from '../src/main/plugins/builtin';
let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
const base = { companyNameAr: 'شركة الاختبار', companyNameEn: 'Test Co', vatNumber: '300000000000003', baseCurrency: 'SAR', fiscalYearStart: '2026-04-01', country: 'SA' as const, vatRateBp: 1500, businessTypes: ['store'] as BusinessTypeId[] };

describe('onboarding wizard', () => {
  it('reports setup as needed on a fresh company and closed afterwards', () => {
    expect(t.s.onboarding.status().needed).toBe(true);
    t.s.onboarding.complete({ ...base, openingBalances: [] });
    const st = t.s.onboarding.status(); expect(st.needed).toBe(false); expect(st.done).toBe(true);
  });
  it('sets identity, replaces the auto fiscal year, adds template accounts once', () => {
    const r = t.s.onboarding.complete({ ...base, openingBalances: [] });
    expect(r.fiscalYear).toBe('2026/2027'); expect(r.accountsAdded.sort()).toEqual(['1110', '5102', '5216', '5301']);
    expect(t.s.settings.get('company_name')).toBe('شركة الاختبار');
    const fy = t.db.prepare('SELECT start_date s, end_date e FROM fiscal_years').all() as { s: string; e: string }[];
    expect(fy).toEqual([{ s: '2026-04-01', e: '2027-03-31' }]);
    expect((t.db.prepare(`SELECT legal_name_en n FROM companies`).get() as { n: string }).n).toBe('Test Co');
  });
  it('posts balanced opening balances dated at the fiscal year start', () => {
    const r = t.s.onboarding.complete({ ...base, businessTypes: [], openingBalances: [
      { accountCode: '1101', debit: '5000.00' }, { accountCode: '1102', debit: '20000.00' }, { accountCode: '3101', credit: '25000.00' }] });
    expect(r.openingEntryId).toHaveLength(26);
    expect(t.bal('1101')).toBe(500000); expect(t.bal('3101')).toBe(-2500000);
    const e = t.s.journal.get(r.openingEntryId!); expect(e.status).toBe('posted'); expect(e.date).toBe('2026-04-01'); expect(e.sourceType).toBe('opening');
  });
  it('rejects unbalanced or invalid balances and leaves NOTHING half-configured', () => {
    expect(t.code(() => t.s.onboarding.complete({ ...base, openingBalances: [{ accountCode: '1101', debit: '100.00' }, { accountCode: '3101', credit: '90.00' }] }))).toBe('LEDGER_UNBALANCED');
    expect(t.code(() => t.s.onboarding.complete({ ...base, openingBalances: [{ accountCode: '11', debit: '1.00' }, { accountCode: '3101', credit: '1.00' }] }))).toBe('LEDGER_INVALID_INPUT');   // group account
    expect(t.code(() => t.s.onboarding.complete({ ...base, openingBalances: [{ accountCode: '9999', debit: '1.00' }, { accountCode: '3101', credit: '1.00' }] }))).toBe('LEDGER_INVALID_INPUT');
    expect(t.s.onboarding.status().needed).toBe(true);                                       // rolled back: wizard can be retried
    expect(t.db.prepare(`SELECT 1 FROM accounts WHERE code='1110'`).get()).toBe(undefined);    // template accounts rolled back too
    expect((t.db.prepare('SELECT COUNT(*) n FROM fiscal_years').get() as { n: number }).n).toBe(1);
  });
  it('cannot run twice or after real transactions exist; skip closes it for good', () => {
    t.s.onboarding.complete({ ...base, openingBalances: [] });
    expect(t.code(() => t.s.onboarding.complete({ ...base, openingBalances: [] }))).toBe('LEDGER_BAD_STATE');
    const u = setup();
    u.s.onboarding.skip('admin'); expect(u.s.onboarding.status().needed).toBe(false);
  });
});

describe('wizard v2: business types, modules, country defaults', () => {
  const ALL = BUSINESS_TYPES.map((b) => b.id);

  it('every business type completes the wizard: its accounts, its module, its home screen', () => {
    for (const bt of BUSINESS_TYPES) {
      const u = setup();
      const r = u.s.onboarding.complete({ ...base, businessTypes: [bt.id], openingBalances: [] });
      for (const a of TEMPLATES[bt.id]) {
        const row = u.db.prepare('SELECT name_en n, type t FROM accounts WHERE code = ?').get(a.code) as { n: string; t: string } | undefined;
        expect(row, `${bt.id}: account ${a.code}`).toEqual({ n: a.nameEn, t: a.type });
      }
      expect(r.modulesEnabled, bt.id).toEqual(bt.plugin ? [bt.plugin] : []);
      expect(u.s.plugins.enabledIds(), bt.id).toEqual(bt.plugin ? [bt.plugin] : []);
      expect(r.home, bt.id).toBe(bt.home);
      expect(HOME_KEYS).toContain(r.home);
      expect(u.s.settings.get('business_types')).toBe(JSON.stringify([bt.id]));
    }
  });

  it('no code is defined twice with a different meaning, across types and against the modules\' own seeded accounts', () => {
    const seen = new Map<string, string>();
    for (const [bt, list] of Object.entries(TEMPLATES)) for (const a of list) {
      const def = JSON.stringify([a.nameAr, a.nameEn, a.type, a.parent]);
      expect(seen.get(a.code) ?? def, `code ${a.code} (${bt}) is defined differently by another business type`).toBe(def);
      seen.set(a.code, def);
    }
    const u = setup();                                    // what the modules seed on their own
    for (const p of BUILTIN_PLUGINS) u.s.plugins.enable(p.id, 'test');
    const seeded = new Map((u.db.prepare('SELECT code, name_ar ar, name_en en, type t FROM accounts').all() as { code: string; ar: string; en: string; t: string }[]).map((r) => [r.code, r]));
    for (const list of Object.values(TEMPLATES)) for (const a of list) {
      const m = seeded.get(a.code); if (!m) continue;
      expect([m.ar, m.en, m.t], `template account ${a.code} collides with a different account seeded by a module or the base chart`).toEqual([a.nameAr, a.nameEn, a.type]);
    }
  });

  it('choosing all types at once works: union of accounts, union of modules, first choice decides the home', () => {
    const u = setup();
    const r = u.s.onboarding.complete({ ...base, businessTypes: ['factory', ...ALL.filter((x) => x !== 'factory')], openingBalances: [] });
    expect(r.modulesEnabled.sort()).toEqual(['clinic', 'exchange', 'factory', 'farm', 'restaurant']);
    expect(r.home).toBe('items');
    const codes = new Set(Object.values(TEMPLATES).flat().map((a) => a.code));
    for (const c of codes) expect(u.db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(c), `account ${c}`).toBeTruthy();
    for (const role of ['waiter', 'production', 'receptionist', 'doctor', 'farm_manager', 'exchange_clerk']) expect(u.s.plugins.roles()).toContain(role);
  });

  it('stores the country and its VAT rate; rejects nonsense', () => {
    const u = setup();
    u.s.onboarding.complete({ ...base, country: 'AE', baseCurrency: 'AED', vatRateBp: 500, businessTypes: [], openingBalances: [] });
    expect(u.s.settings.get('vat_default_bp')).toBe('500'); expect(u.s.settings.get('country')).toBe('AE'); expect(u.s.settings.base().code).toBe('AED');
    const v = setup();
    expect(v.code(() => v.s.onboarding.complete({ ...base, vatRateBp: 5000, openingBalances: [] }))).toBe('LEDGER_INVALID_INPUT');
    expect(v.code(() => v.s.onboarding.complete({ ...base, businessTypes: ['spaceship' as never], openingBalances: [] }))).toBe('LEDGER_INVALID_INPUT');
    expect(v.code(() => v.s.onboarding.complete({ ...base, country: 'XX' as never, openingBalances: [] }))).toBe('LEDGER_INVALID_INPUT');
    expect(v.s.onboarding.status().needed).toBe(true);
  });

  it('modules are installed atomically with the wizard: a failure leaves no half-installed module', () => {
    const u = setup();
    const bad = { ...base, businessTypes: ['restaurant'] as BusinessTypeId[], openingBalances: [{ accountCode: '1101', debit: '100.00' }, { accountCode: '3101', credit: '90.00' }] };
    expect(u.code(() => u.s.onboarding.complete(bad))).toBe('LEDGER_UNBALANCED');
    expect(u.s.plugins.enabledIds()).toEqual([]);
    expect(u.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'rest_checks'`).get()).toBe(undefined);
    expect(u.db.prepare(`SELECT 1 FROM plugin_migrations`).get()).toBe(undefined);
    expect(u.db.prepare(`SELECT 1 FROM accounts WHERE code = '4111'`).get()).toBe(undefined);
    expect(u.s.onboarding.status().needed).toBe(true);                                         // can be retried
    u.s.onboarding.complete({ ...bad, openingBalances: [] });                                    // and then succeeds
    expect(u.s.plugins.enabledIds()).toEqual(['restaurant']);
  });

  it('the shared constants are consistent with the rest of the system', () => {
    for (const bt of BUSINESS_TYPES) if (bt.plugin) expect(BUILTIN_PLUGINS.map((p) => p.id), `${bt.id} → module`).toContain(bt.plugin);
    const u = setup(); const have = new Set((u.db.prepare('SELECT code FROM currencies').all() as { code: string }[]).map((r) => r.code));
    for (const c of COUNTRIES) expect(have.has(c.currency), `${c.code} currency ${c.currency}`).toBe(true);
  });

  it('docs/BUSINESS_TYPES.md (the accountant\'s review sheet) lists every account, type, country and VAT default in the code', () => {
    const doc = fs.readFileSync(path.join(__dirname, '../docs/BUSINESS_TYPES.md'), 'utf8');
    for (const [bt, list] of Object.entries(TEMPLATES)) for (const a of list) expect(doc, `${bt}: ${a.code} ${a.nameEn}`).toContain(`| ${a.code}`);
    for (const a of Object.values(TEMPLATES).flat()) expect(doc, `${a.code} name`).toContain(a.nameEn);
    for (const b of BUSINESS_TYPES) expect(doc, b.id).toContain(b.en);
    for (const c of COUNTRIES) expect(doc, c.code).toContain(`| ${c.en} (${c.code}) | ${c.currency} | ${c.vatBp / 100}% |`);
  });
});
