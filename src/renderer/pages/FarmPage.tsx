import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Farm: fields, seasons (each a cost center), inputs and costs, harvest into stock, margin per season. */
export function FarmPage() {
  const { tr } = useApp(); const [tab, setTab] = useState('seasons');
  return <section><h2>{tr('المزرعة', 'Farm')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'seasons', label: tr('المواسم', 'Seasons') }, { key: 'fields', label: tr('الحقول', 'Fields') }]} />
    {tab === 'seasons' ? <Seasons /> : <Fields />}</section>;
}

function Fields() {
  const { tr } = useApp(); const act = useAct(); const list = useLoad<Row[]>(() => call('farm:fields', {}), []);
  const [f, setF] = useState({ code: '', nameAr: '', areaHa: '' });
  return <Loading loading={list.loading} error={list.error}>
    <Table rows={list.data ?? []} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'name_ar', label: tr('الحقل', 'Field') }, { key: 'a', label: tr('المساحة (هكتار)', 'Area (ha)'), num: true, render: (r) => toDecimalString(r.area_milli, 3) }]} />
    <div className="filters"><TextInput label={tr('الرمز', 'Code')} value={f.code} onChange={(v) => setF({ ...f, code: v })} ltr /><TextInput label={tr('الاسم', 'Name')} value={f.nameAr} onChange={(v) => setF({ ...f, nameAr: v })} /><TextInput label={tr('المساحة', 'Area')} value={f.areaHa} onChange={(v) => setF({ ...f, areaHa: v })} ltr />
      <Btn kind="primary" onClick={() => void act(() => call('farm:saveField', { code: f.code, nameAr: f.nameAr, areaHa: f.areaHa || undefined })).then(() => { setF({ code: '', nameAr: '', areaHa: '' }); list.reload(); })}>{tr('حفظ', 'Save')}</Btn></div>
  </Loading>;
}

function Seasons() {
  const { tr, money } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('farm:seasons', {}), []); const fields = useCall<Row[]>('farm:fields', {}); const items = useCall<Row[]>('items:list', {});
  const [n, setN] = useState({ fieldId: '', name: '', cropItemId: '' }); const [s, setS] = useState<Row | null>(null);
  const [inp, setInp] = useState({ itemId: '', qty: '' }); const [c, setC] = useState({ kind: 'labour', amount: '', acc: '1101' }); const [h, setH] = useState({ qty: '', pct: '100' });
  const open = async (id: string) => setS(await call<Row>('farm:season', { id }));
  const run = (fn: () => Promise<unknown>, ok?: string) => act(fn, ok).then(async () => { list.reload(); if (s) await open(s.id); });
  const stock = (items.data ?? []).filter((i) => i.isStock).map((i) => ({ value: String(i.id), label: i.nameAr }));
  return <Loading loading={list.loading || fields.loading || items.loading} error={list.error ?? fields.error ?? items.error}>
    <Table rows={list.data ?? []} onRow={(r) => void open(r.id)} cols={[{ key: 'name', label: tr('الموسم', 'Season') }, { key: 'field', label: tr('الحقل', 'Field') }, { key: 'crop', label: tr('المحصول', 'Crop') }, { key: 'st', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }, { key: 'c', label: tr('التكلفة', 'Cost'), num: true, render: (r) => money(r.capitalised_minor) }]} />
    <div className="filters"><SelectInput label={tr('الحقل', 'Field')} value={n.fieldId} onChange={(v) => setN({ ...n, fieldId: v })} empty="—" options={(fields.data ?? []).map((f) => ({ value: String(f.id), label: f.name_ar }))} />
      <TextInput label={tr('اسم الموسم', 'Season name')} value={n.name} onChange={(v) => setN({ ...n, name: v })} /><SelectInput label={tr('المحصول', 'Crop')} value={n.cropItemId} onChange={(v) => setN({ ...n, cropItemId: v })} empty="—" options={stock} />
      <Btn kind="primary" disabled={!n.fieldId || !n.cropItemId} onClick={() => void act(() => call('farm:startSeason', { fieldId: Number(n.fieldId), name: n.name, cropItemId: Number(n.cropItemId) })).then(() => { setN({ fieldId: '', name: '', cropItemId: '' }); list.reload(); })}>{tr('موسم جديد', 'Start season')}</Btn></div>
    {s && <Modal wide title={`${s.field} — ${s.name}`} onClose={() => setS(null)}>
      <p><Status v={s.status} /> · {tr('التكلفة المرسملة', 'Capitalised')} {money(s.capitalised_minor)} · {tr('تحت التشغيل', 'In progress')} {money(s.wipMinor)} · {tr('المحصود', 'Harvested')} {toDecimalString(s.harvested_qty_milli, 3)}{s.unitCostMinor != null && <> · {tr('تكلفة الوحدة', 'Unit cost')} {money(s.unitCostMinor)}</>}</p>
      <p className="muted">{tr('إيراد', 'Revenue')} {money(s.revenueMinor)} · {tr('تكلفة المبيعات', 'Cost of sales')} {money(s.costOfSalesMinor)} · {tr('خسائر', 'Losses')} {money(s.lossMinor)} · <b>{tr('الهامش', 'Margin')} {money(s.marginMinor)}</b></p>
      <Table rows={s.costs} cols={[{ key: 'cost_date', label: tr('التاريخ', 'Date') }, { key: 'kind', label: tr('النوع', 'Kind') }, { key: 'item_name', label: tr('الصنف', 'Item') }, { key: 'a', label: tr('المبلغ', 'Amount'), num: true, render: (r) => money(r.amount_minor) }]} />
      {s.status === 'active' && <>
        <div className="filters"><SelectInput label={tr('مدخل من المخزن', 'Input from stock')} value={inp.itemId} onChange={(v) => setInp({ ...inp, itemId: v })} empty="—" options={stock} /><TextInput label={tr('الكمية', 'Qty')} value={inp.qty} onChange={(v) => setInp({ ...inp, qty: v })} ltr />
          <Btn onClick={() => void run(() => call('farm:useInput', { seasonId: s.id, itemId: Number(inp.itemId), qty: inp.qty, date: today() })).then(() => setInp({ itemId: '', qty: '' }))}>{tr('صرف', 'Use')}</Btn></div>
        <div className="filters"><SelectInput label={tr('نوع التكلفة', 'Cost kind')} value={c.kind} onChange={(v) => setC({ ...c, kind: v })} options={['labour', 'water', 'machinery', 'rent', 'other'].map((k) => ({ value: k, label: k }))} /><TextInput label={tr('المبلغ', 'Amount')} value={c.amount} onChange={(v) => setC({ ...c, amount: v })} ltr /><TextInput label={tr('حساب الدائن (رمز)', 'Credit account code')} value={c.acc} onChange={(v) => setC({ ...c, acc: v })} ltr />
          <Btn onClick={() => void run(() => call('farm:addCost', { seasonId: s.id, kind: c.kind, amount: c.amount, creditAccountCode: c.acc, date: today() })).then(() => setC({ ...c, amount: '' }))}>{tr('إضافة تكلفة', 'Add cost')}</Btn></div>
        <div className="filters"><TextInput label={tr('كمية الحصاد', 'Harvest qty')} value={h.qty} onChange={(v) => setH({ ...h, qty: v })} ltr /><TextInput label={tr('نسبة التكلفة %', 'Cost share %')} value={h.pct} onChange={(v) => setH({ ...h, pct: v })} ltr />
          <Btn kind="primary" onClick={() => void run(() => call('farm:harvest', { seasonId: s.id, qty: h.qty, transferPct: Number(h.pct) || 100, date: today() }), tr('سُجّل الحصاد', 'Harvest recorded'))}>{tr('حصاد إلى المخزون', 'Harvest to stock')}</Btn>
          <Btn kind="ghost" onClick={() => { const reason = prompt(tr('سبب الفشل', 'Reason')); if (reason) void run(() => call('farm:abandon', { seasonId: s.id, reason })); }}>{tr('فشل المحصول', 'Crop failed')}</Btn></div></>}
      {s.status === 'harvested' && <Btn kind="primary" onClick={() => void run(() => call('farm:closeSeason', { seasonId: s.id }))}>{tr('إغلاق الموسم', 'Close season')}</Btn>}
    </Modal>}
  </Loading>;
}
