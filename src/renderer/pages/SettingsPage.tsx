import { useState } from 'react';
import { SecurityPanel } from './SecurityPanel';
import { PasswordForm } from './PasswordDialog';
import { LicensePanel } from './LicensePanel';
import { BackupPanel } from './BackupPanel';
import { HardwarePanel } from './HardwarePanel';
import { UpdatePanel } from './UpdatePanel';
import { ImportPanel } from './ImportPanel';
import { call } from '../api';
import { hasCap } from '../../shared/access';
import { Btn, Field, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';

export function SettingsPage() {
  const { tr, user } = useApp();
  const admin = user.role === 'admin';
  const [tab, setTab] = useState('company');
  const tabs = [{ key: 'company', label: tr('الشركة', 'Company') }, ...(admin ? [{ key: 'accounts', label: tr('ربط الحسابات', 'Account mapping') }] : []),
    { key: 'years', label: tr('السنوات المالية', 'Fiscal years') }, { key: 'fx', label: tr('العملات', 'Currencies') }, { key: 'budget', label: tr('الموازنات', 'Budgets') }, { key: 'recurring', label: tr('قيود متكررة', 'Recurring') },
    { key: 'backup', label: tr('النسخ الاحتياطي', 'Backup') }, ...(hasCap(user, 'import.write') ? [{ key: 'import', label: tr('استيراد بيانات', 'Import') }] : []), ...(admin ? [{ key: 'modules', label: tr('الوحدات', 'Modules') }, { key: 'hardware', label: tr('الأجهزة', 'Hardware') }, { key: 'update', label: tr('التحديث', 'Update') }, { key: 'users', label: tr('المستخدمون', 'Users') }, { key: 'license', label: tr('الترخيص', 'License') }] : []), { key: 'security', label: tr('الأمان', 'Security') }];
  return <div><Tabs tabs={tabs} active={tab} onChange={setTab} />
    {tab === 'company' && <Company admin={admin} />}{tab === 'accounts' && <Mapping />}{tab === 'years' && <Years />}{tab === 'fx' && <Fx />}{tab === 'budget' && <Budgets />}
    {tab === 'recurring' && <Recurring />}{tab === 'backup' && <BackupPanel admin={admin} />}{tab === 'hardware' && <HardwarePanel />}{tab === 'update' && <UpdatePanel />}{tab === 'import' && <ImportPanel />}{tab === 'license' && <LicensePanel />}{tab === 'modules' && <Modules />}{tab === 'users' && <Users />}{tab === 'security' && <Security admin={admin} />}</div>;
}

function Company({ admin }: { admin: boolean }) {
  const { tr } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Record<string, string>>(() => call('settings:get'), []);
  const [v, setV] = useState<Record<string, string>>({});
  const val = (k: string) => v[k] ?? data?.[k] ?? '';
  return <section><h2>{tr('بيانات الشركة', 'Company')}</h2><Loading loading={loading} error={error}><div className="grid">
    <TextInput label={tr('اسم الشركة', 'Company name')} value={val('company_name')} onChange={(x) => setV({ ...v, company_name: x })} wide />
    <TextInput label={tr('الرقم الضريبي', 'VAT number')} value={val('company_vat')} onChange={(x) => setV({ ...v, company_vat: x })} ltr />
    <TextInput label={tr('نسبة الضريبة الافتراضية (نقاط أساس)', 'Default VAT (basis points, 1500 = 15%)')} value={val('vat_default_bp')} onChange={(x) => setV({ ...v, vat_default_bp: x })} ltr />
    <SelectInput label={tr('الفاتورة الإلكترونية', 'E-invoicing')} value={val('einvoice_mode')} onChange={(x) => setV({ ...v, einvoice_mode: x })} options={[{ value: 'none', label: tr('معطلة', 'Off') }, { value: 'zatca1', label: tr('زاتكا - المرحلة الأولى (QR)', 'ZATCA phase 1 (QR)') }]} />
    <TextInput label={tr('العنوان', 'Address')} value={val('company_address')} onChange={(x) => setV({ ...v, company_address: x })} wide /></div>
    <p className="muted small">{tr('المرحلة الأولى تولّد رمز QR فقط. الربط والتوقيع (المرحلة الثانية) غير مفعّل بعد.', 'Phase 1 generates the QR code only. Clearance/signing (phase 2) is not implemented yet.')}</p>
    {admin && <Btn kind="primary" onClick={async () => { const r = await act(() => call('settings:set', { values: v }), tr('تم الحفظ', 'Saved')); if (r) { setV({}); reload(); } }}>{tr('حفظ', 'Save')}</Btn>}</Loading></section>;
}

function Mapping() {
  const { tr } = useApp(); const act = useAct();
  const s = useLoad<Record<string, string>>(() => call('settings:get'), []); const a = useLoad<Row[]>(() => call('accounts:list'), []);
  const keys = Object.keys(s.data ?? {}).filter((k) => k.startsWith('acc_')).sort();
  return <section><h2>{tr('ربط الحسابات الافتراضية', 'Default account mapping')}</h2><p className="muted">{tr('تُستخدم هذه الحسابات عند ترحيل الفواتير والمدفوعات والرواتب والإهلاك.', 'Used when invoices, payments, payroll and depreciation post to the ledger.')}</p>
    <Loading loading={s.loading || a.loading} error={s.error ?? a.error}><div className="grid">{keys.map((k) => <SelectInput key={k} label={k.replace('acc_', '')} value={s.data![k]!} options={(a.data ?? []).filter((x) => x.isPostable).map((x) => ({ value: x.code, label: `${x.code} ${x.nameAr}` }))}
      onChange={async (code) => { const r = await act(() => call('settings:set', { values: { [k]: code } }), tr('تم الحفظ', 'Saved')); if (r) s.reload(); }} />)}</div></Loading></section>;
}

function Years() {
  const { tr } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('periods:list'), []);
  const [f, setF] = useState<Row | null>(null);
  return <section><div className="bar"><h2>{tr('السنوات المالية', 'Fiscal years')}</h2><span className="grow" /><Btn kind="primary" onClick={() => setF({ name: '', startDate: '', endDate: '' })}>＋ {tr('سنة مالية', 'Fiscal year')}</Btn></div>
    <Loading loading={loading} error={error}><Table rows={data ?? []} cols={[{ key: 'name', label: tr('الاسم', 'Name') }, { key: 'startDate', label: tr('من', 'From') }, { key: 'endDate', label: tr('إلى', 'To') }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
      { key: 'a', label: '', render: (r) => r.status === 'open' ? <Btn kind="danger" onClick={async () => { if (confirm(tr('إقفال السنة: يُنشأ قيد الإقفال وقيد الافتتاح للسنة التالية ولا يمكن التراجع. متابعة؟', 'Close the year? A closing entry and next-year opening entry are posted. This cannot be undone.'))) { const res = await act(() => call('periods:close', { id: r.id }), tr('تم إقفال السنة', 'Year closed')); if (res) reload(); } }}>{tr('إقفال السنة', 'Close year')}</Btn> : null }]} /></Loading>
    {f && <Modal title={tr('سنة مالية جديدة', 'New fiscal year')} onClose={() => setF(null)}><div className="grid"><TextInput label={tr('الاسم', 'Name')} value={f.name} onChange={(v) => setF({ ...f, name: v })} /><TextInput label={tr('من', 'From')} type="date" value={f.startDate} onChange={(v) => setF({ ...f, startDate: v })} /><TextInput label={tr('إلى', 'To')} type="date" value={f.endDate} onChange={(v) => setF({ ...f, endDate: v })} /></div>
      <footer><Btn onClick={() => setF(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={async () => { const r = await act(() => call('periods:create', f), tr('تم الحفظ', 'Saved')); if (r) { setF(null); reload(); } }}>{tr('حفظ', 'Save')}</Btn></footer></Modal>}</section>;
}

function Fx() {
  const { tr, base } = useApp(); const act = useAct();
  const cur = useLoad<Row[]>(() => call('fx:currencies'), []); const rates = useLoad<Row[]>(() => call('fx:rates', {}), []);
  const [f, setF] = useState({ currency: '', date: today(), rate: '' }); const [rv, setRv] = useState(today());
  return <section><h2>{tr('أسعار الصرف', 'Exchange rates')}</h2><p className="muted">{tr('السعر = كم وحدة من العملة الأساسية مقابل وحدة واحدة من العملة الأجنبية', 'Rate = units of the base currency per 1 unit of the foreign currency')} ({base.code})</p>
    <div className="filters"><SelectInput label={tr('العملة', 'Currency')} value={f.currency} onChange={(v) => setF({ ...f, currency: v })} empty="—" options={(cur.data ?? []).filter((c) => c.code !== base.code).map((c) => ({ value: c.code, label: `${c.code} ${c.nameAr}` }))} />
      <TextInput label={tr('التاريخ', 'Date')} type="date" value={f.date} onChange={(v) => setF({ ...f, date: v })} /><TextInput label={tr('السعر', 'Rate')} value={f.rate} onChange={(v) => setF({ ...f, rate: v })} ltr />
      <Btn kind="primary" onClick={async () => { const r = await act(() => call('fx:setRate', f), tr('تم الحفظ', 'Saved')); if (r !== undefined) { setF({ ...f, rate: '' }); rates.reload(); } }}>{tr('حفظ السعر', 'Save rate')}</Btn></div>
    <Loading loading={rates.loading} error={rates.error}><Table rows={rates.data ?? []} cols={[{ key: 'currency', label: tr('العملة', 'Currency') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'r', label: tr('السعر', 'Rate'), num: true, render: (r) => r.rateE8 / 1e8 }]} /></Loading>
    <h3>{tr('إعادة تقييم الأرصدة بعملات أجنبية', 'Revalue foreign-currency balances')}</h3>
    <div className="filters"><TextInput label={tr('حتى تاريخ', 'As of')} type="date" value={rv} onChange={setRv} />
      <Btn onClick={async () => { const r = await act(() => call('fx:revalue', { asOf: rv })); if (r) alert(r.entryNo ? `${tr('تم الترحيل', 'Posted')} ${r.entryNo}` : tr('لا توجد فروق للتسوية', 'Nothing to adjust')); }}>{tr('إعادة التقييم', 'Revalue')}</Btn></div></section>;
}

function Budgets() {
  const { tr, money, base } = useApp(); const act = useAct();
  const years = useLoad<Row[]>(() => call('periods:list'), []); const accs = useLoad<Row[]>(() => call('accounts:list'), []);
  const [fy, setFy] = useState(''); const [f, setF] = useState({ accountId: '', month: '1', amount: '' });
  const fyId = Number(fy || years.data?.[years.data.length - 1]?.id || 0);
  const list = useLoad<Row[]>(async () => (fyId ? call('budgets:list', { fiscalYearId: fyId }) : []), [fyId]);
  const name = (id: number) => { const a = (accs.data ?? []).find((x) => x.id === id); return a ? `${a.code} ${a.nameAr}` : id; };
  return <section><h2>{tr('الموازنات الشهرية', 'Monthly budgets')}</h2><p className="muted">{tr('الشهر نسبي لبداية السنة المالية. القيمة بالاتجاه الطبيعي للحساب. تظهر المقارنة في التقارير.', 'Months are relative to the fiscal-year start. Amounts use the account’s natural direction. Variance is in Reports.')} ({base.code})</p>
    <div className="filters"><SelectInput label={tr('السنة', 'Year')} value={String(fyId)} onChange={setFy} options={(years.data ?? []).map((y) => ({ value: String(y.id), label: y.name }))} />
      <SelectInput label={tr('الحساب', 'Account')} value={f.accountId} onChange={(v) => setF({ ...f, accountId: v })} empty="—" options={(accs.data ?? []).filter((a) => a.isPostable).map((a) => ({ value: String(a.id), label: `${a.code} ${a.nameAr}` }))} />
      <SelectInput label={tr('الشهر', 'Month')} value={f.month} onChange={(v) => setF({ ...f, month: v })} options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} />
      <TextInput label={tr('المبلغ', 'Amount')} value={f.amount} onChange={(v) => setF({ ...f, amount: v })} ltr />
      <Btn kind="primary" onClick={async () => { const r = await act(() => call('budgets:set', { fiscalYearId: fyId, accountId: Number(f.accountId), month: Number(f.month), amount: f.amount }), tr('تم الحفظ', 'Saved')); if (r !== undefined) list.reload(); }}>{tr('حفظ', 'Save')}</Btn></div>
    <Loading loading={list.loading} error={list.error}><Table rows={list.data ?? []} cols={[{ key: 'a', label: tr('الحساب', 'Account'), render: (r) => name(r.accountId) }, { key: 'month', label: tr('الشهر', 'Month') }, { key: 'm', label: tr('المبلغ', 'Amount'), num: true, render: (r) => money(r.amountMinor) }]} /></Loading></section>;
}

function Recurring() {
  const { tr } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('recurring:list'), []);
  return <section><div className="bar"><h2>{tr('القيود المتكررة', 'Recurring entries')}</h2><span className="grow" />
    <Btn kind="primary" onClick={async () => { const r = await act(() => call('recurring:runDue', { asOf: today() })); if (r) { alert(`${r.entries.length} ${tr('قيد', 'entries')}${r.warnings.length ? '\n' + r.warnings.join('\n') : ''}`); reload(); } }}>{tr('ترحيل المستحق الآن', 'Post due entries now')}</Btn></div>
    <p className="muted">{tr('إنشاء القوالب متاح عبر واجهة البرمجة حاليًا.', 'Template creation is currently API-only; due templates can be posted here.')}</p>
    <Loading loading={loading} error={error}><Table rows={data ?? []} cols={[{ key: 'name', label: tr('الاسم', 'Name') }, { key: 'frequency', label: tr('التكرار', 'Frequency') }, { key: 'nextDate', label: tr('القادم', 'Next') }, { key: 'autoReverse', label: tr('عكس تلقائي', 'Auto-reverse'), render: (r) => (r.autoReverse ? '✓' : '') }, { key: 'isActive', label: tr('نشط', 'Active'), render: (r) => (r.isActive ? '✓' : '') }]} /></Loading></section>;
}

function Users() {
  const { tr, user } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('users:list'), []);
  const [f, setF] = useState<Row | null>(null);
  const [pin, setPin] = useState<Row | null>(null);
  const allowed = useLoad<string[]>(() => call('plugins:roles'), []);   // core roles + roles of the modules that are switched on
  const roles = (allowed.data ?? ['admin', 'accountant', 'sales', 'purchasing', 'viewer']).map((r) => ({ value: r, label: r }));
  return <section><div className="bar"><h2>{tr('المستخدمون', 'Users')}</h2><span className="grow" /><Btn kind="primary" onClick={() => setF({ username: '', displayName: '', role: 'accountant', password: '' })}>＋ {tr('مستخدم', 'User')}</Btn></div>
    <Loading loading={loading} error={error}><Table rows={data ?? []} cols={[{ key: 'username', label: tr('المستخدم', 'Username') }, { key: 'displayName', label: tr('الاسم', 'Name') }, { key: 'role', label: tr('الدور', 'Role') }, { key: 'a', label: tr('نشط', 'Active'), render: (r) => (r.isActive ? '✓' : '') }, { key: 'pin', label: 'PIN', render: (r) => (r.hasPin ? '✓' : '') },
      { key: 'x', label: '', render: (r) => <span className="actions"><Btn kind="ghost" onClick={() => setF({ id: r.id, displayName: r.displayName, role: r.role, isActive: r.isActive, newPassword: '' })}>{tr('تعديل', 'Edit')}</Btn>{r.pinCapable && <Btn kind="ghost" onClick={() => setPin({ id: r.id, name: r.displayName, hasPin: r.hasPin, value: '' })}>PIN</Btn>}{r.id !== user.id && <span />}</span> }]} /></Loading>
    {pin && <Modal title={`PIN — ${pin.name}`} onClose={() => setPin(null)}>
      <p className="muted small">{tr('4 إلى 6 أرقام لتسجيل الدخول السريع على نقاط البيع المشتركة. يُمنع الرقم السهل (1111، 1234).', '4 to 6 digits for quick sign-in on shared terminals. Obvious PINs (1111, 1234) are refused.')}</p>
      <div className="grid"><TextInput label="PIN" type="password" value={pin.value} onChange={(v) => setPin({ ...pin, value: v.replace(/\D/g, '').slice(0, 6) })} ltr /></div>
      <footer><Btn onClick={() => setPin(null)}>{tr('إلغاء', 'Cancel')}</Btn>
        {pin.hasPin && <Btn kind="danger" onClick={async () => { const r = await act(() => call('users:setPin', { id: pin.id, pin: '' }), tr('أُزيل الرقم السري', 'PIN removed')); if (r) { setPin(null); reload(); } }}>{tr('إزالة', 'Remove')}</Btn>}
        <Btn kind="primary" disabled={!/^\d{4,6}$/.test(pin.value)} onClick={async () => { const r = await act(() => call('users:setPin', { id: pin.id, pin: pin.value }), tr('تم حفظ الرقم السري', 'PIN saved')); if (r) { setPin(null); reload(); } }}>{tr('حفظ', 'Save')}</Btn></footer></Modal>}
    {f && <Modal title={f.id ? tr('تعديل مستخدم', 'Edit user') : tr('مستخدم جديد', 'New user')} onClose={() => setF(null)}><div className="grid">
      {!f.id && <TextInput label={tr('اسم المستخدم', 'Username')} value={f.username} onChange={(v) => setF({ ...f, username: v })} ltr />}
      <TextInput label={tr('الاسم', 'Name')} value={f.displayName} onChange={(v) => setF({ ...f, displayName: v })} /><SelectInput label={tr('الدور', 'Role')} value={f.role} onChange={(v) => setF({ ...f, role: v })} options={roles} />
      {f.id && <Field label={tr('نشط', 'Active')}><input type="checkbox" checked={!!f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /></Field>}
      <TextInput label={f.id ? tr('كلمة مرور جديدة (اختياري)', 'New password (optional)') : tr('كلمة المرور', 'Password')} type="password" value={f.id ? f.newPassword : f.password} onChange={(v) => setF({ ...f, [f.id ? 'newPassword' : 'password']: v })} ltr /></div>
      <footer><Btn onClick={() => setF(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={async () => { const r = await act(() => f.id ? call('users:update', { id: f.id, patch: { displayName: f.displayName, role: f.role, isActive: f.isActive, newPassword: f.newPassword || undefined } }) : call('users:create', f), tr('تم الحفظ', 'Saved')); if (r) { setF(null); reload(); } }}>{tr('حفظ', 'Save')}</Btn></footer></Modal>}</section>;
}

function Security({ admin }: { admin: boolean }) {
  const { tr } = useApp(); const act = useAct();
  return <section><h2>{tr('الأمان', 'Security')}</h2>
    <h3>{tr('تغيير كلمة المرور', 'Change password')}</h3>
    <PasswordForm />
    {admin && <SecurityPanel />}
    {admin && <><h3>{tr('سجل التدقيق', 'Audit trail')}</h3><p className="muted">{tr('كل عملية تُسجَّل في سلسلة مشفّرة؛ التحقق يكشف أي تعديل لاحق.', 'Every action is chained by hash; verification detects any later tampering.')}</p>
      <Btn onClick={async () => { const r = await act(() => call('audit:verify')); if (r) alert(r.valid ? tr('السجل سليم ✓', 'Audit log intact ✓') : `${tr('تلاعب عند السجل', 'Tampering detected at record')} #${r.brokenAtId}`); }}>{tr('تحقق من السجل', 'Verify audit log')}</Btn></>}</section>;
}

function Modules() {
  const { tr, notify } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('plugins:list'), []);
  const toggle = async (r: Row) => {
    const enabling = !r.enabled;
    if (!enabling && !confirm(tr('إيقاف الوحدة يخفي شاشاتها وصلاحياتها لكن لا يحذف أي بيانات. متابعة؟', 'Switching a module off hides its screens and permissions but deletes no data. Continue?'))) return;
    const out = await act(() => call<{ affectedUsers: number }>('plugins:setEnabled', { id: r.id, enabled: enabling }), enabling ? tr('تم تفعيل الوحدة', 'Module enabled') : tr('تم إيقاف الوحدة', 'Module disabled'));
    if (!out) return;
    if (!enabling && out.affectedUsers > 0) notify(tr(`${out.affectedUsers} مستخدم فقدوا صلاحياتهم حتى إعادة تفعيل الوحدة`, `${out.affectedUsers} user(s) lose access until the module is enabled again`), 'ok');
    reload(); window.dispatchEvent(new Event('ledger:modules-changed'));
  };
  return <section><div className="bar"><h2>{tr('الوحدات', 'Modules')}</h2></div>
    <p className="muted small">{tr('كل نوع نشاط (مطعم، تصنيع …) وحدة مستقلة فوق النواة المشتركة. التفعيل يضيف قوائمها وأدوارها؛ الإيقاف لا يحذف البيانات.', 'Each business type (restaurant, manufacturing …) is a module on top of the shared core. Enabling adds its menus and roles; disabling never deletes data.')}</p>
    <Loading loading={loading} error={error}><Table rows={data ?? []} cols={[
      { key: 'name', label: tr('الوحدة', 'Module'), render: (r) => tr(r.name.ar, r.name.en) },
      { key: 'version', label: tr('الإصدار', 'Version') },
      { key: 'enabled', label: tr('الحالة', 'Status'), render: (r) => <span className={`pill ${r.enabled ? 'posted' : 'draft'}`}>{r.enabled ? tr('مفعّلة', 'On') : tr('متوقفة', 'Off')}</span> },
      { key: 'x', label: '', render: (r) => <Btn kind={r.enabled ? 'ghost' : 'primary'} disabled={!r.licensed} title={r.licensed ? undefined : tr('غير مشمولة في الترخيص', 'Not included in the license')} onClick={() => void toggle(r)}>{r.enabled ? tr('إيقاف', 'Switch off') : tr('تفعيل', 'Enable')}</Btn> }
    ]} /></Loading></section>;
}
