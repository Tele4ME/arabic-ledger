import { hasCap } from '../../shared/access';
import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, CrudPage, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';

export function PayrollPage() {
  const { tr, user } = useApp();
  const [tab, setTab] = useState('runs');
  const canWrite = hasCap(user, 'payroll.write');
  return <div><Tabs active={tab} onChange={setTab} tabs={[{ key: 'runs', label: tr('مسيرات الرواتب', 'Payroll runs') }, { key: 'emp', label: tr('الموظفون', 'Employees') }, { key: 'loans', label: tr('السلف', 'Loans') }, { key: 'rules', label: tr('التأمينات والضرائب', 'Insurance & tax rules') }]} />
    {tab === 'runs' && <Runs canWrite={canWrite} />}{tab === 'emp' && <Employees canWrite={canWrite} />}{tab === 'loans' && <Loans canWrite={canWrite} />}{tab === 'rules' && <Rules canWrite={canWrite} />}</div>;
}

function Employees({ canWrite }: { canWrite: boolean }) {
  const { tr, lang, money, base } = useApp(); const act = useAct();
  const m = (k: string) => (r: Row) => toDecimalString(r[k] ?? 0, base.minorUnits);
  return <CrudPage title={tr('الموظفون', 'Employees')} base="employees" readOnly={!canWrite}
    cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الاسم', 'Name'), render: (r) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr) }, { key: 'hireDate', label: tr('التعيين', 'Hired') }, { key: 'country', label: tr('الدولة', 'Country') },
      { key: 'basicMinor', label: tr('الأساسي', 'Basic'), num: true, render: (r) => money(r.basicMinor) }, { key: 'g', label: tr('الإجمالي', 'Gross'), num: true, render: (r) => money(r.basicMinor + r.housingMinor + r.transportMinor + r.otherMinor) }]}
    fields={[{ name: 'code', label: tr('الرمز', 'Code'), type: 'ltr', createOnly: true }, { name: 'nameAr', label: tr('الاسم بالعربية', 'Arabic name') }, { name: 'nameEn', label: tr('الاسم بالإنجليزية', 'English name'), type: 'ltr' },
      { name: 'hireDate', label: tr('تاريخ التعيين', 'Hire date'), type: 'date', createOnly: true }, { name: 'country', label: tr('الدولة (SA, AE…)', 'Country (SA, AE…)'), type: 'ltr', from: (r) => r.country }, { name: 'isNational', label: tr('مواطن', 'National'), type: 'checkbox', from: (r) => (r.isNational ? '1' : '0') },
      { name: 'basic', label: tr('الراتب الأساسي', 'Basic salary'), type: 'ltr', from: m('basicMinor') }, { name: 'housing', label: tr('بدل السكن', 'Housing'), type: 'ltr', from: m('housingMinor') },
      { name: 'transport', label: tr('بدل النقل', 'Transport'), type: 'ltr', from: m('transportMinor') }, { name: 'other', label: tr('بدلات أخرى', 'Other allowances'), type: 'ltr', from: m('otherMinor') }]}
    rowActions={(r, reload) => canWrite ? <Btn kind="ghost" onClick={async () => {
      const endDate = prompt(tr('تاريخ نهاية الخدمة', 'Service end date'), today()); if (!endDate) return;
      const resign = confirm(tr('هل الاستقالة من الموظف؟ (موافق = استقالة، إلغاء = إنهاء من الشركة)', 'Resignation by the employee? (OK = resignation, Cancel = termination by employer)'));
      const reason = resign ? 'resignation' : 'termination';
      const est = await act(() => call('employees:endOfService', { id: r.id, endDate, reason })); if (!est) return;
      const warn = est.verification?.verified ? `${tr('اعتمده المستشار', 'Verified by')} ${est.verification.by} (${est.verification.date})` : tr('⚠ لم يعتمد مستشار قانوني قواعد هذه الدولة بعد — النتيجة تقديرية', '⚠ No labour-law adviser has signed off this country\'s rules yet — treat the amount as an estimate');
      if (confirm(`${tr('مكافأة نهاية الخدمة', 'End-of-service')}: ${money(est.amountMinor)}\n${est.yearsOfService} ${tr('سنة', 'yrs')} · ${est.rule}\n${warn}\n\n${tr('أنهِ الخدمة وسجّل القيد؟', 'Terminate and book the entry?')}`)) {
        const res = await act(() => call('employees:terminate', { id: r.id, endDate, reason }), tr('تم إنهاء الخدمة', 'Terminated')); if (res) reload();
      }
    }}>{tr('نهاية الخدمة', 'End of service')}</Btn> : null} />;
}

function Rules({ canWrite }: { canWrite: boolean }) {
  const { tr } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('payrollRules:list'), []);
  const [f, setF] = useState<Row | null>(null);
  return <section><div className="bar"><h2>{tr('قواعد التأمينات والضرائب', 'Insurance & tax rules')}</h2><span className="grow" />{canWrite && <Btn kind="primary" onClick={() => setF({ country: 'SA', name: '', appliesTo: 'all', base: 'basic', employeePct: '', employerPct: '', cap: '' })}>＋ {tr('قاعدة', 'Rule')}</Btn>}</div>
    <p className="muted">{tr('لا توجد نسب افتراضية: أدخل النسب النظامية السارية في بلدك. الحد الأقصى = سقف وعاء الاشتراك.', 'No default rates are shipped — enter the statutory rates currently in force for your country. Cap = ceiling of the contribution base.')}</p>
    <Loading loading={loading} error={error}><Table rows={data ?? []} cols={[{ key: 'country', label: tr('الدولة', 'Country') }, { key: 'name', label: tr('الاسم', 'Name') }, { key: 'appliesTo', label: tr('ينطبق على', 'Applies to') }, { key: 'base', label: tr('الوعاء', 'Base') },
      { key: 'e', label: tr('الموظف', 'Employee'), num: true, render: (r) => `${r.employeeBp / 100}%` }, { key: 'r', label: tr('صاحب العمل', 'Employer'), num: true, render: (r) => `${r.employerBp / 100}%` },
      { key: 'd', label: '', render: (r) => canWrite ? <Btn kind="ghost" onClick={async () => { if (confirm(tr('حذف القاعدة؟', 'Delete rule?'))) { await act(() => call('payrollRules:delete', { id: r.id })); reload(); } }}>✕</Btn> : null }]} /></Loading>
    {f && <Modal title={tr('قاعدة جديدة', 'New rule')} onClose={() => setF(null)}><div className="grid">
      <TextInput label={tr('الدولة', 'Country')} value={f.country} onChange={(v) => setF({ ...f, country: v })} ltr /><TextInput label={tr('الاسم', 'Name')} value={f.name} onChange={(v) => setF({ ...f, name: v })} />
      <SelectInput label={tr('ينطبق على', 'Applies to')} value={f.appliesTo} onChange={(v) => setF({ ...f, appliesTo: v })} options={['all', 'national', 'expat'].map((x) => ({ value: x, label: x }))} />
      <SelectInput label={tr('الوعاء', 'Base')} value={f.base} onChange={(v) => setF({ ...f, base: v })} options={[{ value: 'basic', label: tr('الأساسي', 'Basic') }, { value: 'basic_housing', label: tr('الأساسي + السكن', 'Basic + housing') }, { value: 'gross', label: tr('الإجمالي', 'Gross') }]} />
      <TextInput label={tr('نسبة الموظف %', 'Employee %')} value={f.employeePct} onChange={(v) => setF({ ...f, employeePct: v })} ltr /><TextInput label={tr('نسبة صاحب العمل %', 'Employer %')} value={f.employerPct} onChange={(v) => setF({ ...f, employerPct: v })} ltr />
      <TextInput label={tr('سقف الوعاء (اختياري)', 'Base cap (optional)')} value={f.cap} onChange={(v) => setF({ ...f, cap: v })} ltr /></div>
      <footer><Btn onClick={() => setF(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={async () => { const r = await act(() => call('payrollRules:set', { ...f, cap: f.cap || undefined }), tr('تم الحفظ', 'Saved')); if (r !== undefined) { setF(null); reload(); } }}>{tr('حفظ', 'Save')}</Btn></footer></Modal>}</section>;
}

function Loans({ canWrite }: { canWrite: boolean }) {
  const { tr, money, lang } = useApp(); const act = useAct();
  const loans = useLoad<Row[]>(() => call('loans:list', {}), []); const emps = useLoad<Row[]>(() => call('employees:list', {}), []);
  const [f, setF] = useState<Row | null>(null);
  const name = (id: number) => { const e = (emps.data ?? []).find((x) => x.id === id); return e ? (lang === 'ar' ? e.nameAr : e.nameEn || e.nameAr) : id; };
  return <section><div className="bar"><h2>{tr('سلف الموظفين', 'Employee loans')}</h2><span className="grow" />{canWrite && <Btn kind="primary" onClick={() => setF({ employeeId: '', amount: '', installment: '', date: today() })}>＋ {tr('سلفة', 'Loan')}</Btn>}</div>
    <Loading loading={loans.loading || emps.loading} error={loans.error ?? emps.error}><Table rows={loans.data ?? []} cols={[{ key: 'e', label: tr('الموظف', 'Employee'), render: (r) => name(r.employeeId) }, { key: 'issuedDate', label: tr('التاريخ', 'Date') },
      { key: 'p', label: tr('الأصل', 'Principal'), num: true, render: (r) => money(r.principalMinor) }, { key: 'i', label: tr('القسط', 'Installment'), num: true, render: (r) => money(r.installmentMinor) }, { key: 'b', label: tr('المتبقي', 'Balance'), num: true, render: (r) => money(r.balanceMinor) }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => r.status }]} /></Loading>
    {f && <Modal title={tr('سلفة جديدة', 'New loan')} onClose={() => setF(null)}><div className="grid">
      <SelectInput label={tr('الموظف', 'Employee')} value={String(f.employeeId)} onChange={(v) => setF({ ...f, employeeId: v })} empty="—" options={(emps.data ?? []).map((e) => ({ value: String(e.id), label: `${e.code} ${e.nameAr}` }))} />
      <TextInput label={tr('المبلغ', 'Amount')} value={f.amount} onChange={(v) => setF({ ...f, amount: v })} ltr /><TextInput label={tr('القسط الشهري', 'Monthly installment')} value={f.installment} onChange={(v) => setF({ ...f, installment: v })} ltr /><TextInput label={tr('التاريخ', 'Date')} type="date" value={f.date} onChange={(v) => setF({ ...f, date: v })} /></div>
      <footer><Btn onClick={() => setF(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={async () => { const r = await act(() => call('loans:issue', { ...f, employeeId: Number(f.employeeId) }), tr('تم صرف السلفة', 'Loan issued')); if (r) { setF(null); loans.reload(); } }}>{tr('حفظ', 'Save')}</Btn></footer></Modal>}</section>;
}

function Runs({ canWrite }: { canWrite: boolean }) {
  const { tr, money, lang } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('payroll:runs'), []);
  const [period, setPeriod] = useState(today().slice(0, 7)); const [open, setOpen] = useState<number | null>(null);
  const run = data?.find((r) => r.id === open);
  const doAct = async (ch: string, payload: Row, ok: string) => { const r = await act(() => call(ch, payload), ok); if (r !== undefined) reload(); };
  return <section><div className="bar"><h2>{tr('مسيرات الرواتب', 'Payroll runs')}</h2><span className="grow" />
    {canWrite && <><TextInput label={tr('الشهر', 'Month')} type="month" value={period} onChange={setPeriod} /><Btn kind="primary" onClick={() => void doAct('payroll:create', { period }, tr('تم إنشاء المسيّر', 'Run created'))}>{tr('إنشاء مسيّر', 'Create run')}</Btn></>}</div>
    <Loading loading={loading} error={error}><Table rows={data ?? []} onRow={(r) => setOpen(r.id)} cols={[{ key: 'period', label: tr('الشهر', 'Period') }, { key: 'n', label: tr('الموظفون', 'Employees'), num: true, render: (r) => r.payslips.length },
      { key: 'g', label: tr('الإجمالي', 'Gross'), num: true, render: (r) => money(r.totals.grossMinor) }, { key: 'net', label: tr('الصافي', 'Net'), num: true, render: (r) => money(r.totals.netMinor) }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} /></Loading>
    {run && <Modal wide title={`${tr('مسيّر', 'Payroll')} ${run.period}`} onClose={() => setOpen(null)}>
      <Table rows={run.payslips} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'nameAr', label: tr('الموظف', 'Employee') }, { key: 'g', label: tr('الإجمالي', 'Gross'), num: true, render: (r) => money(r.grossMinor) },
        { key: 'i', label: tr('تأمينات الموظف', 'Employee ins.'), num: true, render: (r) => money(r.employeeInsuranceMinor) }, { key: 'l', label: tr('سلف', 'Loan'), num: true, render: (r) => money(r.loanDeductionMinor) }, { key: 'n', label: tr('الصافي', 'Net'), num: true, render: (r) => money(r.netMinor) }]}
        foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(run.totals.grossMinor)}</td><td className="num">{money(run.totals.employeeInsuranceMinor)}</td><td className="num">{money(run.totals.loanMinor)}</td><td className="num">{money(run.totals.netMinor)}</td></tr>} />
      <p className="muted small">{tr('تأمينات صاحب العمل', 'Employer insurance')}: {money(run.totals.employerInsuranceMinor)}</p>
      <footer><Btn onClick={() => void act(() => call('export:payslipPdf', { runId: run.id, lang }))}>{tr('قسائم الرواتب PDF (الكل)', 'All payslips PDF')}</Btn></footer>
      {canWrite && <footer>
        {run.status === 'draft' && <><Btn kind="danger" onClick={async () => { await doAct('payroll:delete', { id: run.id }, tr('تم الحذف', 'Deleted')); setOpen(null); }}>{tr('حذف', 'Delete')}</Btn><Btn kind="primary" onClick={() => void doAct('payroll:post', { id: run.id }, tr('تم الترحيل', 'Posted'))}>{tr('ترحيل للحسابات', 'Post to ledger')}</Btn></>}
        {run.status === 'posted' && <Btn kind="primary" onClick={() => void doAct('payroll:pay', { id: run.id, date: today() }, tr('تم تسجيل الدفع', 'Payment recorded'))}>{tr('تسجيل صرف الرواتب (بنك)', 'Record salary payment (bank)')}</Btn>}</footer>}
    </Modal>}</section>;
}
