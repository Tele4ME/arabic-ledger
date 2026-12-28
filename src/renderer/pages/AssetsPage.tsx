import { hasCap } from '../../shared/access';
import { useState } from 'react';
import { call } from '../api';
import { Btn, CrudPage, TextInput, today, useAct, useApp } from '../ui';

export function AssetsPage() {
  const { tr, lang, money, user } = useApp(); const act = useAct();
  const canWrite = hasCap(user, 'assets.write');
  const [period, setPeriod] = useState(today().slice(0, 7));
  const methods = [{ value: 'straight_line', label: tr('القسط الثابت', 'Straight-line') }, { value: 'declining', label: tr('القسط المتناقص', 'Declining balance') }];
  return <CrudPage title={tr('الأصول الثابتة', 'Fixed assets')} base="assets" createChannel="assets:register" noEdit readOnly={!canWrite}
    toolbar={canWrite && <><TextInput label={tr('فترة الإهلاك', 'Period')} type="month" value={period} onChange={setPeriod} />
      <Btn onClick={async () => { const r = await act(() => call('assets:depreciate', { period }), tr('تم احتساب الإهلاك', 'Depreciation posted')); if (r) alert(r.entryNo ? `${r.entryNo} · ${r.assets} ${tr('أصول', 'assets')} · ${money(r.totalMinor)}` : tr('لا يوجد إهلاك مستحق لهذه الفترة', 'Nothing to depreciate for this period')); }}>{tr('احتساب الإهلاك', 'Run depreciation')}</Btn></>}
    cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الأصل', 'Asset'), render: (r) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr) }, { key: 'acquisitionDate', label: tr('تاريخ الشراء', 'Acquired') },
      { key: 'c', label: tr('التكلفة', 'Cost'), num: true, render: (r) => money(r.costMinor) }, { key: 'a', label: tr('مجمع الإهلاك', 'Accumulated'), num: true, render: (r) => money(r.accumulatedMinor) },
      { key: 'b', label: tr('القيمة الدفترية', 'Book value'), num: true, render: (r) => money(r.bookValueMinor) }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => (r.status === 'active' ? tr('نشط', 'Active') : `${tr('مستبعد', 'Disposed')} ${r.disposedDate}`) }]}
    fields={[{ name: 'code', label: tr('الرمز', 'Code'), type: 'ltr' }, { name: 'nameAr', label: tr('الاسم بالعربية', 'Arabic name') }, { name: 'nameEn', label: tr('الاسم بالإنجليزية', 'English name'), type: 'ltr' },
      { name: 'acquisitionDate', label: tr('تاريخ الشراء', 'Acquisition date'), type: 'date' }, { name: 'cost', label: tr('التكلفة', 'Cost'), type: 'ltr' }, { name: 'salvage', label: tr('قيمة الخردة', 'Salvage value'), type: 'ltr' },
      { name: 'lifeMonths', label: tr('العمر الإنتاجي (شهر)', 'Useful life (months)'), type: 'ltr' }, { name: 'method', label: tr('طريقة الإهلاك', 'Method'), type: 'select', options: methods },
      { name: 'decliningRatePct', label: tr('النسبة السنوية % (للمتناقص)', 'Annual rate % (declining)'), type: 'ltr' },
      { name: 'offsetAccountCode', label: tr('سُدّد من', 'Paid from'), type: 'select', options: [{ value: '', label: tr('البنك (افتراضي)', 'Bank (default)') }, { value: '1101', label: tr('الصندوق', 'Cash') }, { value: '2101', label: tr('الموردون', 'Suppliers') }, { value: 'none', label: tr('بدون قيد (أصل قائم)', 'No entry (existing asset)') }] },
      { name: 'openingAccumulated', label: tr('مجمع إهلاك افتتاحي', 'Opening accumulated depreciation'), type: 'ltr' }]}
    rowActions={(r, reload) => canWrite && r.status === 'active' ? <Btn kind="ghost" onClick={async () => {
      const date = prompt(tr('تاريخ الاستبعاد', 'Disposal date'), today()); if (!date) return;
      const proceeds = prompt(tr('متحصلات البيع (0 إن لم يوجد)', 'Sale proceeds (0 if none)'), '0') ?? '0';
      const res = await act(() => call('assets:dispose', { assetId: r.id, date, proceeds: proceeds === '0' ? undefined : proceeds }), tr('تم الاستبعاد', 'Disposed'));
      if (res) { alert(`${tr(res.gainMinor >= 0 ? 'ربح' : 'خسارة', res.gainMinor >= 0 ? 'Gain' : 'Loss')}: ${money(Math.abs(res.gainMinor))}`); reload(); }
    }}>{tr('استبعاد', 'Dispose')}</Btn> : null} />;
}
