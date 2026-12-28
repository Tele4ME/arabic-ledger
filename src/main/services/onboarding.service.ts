import type { DB } from '../db';
import { currentScope } from '../db/scope';
import { LedgerError, bad, inTx } from './errors';
import type { SettingsService } from './settings.service';
import type { AccountsService } from './accounts.service';
import type { JournalService } from './journal.service';
import type { AuditService } from './audit.service';
import type { PluginRuntime } from '../plugins/runtime';
import { BUSINESS_TYPES, COUNTRIES, homeFor, type BusinessTypeId, type CountryCode } from '../../shared/businessTypes';

interface TplAccount { code: string; nameAr: string; nameEn: string; type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'; parent: string }
const acc = (code: string, nameAr: string, nameEn: string, type: TplAccount['type'], parent: string): TplAccount => ({ code, nameAr, nameEn, type, parent });

/** Accounts several business types need. ONE definition each, so choosing several types can never give a code two meanings. */
const SHRINKAGE = acc('5102', 'تالف وعجز المخزون', 'Inventory shrinkage', 'expense', '5');
const BANK_FEES = acc('5301', 'رسوم البنوك ونقاط البيع', 'Bank & merchant fees', 'expense', '5');
const CASH_OVER_SHORT = acc('5216', 'عجز وزيادة الصندوق', 'Cash over/short', 'expense', '5');   // identical to the restaurant module's own seed

/**
 * Extra postable accounts layered on the seeded general chart, per business type. Every code is unique to its type except the shared
 * accounts above, and none collides with what the restaurant / factory modules seed (1107–1109, 2106–2107, 4111–4114, 4301–4303, 5212–5216),
 * so any combination of types and modules is safe. Existing codes are skipped, so re-running is harmless.
 * DRAFT: every list needs an accountant's review before release (docs/BUSINESS_TYPES.md).
 */
export const TEMPLATES: Record<BusinessTypeId, TplAccount[]> = {
  store: [acc('1110', 'تسوية بطاقات نقاط البيع', 'POS card clearing', 'asset', '11'), SHRINKAGE, BANK_FEES, CASH_OVER_SHORT],
  services: [acc('1112', 'إيرادات غير مفوترة', 'Unbilled revenue', 'asset', '11'), acc('2108', 'إيرادات مقدمة', 'Deferred revenue', 'liability', '21'),
    acc('4102', 'إيرادات الخدمات', 'Service revenue', 'revenue', '4')],
  warehouse: [acc('1113', 'بضاعة في الطريق', 'Goods in transit', 'asset', '11'), acc('2109', 'بضاعة مستلمة غير مفوترة', 'Goods received not invoiced', 'liability', '21'),
    SHRINKAGE, acc('5105', 'رسوم التخزين والمناولة', 'Storage & handling', 'expense', '5')],
  restaurant: [acc('5103', 'تكلفة المواد الغذائية', 'Food cost', 'expense', '5'), acc('5104', 'مستلزمات المطبخ', 'Kitchen supplies', 'expense', '5'), BANK_FEES],
  factory: [acc('1114', 'مواد خام', 'Raw materials', 'asset', '11'), acc('1115', 'بضاعة تامة الصنع', 'Finished goods', 'asset', '11'),
    acc('5106', 'مصاريف صناعية غير مباشرة فعلية', 'Manufacturing overhead (actual)', 'expense', '5'), acc('5107', 'هالك وإعادة تصنيع', 'Scrap & rework', 'expense', '5')],
  clinic: [acc('4104', 'إيرادات الكشف والاستشارات', 'Consultation revenue', 'revenue', '4'), acc('4105', 'إيرادات الإجراءات والعلاجات', 'Procedures & treatment revenue', 'revenue', '4'),
    acc('4106', 'مبيعات الأدوية والمستلزمات', 'Pharmacy & supplies sales', 'revenue', '4'), acc('5108', 'مستلزمات طبية مستهلكة', 'Medical consumables', 'expense', '5')],
  farm: [acc('1116', 'محاصيل تحت التشغيل', 'Growing crops', 'asset', '11'), acc('1117', 'الثروة الحيوانية', 'Livestock', 'asset', '11'),
    acc('4107', 'مبيعات المحاصيل', 'Crop sales', 'revenue', '4'), acc('4108', 'مبيعات الماشية والمنتجات الحيوانية', 'Livestock & animal product sales', 'revenue', '4'),
    acc('5109', 'البذور والأسمدة والمبيدات', 'Seeds, fertilizers & pesticides', 'expense', '5'), acc('5110', 'الأعلاف', 'Animal feed', 'expense', '5'),
    acc('5111', 'مياه وري', 'Water & irrigation', 'expense', '5'), acc('5112', 'خسائر المحاصيل', 'Crop losses', 'expense', '5')],
  exchange: [acc('1118', 'نقد بالعملات الأجنبية', 'Foreign currency on hand', 'asset', '11'), acc('4109', 'هامش أرباح الصرف', 'Exchange margin income', 'revenue', '4'), CASH_OVER_SHORT]
};

export interface OnboardingInput {
  companyNameAr: string; companyNameEn?: string; vatNumber?: string; address?: string;
  country: CountryCode; baseCurrency: string; vatRateBp: number;
  fiscalYearStart: string;                                   // first day of the fiscal year == date of the opening balances
  businessTypes: BusinessTypeId[];                           // none = the general chart only
  openingBalances: { accountCode: string; debit?: string; credit?: string }[];
}

const addYear = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCFullYear(d.getUTCFullYear() + 1); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };

/** First-run wizard backend: company identity, chart-of-accounts template, fiscal year and opening balances in ONE transaction. */
export class OnboardingService {
  constructor(private db: DB, private settings: SettingsService, private accounts: AccountsService, private journal: JournalService, private audit: AuditService, private plugins: PluginRuntime) {}

  private done(): boolean { return this.settings.get('onboarded') === '1'; }
  private hasData(): boolean {
    const c = currentScope().companyId;
    return !!(this.db.prepare('SELECT 1 FROM journal_entries WHERE company_id = ? LIMIT 1').get(c) || this.db.prepare('SELECT 1 FROM invoices WHERE company_id = ? LIMIT 1').get(c));
  }
  status() {
    const hasData = this.hasData();
    return { needed: !this.done() && !hasData, done: this.done(), hasData, templates: TEMPLATES,
      currencies: this.db.prepare('SELECT code, name_ar AS nameAr, name_en AS nameEn, minor_units AS minorUnits FROM currencies ORDER BY code').all() };
  }
  /** "I'll set it up myself" — never shows the wizard again for this company. */
  skip(actor: string): void { this.mark(); this.audit.append(actor, 'onboarding.skip', 'company', currentScope().companyId, {}); }
  private mark() { this.db.prepare(`INSERT INTO company_settings(company_id,key,value,hlc) VALUES (?,?,?,hlc_now()) ON CONFLICT(company_id,key) DO UPDATE SET value=excluded.value, hlc=hlc_now()`).run(currentScope().companyId, 'onboarded', '1'); }

  complete(i: OnboardingInput, actor = 'system') {
    if (this.done() || this.hasData()) throw new LedgerError('LEDGER_BAD_STATE', 'Setup is closed: this company already has transactions');
    const types = [...new Set(i.businessTypes ?? [])];
    for (const t of types) if (!TEMPLATES[t]) throw bad(`Unknown business type "${t}"`);
    if (!COUNTRIES.some((c) => c.code === i.country)) throw bad('Unknown country');
    if (!Number.isInteger(i.vatRateBp) || i.vatRateBp < 0 || i.vatRateBp > 3000) throw bad('VAT rate must be between 0% and 30%');
    const scope = currentScope();
    return inTx(this.db, () => {
      // 1) identity + currency (company row mirrors settings so sync/org views stay consistent)
      this.settings.update({ company_name: i.companyNameAr.trim(), company_vat: i.vatNumber?.trim() ?? '', company_address: i.address?.trim() ?? '', base_currency: i.baseCurrency, vat_default_bp: String(i.vatRateBp) });
      this.settings.set('country', i.country); this.settings.set('business_types', JSON.stringify(types));
      this.db.prepare('UPDATE companies SET legal_name_ar = ?, legal_name_en = ?, vat_number = ?, base_currency = ? WHERE id = ?')
        .run(i.companyNameAr.trim(), i.companyNameEn?.trim() || null, i.vatNumber?.trim() || null, i.baseCurrency, scope.companyId);

      // 2) chart: the general chart + the accounts of every selected business type (union; a code is only ever defined once, so order is irrelevant)
      const added: string[] = [];
      for (const a of types.flatMap((t) => TEMPLATES[t])) {
        if (this.db.prepare('SELECT 1 FROM accounts WHERE code = ? AND company_id = ?').get(a.code, scope.companyId)) continue;
        const parent = this.db.prepare('SELECT id FROM accounts WHERE code = ? AND company_id = ?').get(a.parent, scope.companyId) as { id: number } | undefined;
        this.accounts.create({ code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, type: a.type, parentId: parent?.id, isPostable: true }, actor); added.push(a.code);
      }

      // 2b) modules of the selected business types (schema, roles, permissions, windows) — inside the same transaction, so a failure leaves nothing half-installed
      const modules = [...new Set(types.map((t) => BUSINESS_TYPES.find((b) => b.id === t)?.plugin).filter((x): x is string => !!x))];
      for (const m of modules) this.plugins.enable(m, actor);

      // 3) fiscal year = [start, start + 1y − 1d]; the auto-created calendar year is replaced only if nothing is posted in it
      const end = addYear(i.fiscalYearStart), name = i.fiscalYearStart.slice(0, 4) === end.slice(0, 4) ? i.fiscalYearStart.slice(0, 4) : `${i.fiscalYearStart.slice(0, 4)}/${end.slice(0, 4)}`;
      this.db.prepare('DELETE FROM fiscal_years WHERE company_id = ? AND id NOT IN (SELECT fiscal_year_id FROM journal_entries)').run(scope.companyId);
      this.db.prepare('INSERT INTO fiscal_years(company_id, name, start_date, end_date) VALUES (?,?,?,?)').run(scope.companyId, name, i.fiscalYearStart, end);

      // 4) opening balances: one balanced entry; the journal's own gate rejects it if debits ≠ credits
      let entryId: string | null = null;
      const lines = i.openingBalances.filter((b) => b.debit || b.credit);
      if (lines.length) {
        const resolved = lines.map((b) => {
          const a = this.db.prepare('SELECT id, is_postable AS p FROM accounts WHERE code = ? AND company_id = ? AND is_active = 1').get(b.accountCode, scope.companyId) as { id: number; p: number } | undefined;
          if (!a) throw bad(`Opening balance: account ${b.accountCode} does not exist`);
          if (!a.p) throw bad(`Opening balance: account ${b.accountCode} is a group, not postable`);
          return { accountId: a.id, debit: b.debit, credit: b.credit, memo: 'رصيد افتتاحي / Opening balance' };
        });
        const draft = this.journal.createDraft({ date: i.fiscalYearStart, description: 'أرصدة افتتاحية / Opening balances', sourceType: 'opening', lines: resolved }, actor);
        entryId = this.journal.post(draft.id, actor).id;
      }
      this.mark();
      this.audit.append(actor, 'onboarding.complete', 'company', scope.companyId, { businessTypes: types, country: i.country, modules, accountsAdded: added, openingEntry: entryId });
      return { fiscalYear: name, accountsAdded: added, openingEntryId: entryId, modulesEnabled: modules, home: homeFor(types) };
    });
  }
}
