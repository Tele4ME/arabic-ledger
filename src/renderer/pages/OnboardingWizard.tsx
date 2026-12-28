import { useMemo, useState } from 'react';
import { call } from '../api';
import { useApp, Btn, TextInput, SelectInput, useAct } from '../ui';
import { JournalGrid } from '../grid/JournalGrid';
import { ensureTrailingBlank, lineErrors, resolveAccount, totals, type Line } from '../grid/gridModel';
import { useCall } from '../query';
import { BUSINESS_TYPES, COUNTRIES, type BusinessTypeId, type CountryCode } from '../../shared/businessTypes';

interface TplAccount { code: string; nameAr: string; nameEn: string; type: string; parent: string }
interface Status { needed: boolean; templates: Record<string, TplAccount[]>; currencies: { code: string; nameAr: string; nameEn: string; minorUnits: number }[] }
interface Done { home: string; modulesEnabled: string[] }

/**
 * First-run wizard (admin only): company → country & business types → currency, year & VAT → opening balances → review.
 * Choosing a business type adds its chart accounts and switches on its module; ONE transaction at the end. `onDone` receives the page to open.
 */
export function OnboardingWizard({ onDone }: { onDone: (home: string) => void }) {
  const { tr } = useApp(); const act = useAct();
  const st = useCall<Status>('onboarding:status', undefined, { staleMs: 0 });
  const accs = useCall<{ id: number; code: string; nameAr: string; nameEn: string | null; isPostable: boolean; isActive: boolean }[]>('accounts:list');
  const [step, setStep] = useState(0);
  const [f, setF] = useState({ companyNameAr: '', companyNameEn: '', vatNumber: '', address: '', country: 'SA' as CountryCode, baseCurrency: 'SAR', vatPercent: '15', fiscalYearStart: `${new Date().getFullYear()}-01-01` });
  const [types, setTypes] = useState<BusinessTypeId[]>([]);
  const [lines, setLines] = useState<Line[]>(() => ensureTrailingBlank([]));

  // accounts the opening-balance grid can pick: the current chart + the accounts the chosen business types will add
  const postable = useMemo(() => {
    const have = new Set((accs.data ?? []).map((a) => a.code));
    const pending = types.flatMap((t) => st.data?.templates[t] ?? []).filter((a, i, all) => !have.has(a.code) && all.findIndex((x) => x.code === a.code) === i)
      .map((a, i) => ({ id: -1 - i, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, isPostable: true, isActive: true }));
    return [...(accs.data ?? []).filter((a) => a.isPostable && a.isActive), ...pending];
  }, [accs.data, types, st.data]);
  const modules = BUSINESS_TYPES.filter((b) => types.includes(b.id) && b.plugin);
  const mu = st.data?.currencies.find((c) => c.code === f.baseCurrency)?.minorUnits ?? 2;
  const t = totals(lines, mu), errs = lineErrors(lines, postable, mu);
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const vatOk = !f.vatNumber || /^\d{10,15}$/.test(f.vatNumber);
  const vatBp = Math.round(parseFloat(f.vatPercent) * 100);
  const vatRateOk = Number.isFinite(vatBp) && vatBp >= 0 && vatBp <= 3000;
  const canNext = [f.companyNameAr.trim().length > 0 && vatOk, true, !!f.baseCurrency && /^\d{4}-\d{2}-\d{2}$/.test(f.fiscalYearStart) && vatRateOk,
    !errs.some(Boolean) && (!lines.some((l) => l.account || l.debit || l.credit) || t.balanced), true][step]!;
  const steps = [tr('الشركة', 'Company'), tr('النشاط', 'Business'), tr('العملة والضريبة', 'Currency & VAT'), tr('الأرصدة الافتتاحية', 'Opening balances'), tr('مراجعة', 'Review')];

  const pickCountry = (code: string) => {
    const c = COUNTRIES.find((x) => x.code === code)!;
    const cur = st.data?.currencies.some((x) => x.code === c.currency) ? c.currency : f.baseCurrency;
    setF({ ...f, country: c.code, baseCurrency: cur, vatPercent: String(c.vatBp / 100) });
  };
  const toggle = (id: BusinessTypeId) => setTypes(types.includes(id) ? types.filter((x) => x !== id) : [...types, id]);   // order of choosing = order of preference (the first decides the home screen)

  const finish = async () => {
    const opening = lines.filter((l) => l.account || l.debit || l.credit).map((l) => ({ accountCode: resolveAccount(l.account, postable)!.code, debit: l.debit || undefined, credit: l.credit || undefined }));
    const r = await act(() => call<Done>('onboarding:complete', { companyNameAr: f.companyNameAr, companyNameEn: f.companyNameEn || undefined, vatNumber: f.vatNumber || undefined, address: f.address || undefined,
      country: f.country, baseCurrency: f.baseCurrency, vatRateBp: vatBp, fiscalYearStart: f.fiscalYearStart, businessTypes: types, openingBalances: opening }), tr('اكتمل الإعداد', 'Setup complete'));
    if (r) onDone(r.home);
  };
  const skip = async () => { if (confirm(tr('تخطي الإعداد؟ يمكنك ضبط كل شيء لاحقًا من الإعدادات.', 'Skip setup? You can configure everything later in Settings.'))) { await act(() => call('onboarding:skip')); onDone('dashboard'); } };

  return (
    <div className="crash" style={{ maxWidth: 900 }}>
      <h2>{tr('مرحبًا! لنُعدّ شركتك', 'Welcome! Let’s set up your company')}</h2>
      <ol className="steps">{steps.map((s, i) => <li key={i} className={i === step ? 'active' : i < step ? 'done' : ''}>{s}</li>)}</ol>
      {step === 0 && <div className="grid">
        <TextInput label={tr('اسم الشركة (عربي)', 'Company name (Arabic)')} value={f.companyNameAr} onChange={set('companyNameAr')} autoFocus wide />
        <TextInput label={tr('اسم الشركة (إنجليزي)', 'Company name (English)')} value={f.companyNameEn} onChange={set('companyNameEn')} wide ltr />
        <TextInput label={tr('الرقم الضريبي', 'VAT number')} value={f.vatNumber} onChange={set('vatNumber')} ltr />
        <TextInput label={tr('العنوان', 'Address')} value={f.address} onChange={set('address')} wide />
        {!vatOk && <p className="error">{tr('الرقم الضريبي: 10–15 رقمًا', 'VAT number: 10–15 digits')}</p>}
      </div>}
      {step === 1 && <>
        <div className="grid"><SelectInput label={tr('الدولة', 'Country')} value={f.country} onChange={pickCountry} options={COUNTRIES.map((c) => ({ value: c.code, label: tr(c.ar, c.en) }))} /></div>
        <p className="muted">{tr('ما نوع نشاطك؟ يمكنك اختيار أكثر من نوع (الأول هو الشاشة الرئيسية). كل اختيار يضيف حساباته ويفعّل وحدته.', 'What kind of business is it? Choose one or more (the first is your home screen). Each choice adds its accounts and switches on its module.')}</p>
        <div className="grid">{BUSINESS_TYPES.map((b) => <button key={b.id} className={`btn ${types.includes(b.id) ? 'primary' : ''}`} aria-pressed={types.includes(b.id)} onClick={() => toggle(b.id)}>
          <b>{tr(b.ar, b.en)}</b><br /><small>{tr(b.descAr, b.descEn)}</small><br />
          <small className="muted">{b.plugin ? tr('وحدة جاهزة', 'Module included') : tr('الحسابات جاهزة · الشاشات المتخصصة قريبًا', 'Accounts ready · dedicated screens coming')}</small></button>)}</div>
        <p className="muted small">{types.length ? tr('الدليل المحاسبي العام + حسابات ما اخترته.', 'The general chart + the accounts of what you chose.') : tr('بدون اختيار: الدليل المحاسبي العام فقط.', 'Nothing chosen: the general chart only.')}</p>
      </>}
      {step === 2 && <div className="grid">
        <SelectInput label={tr('العملة الأساسية', 'Base currency')} value={f.baseCurrency} onChange={set('baseCurrency')} options={(st.data?.currencies ?? []).map((c) => ({ value: c.code, label: `${c.code} — ${c.nameAr}` }))} />
        <TextInput label={tr('بداية السنة المالية', 'Fiscal year starts')} type="date" value={f.fiscalYearStart} onChange={set('fiscalYearStart')} />
        <TextInput label={tr('نسبة ضريبة القيمة المضافة الافتراضية %', 'Default VAT rate %')} value={f.vatPercent} onChange={set('vatPercent')} ltr />
        {!vatRateOk && <p className="error">{tr('النسبة بين 0 و 30', 'The rate must be between 0 and 30')}</p>}
        <p className="muted small">{tr('تُملأ القيم من الدولة ويمكن تعديلها. تاريخ الأرصدة الافتتاحية هو أول يوم في السنة المالية. لا يمكن تغيير العملة بعد أول قيد.', 'Values are pre-filled from the country and can be edited. Opening balances are dated the first day of the fiscal year. The currency cannot change after the first entry.')}</p>
      </div>}
      {step === 3 && <>
        <p className="muted">{tr('أدخل أرصدة الحسابات في تاريخ البداية (اختياري). يجب أن يتساوى المدين مع الدائن. يمكنك اللصق من Excel.', 'Enter account balances at the start date (optional). Debits must equal credits. You can paste from Excel.')}</p>
        <JournalGrid accounts={postable} lines={lines} onChange={setLines} minorUnits={mu} showCurrency={false} />
        <p className={t.balanced || !lines.some((l) => l.account) ? 'ok' : 'error'}>{tr('الفرق', 'Difference')}: {t.valid ? (t.diff / 10 ** mu).toFixed(mu) : '—'}</p>
      </>}
      {step === 4 && <ul>
        <li>{f.companyNameAr} {f.vatNumber && `· ${f.vatNumber}`}</li>
        <li>{tr(COUNTRIES.find((c) => c.code === f.country)!.ar, COUNTRIES.find((c) => c.code === f.country)!.en)} · {f.baseCurrency} · {tr('ضريبة', 'VAT')} {f.vatPercent}% · {tr('السنة المالية من', 'fiscal year from')} {f.fiscalYearStart}</li>
        <li>{types.length ? types.map((id) => { const b = BUSINESS_TYPES.find((x) => x.id === id)!; return tr(b.ar, b.en); }).join(' · ') : tr('الدليل العام فقط', 'General chart only')}</li>
        {modules.length > 0 && <li>{tr('الوحدات التي ستُفعَّل', 'Modules that will be switched on')}: {modules.map((b) => tr(b.ar, b.en)).join(' · ')}</li>}
        <li>{lines.filter((l) => l.account).length} {tr('سطر أرصدة افتتاحية', 'opening balance lines')}</li></ul>}
      <footer>
        <Btn kind="ghost" onClick={() => void skip()}>{tr('تخطي', 'Skip')}</Btn><span className="grow" />
        {step > 0 && <Btn onClick={() => setStep(step - 1)}>{tr('السابق', 'Back')}</Btn>}
        {step < 4 ? <Btn kind="primary" disabled={!canNext} onClick={() => setStep(step + 1)}>{tr('التالي', 'Next')}</Btn> : <Btn kind="primary" onClick={() => void finish()}>{tr('إنهاء الإعداد', 'Finish setup')}</Btn>}
      </footer>
    </div>
  );
}
