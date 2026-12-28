import { hasCap } from '../../shared/access';
import { useState } from 'react';
import { call } from '../api';
import { Btn, Field, Loading, Modal, SelectInput, Table, TextInput, downloadText, useAct, useApp, useLoad, type Row, useCall } from '../ui';

const TYPES = [['asset', 'أصول', 'Asset'], ['liability', 'خصوم', 'Liability'], ['equity', 'حقوق ملكية', 'Equity'], ['revenue', 'إيرادات', 'Revenue'], ['expense', 'مصروفات', 'Expense']] as const;

export function AccountsPage() {
  const { tr, lang, user } = useApp(); const act = useAct();
  const canWrite = hasCap(user, 'accounts.write');
  const { data, error, loading, reload } = useCall<Row[]>('accounts:list');
  const [edit, setEdit] = useState<Row | null>(null);
  const byId = new Map((data ?? []).map((a) => [a.id, a]));
  const depth = (a: Row) => { let d = 0; for (let c = a; c.parentId && byId.has(c.parentId); c = byId.get(c.parentId)!) d++; return d; };
  const typeLabel = (t: string) => { const x = TYPES.find((y) => y[0] === t); return x ? (lang === 'ar' ? x[1] : x[2]) : t; };
  const save = async () => {
    if (!edit) return;
    const r = await act(() => edit.id
      ? call('accounts:update', { id: edit.id, patch: { nameAr: edit.nameAr, nameEn: edit.nameEn || null, code: edit.code, isActive: edit.isActive } })
      : call('accounts:create', { code: edit.code, nameAr: edit.nameAr, nameEn: edit.nameEn || undefined, parentId: edit.parentId ? Number(edit.parentId) : undefined, type: edit.parentId ? undefined : edit.type, isPostable: edit.isPostable !== false }), tr('تم الحفظ', 'Saved'));
    if (r !== undefined) { setEdit(null); reload(); }
  };
  const importCsv = async (f: File | undefined) => { if (f) { const res = await act(async () => call('accounts:importCsv', { text: await f.text() })); if (res) { reload(); alert(`${tr('تم إنشاء', 'Created')}: ${res.created} · ${tr('تم تخطي', 'Skipped')}: ${res.skipped}`); } } };
  return <section>
    <div className="bar"><h2>{tr('دليل الحسابات', 'Chart of accounts')}</h2><span className="grow" />
      <Btn onClick={async () => { const t = await act(() => call<string>('accounts:exportCsv')); if (t) downloadText('chart-of-accounts.csv', t); }}>{tr('تصدير CSV', 'Export CSV')}</Btn>
      {canWrite && <label className="btn">{tr('استيراد CSV', 'Import CSV')}<input type="file" accept=".csv,text/csv" hidden onChange={(e) => { void importCsv(e.target.files?.[0]); e.target.value = ''; }} /></label>}
      {canWrite && <Btn kind="primary" onClick={() => setEdit({ code: '', nameAr: '', nameEn: '', type: 'asset', parentId: '', isPostable: true, isActive: true })}>＋ {tr('حساب جديد', 'New account')}</Btn>}</div>
    <Loading loading={loading} error={error}>
      <Table rows={data ?? []} rowClass={(a) => (a.isPostable ? '' : 'group') + (a.isActive ? '' : ' inactive')} cols={[
        { key: 'code', label: tr('الرمز', 'Code'), render: (a) => <span className="num-inline">{a.code}</span> },
        { key: 'name', label: tr('اسم الحساب', 'Account'), render: (a) => <span style={{ paddingInlineStart: `${depth(a) * 1.25}rem` }}>{lang === 'ar' ? a.nameAr : a.nameEn || a.nameAr}</span> },
        { key: 'type', label: tr('النوع', 'Type'), render: (a) => typeLabel(a.type) },
        { key: 'kind', label: tr('الحالة', 'Kind'), render: (a) => (a.isPostable ? tr('حركة', 'Postable') : tr('تجميعي', 'Group')) + (a.isActive ? '' : ` · ${tr('موقوف', 'inactive')}`) },
        ...(canWrite ? [{ key: '_', label: '', render: (a: Row) => <Btn kind="ghost" onClick={() => setEdit({ ...a })}>{tr('تعديل', 'Edit')}</Btn> }] : [])]} />
    </Loading>
    {edit && <Modal title={edit.id ? tr('تعديل حساب', 'Edit account') : tr('حساب جديد', 'New account')} onClose={() => setEdit(null)}>
      <div className="grid">
        <TextInput label={tr('الرمز', 'Code')} value={edit.code} onChange={(v) => setEdit({ ...edit, code: v })} ltr />
        <TextInput label={tr('الاسم بالعربية', 'Arabic name')} value={edit.nameAr} onChange={(v) => setEdit({ ...edit, nameAr: v })} />
        <TextInput label={tr('الاسم بالإنجليزية', 'English name')} value={edit.nameEn ?? ''} onChange={(v) => setEdit({ ...edit, nameEn: v })} ltr />
        {!edit.id && <SelectInput label={tr('الحساب الأب', 'Parent')} value={String(edit.parentId ?? '')} onChange={(v) => setEdit({ ...edit, parentId: v })} empty={tr('— حساب رئيسي —', '— root account —')}
          options={(data ?? []).filter((a) => !a.isPostable).map((a) => ({ value: String(a.id), label: `${a.code} ${a.nameAr}` }))} />}
        {!edit.id && !edit.parentId && <SelectInput label={tr('النوع', 'Type')} value={edit.type} onChange={(v) => setEdit({ ...edit, type: v })} options={TYPES.map((x) => ({ value: x[0], label: lang === 'ar' ? x[1] : x[2] }))} />}
        {!edit.id && <Field label={tr('حساب حركة (يقبل قيودًا)', 'Postable (accepts entries)')}><input type="checkbox" checked={edit.isPostable !== false} onChange={(e) => setEdit({ ...edit, isPostable: e.target.checked })} /></Field>}
        {edit.id && <Field label={tr('نشط', 'Active')}><input type="checkbox" checked={!!edit.isActive} onChange={(e) => setEdit({ ...edit, isActive: e.target.checked })} /></Field>}
      </div>
      <footer><Btn onClick={() => setEdit(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={save}>{tr('حفظ', 'Save')}</Btn></footer>
    </Modal>}
  </section>;
}
