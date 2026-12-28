import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Manufacturing: production orders (issue → hours → finish, with variances), BOMs, work centers, WIP. */
export function ManufacturingPage() {
  const { tr } = useApp(); const [tab, setTab] = useState('orders');
  return <section><h2>{tr('التصنيع', 'Manufacturing')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'orders', label: tr('أوامر الإنتاج', 'Production orders') }, { key: 'boms', label: tr('قوائم المواد', 'BOMs') }, { key: 'wc', label: tr('مراكز العمل', 'Work centers') }, { key: 'wip', label: tr('الإنتاج تحت التشغيل', 'WIP') }]} />
    {tab === 'orders' && <Orders />}{tab === 'boms' && <Boms />}{tab === 'wc' && <WorkCenters />}{tab === 'wip' && <Wip />}</section>;
}

function Orders() {
  const { tr, money } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('factory:orders', {}), []); const boms = useCall<Row[]>('factory:boms', {});
  const [f, setF] = useState({ bomId: '', qty: '' }); const [o, setO] = useState<Row | null>(null);
  const [hrs, setHrs] = useState(''); const [opId, setOpId] = useState(''); const [prod, setProd] = useState(''); const [back, setBack] = useState(true);
  const show = async (id: string) => setO(await call<Row>('factory:order', { id }));
  const run = (fn: () => Promise<unknown>, ok?: string) => act(fn, ok).then(async () => { list.reload(); if (o) await show(o.id); });
  const v = o?.variances;
  return <Loading loading={list.loading || boms.loading} error={list.error ?? boms.error}>
    <Table rows={list.data ?? []} onRow={(r) => void show(r.id)} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'item_name', label: tr('المنتج', 'Product') }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
      { key: 'q', label: tr('مخطط/منتج', 'Planned/made'), num: true, render: (r) => `${toDecimalString(r.planned_qty_milli, 3)} / ${toDecimalString(r.produced_qty_milli, 3)}` }, { key: 'a', label: tr('التكلفة الفعلية', 'Actual cost'), num: true, render: (r) => money(r.actual_minor) }, { key: 'v', label: tr('الانحراف', 'Variance'), num: true, render: (r) => (r.status === 'completed' ? money(r.variance_minor) : '') }]} />
    <div className="filters"><SelectInput label={tr('قائمة المواد', 'BOM')} value={f.bomId} onChange={(x) => setF({ ...f, bomId: x })} empty="—" options={(boms.data ?? []).filter((b) => b.is_active).map((b) => ({ value: String(b.id), label: `${b.code} — ${b.item_name}` }))} />
      <TextInput label={tr('الكمية', 'Quantity')} value={f.qty} onChange={(x) => setF({ ...f, qty: x })} ltr />
      <Btn kind="primary" onClick={() => void act(() => call<Row>('factory:createOrder', { bomId: Number(f.bomId), qty: f.qty })).then((r) => { if (r) { setF({ bomId: '', qty: '' }); list.reload(); void show((r as Row).id); } })}>{tr('أمر جديد', 'New order')}</Btn></div>
    {o && <Modal wide title={`${o.number} — ${o.item_name}`} onClose={() => setO(null)}>
      <p><Status v={o.status} /> · {o.costing} · {tr('مخطط', 'Planned')} {toDecimalString(o.planned_qty_milli, 3)}</p>
      <Table rows={o.components.map((c: Row) => ({ id: c.id, ...c }))} cols={[{ key: 'name_ar', label: tr('المكوّن', 'Component') }, { key: 's', label: tr('المعياري', 'Standard'), num: true, render: (c) => toDecimalString(c.std_qty_milli, 3) }, { key: 'i', label: tr('المصروف', 'Issued'), num: true, render: (c) => toDecimalString(c.issued_qty_milli, 3) }, { key: 'v', label: tr('القيمة', 'Value'), num: true, render: (c) => money(c.issued_value_minor) }]} />
      <Table rows={o.operations.map((p: Row) => ({ id: p.id, ...p }))} cols={[{ key: 'name', label: tr('العملية', 'Operation') }, { key: 'work_center', label: tr('المركز', 'Center') }, { key: 's', label: tr('ساعات معيارية', 'Std h'), num: true, render: (p) => toDecimalString(p.std_hours_milli, 3) }, { key: 'a', label: tr('فعلية', 'Actual h'), num: true, render: (p) => toDecimalString(p.actual_hours_milli, 3) }]} />
      <p>{tr('مواد', 'Material')} {money(o.actual_material_minor)} · {tr('أجور', 'Labour')} {money(o.actual_labour_minor)} · {tr('غير مباشرة', 'Overhead')} {money(o.actual_overhead_minor)}{o.status === 'completed' && <> · {tr('قيمة المنتج التام', 'Finished value')} {money(o.fg_value_minor)} · {tr('انحراف', 'Variance')} {money(o.variance_minor)}</>}</p>
      {v && <p className="muted">{tr('انحراف الاستهلاك', 'Usage var.')} {money(v.materialUsageVarianceMinor)} · {tr('انحراف السعر', 'Price var.')} {money(v.materialPriceVarianceMinor)} · {tr('كفاءة العمالة', 'Efficiency')} {money(v.efficiencyVarianceMinor)} · {tr('معدل/غير مخطط', 'Rate/unplanned')} {money(v.labourRateVarianceMinor)}{v.yieldBp != null && <> · {tr('المردود', 'Yield')} {(v.yieldBp / 100).toFixed(1)}%</>}</p>}
      {o.status === 'released' && <>
        <div className="filters"><Btn onClick={() => run(() => call('factory:issue', { orderId: o.id }), tr('صُرفت المواد', 'Materials issued'))}>{tr('صرف المواد المتبقية', 'Issue remaining materials')}</Btn></div>
        <div className="filters"><SelectInput label={tr('العملية', 'Operation')} value={opId} onChange={setOpId} empty="—" options={o.operations.map((p: Row) => ({ value: String(p.id), label: p.name }))} /><TextInput label={tr('الساعات', 'Hours')} value={hrs} onChange={setHrs} ltr />
          <Btn onClick={() => run(() => call('factory:logLabour', { orderId: o.id, operationId: opId ? Number(opId) : undefined, hours: hrs })).then(() => setHrs(''))}>{tr('تسجيل ساعات', 'Log hours')}</Btn></div>
        <div className="filters"><TextInput label={tr('الكمية المنتجة', 'Produced')} value={prod} onChange={setProd} ltr />
          <label><input type="checkbox" checked={back} onChange={(e) => setBack(e.target.checked)} /> {tr('صرف تلقائي للمواد الناقصة', 'Backflush missing material')}</label>
          <Btn kind="primary" onClick={() => run(() => call('factory:complete', { orderId: o.id, producedQty: prod, backflush: back, date: today() }), tr('اكتمل الأمر', 'Order completed'))}>{tr('إنهاء', 'Complete')}</Btn></div></>}
      <footer>{o.status === 'draft' && <Btn kind="primary" onClick={() => run(() => call('factory:release', { orderId: o.id }))}>{tr('إطلاق', 'Release')}</Btn>}
        {['draft', 'released'].includes(o.status) && <Btn kind="ghost" onClick={() => run(() => call('factory:cancel', { orderId: o.id }))}>{tr('إلغاء', 'Cancel')}</Btn>}</footer></Modal>}
  </Loading>;
}

function Boms() {
  const { tr, money } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('factory:boms', {}), []); const items = useCall<Row[]>('items:list', {}); const wcs = useCall<Row[]>('factory:workCenters', {});
  const [h, setH] = useState({ code: '', itemId: '', nameAr: '', outputQty: '1' });
  const [comps, setComps] = useState<Row[]>([]); const [c, setC] = useState({ itemId: '', qty: '', scrap: '0' });
  const [ops, setOps] = useState<Row[]>([]); const [p, setP] = useState({ name: '', wc: '', hours: '' }); const [view, setView] = useState<Row | null>(null);
  const stock = (items.data ?? []).filter((i) => i.isStock).map((i) => ({ value: String(i.id), label: i.nameAr }));
  return <Loading loading={list.loading || items.loading || wcs.loading} error={list.error ?? items.error ?? wcs.error}>
    <Table rows={list.data ?? []} onRow={(r) => void call<Row>('factory:bom', { id: r.id }).then(setView)} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'item_name', label: tr('المنتج', 'Product') }, { key: 'a', label: tr('الحالة', 'Status'), render: (r) => (r.is_active ? tr('فعّالة', 'Active') : tr('متقاعدة', 'Retired')) }]} />
    {view && <p>{view.code}: {tr('تكلفة الوحدة', 'Unit cost')} {money(view.cost.unitMinor)} ({tr('مواد', 'mat')} {money(view.cost.materialMinor)} · {tr('أجور', 'lab')} {money(view.cost.labourMinor)} · {tr('غير مباشرة', 'oh')} {money(view.cost.overheadMinor)} {tr('للدفعة', 'per batch')}) <Btn kind="ghost" onClick={() => void act(() => call('factory:setStandardCost', { bomId: view.id }), tr('حُفظت كتكلفة معيارية', 'Saved as standard cost'))}>{tr('اعتماد كتكلفة معيارية', 'Use as standard cost')}</Btn></p>}
    <h3>{tr('قائمة مواد جديدة', 'New BOM')}</h3>
    <div className="filters"><TextInput label={tr('الرمز', 'Code')} value={h.code} onChange={(v) => setH({ ...h, code: v })} ltr /><TextInput label={tr('الاسم', 'Name')} value={h.nameAr} onChange={(v) => setH({ ...h, nameAr: v })} />
      <SelectInput label={tr('المنتج', 'Product')} value={h.itemId} onChange={(v) => setH({ ...h, itemId: v })} empty="—" options={stock} /><TextInput label={tr('ناتج الدفعة', 'Batch output')} value={h.outputQty} onChange={(v) => setH({ ...h, outputQty: v })} ltr /></div>
    <div className="filters"><SelectInput label={tr('مكوّن', 'Component')} value={c.itemId} onChange={(v) => setC({ ...c, itemId: v })} empty="—" options={stock} /><TextInput label={tr('الكمية', 'Qty')} value={c.qty} onChange={(v) => setC({ ...c, qty: v })} ltr /><TextInput label={tr('هدر %', 'Scrap %')} value={c.scrap} onChange={(v) => setC({ ...c, scrap: v })} ltr />
      <Btn onClick={() => { if (c.itemId && c.qty) { setComps([...comps, { itemId: Number(c.itemId), qty: c.qty, scrapPct: Number(c.scrap) || 0 }]); setC({ itemId: '', qty: '', scrap: '0' }); } }}>{tr('+ مكوّن', '+ Component')} ({comps.length})</Btn></div>
    <div className="filters"><TextInput label={tr('العملية', 'Operation')} value={p.name} onChange={(v) => setP({ ...p, name: v })} /><SelectInput label={tr('المركز', 'Center')} value={p.wc} onChange={(v) => setP({ ...p, wc: v })} empty="—" options={(wcs.data ?? []).map((w) => ({ value: String(w.id), label: w.name_ar }))} /><TextInput label={tr('ساعات/دفعة', 'Hours/batch')} value={p.hours} onChange={(v) => setP({ ...p, hours: v })} ltr />
      <Btn onClick={() => { if (p.name && p.wc && p.hours) { setOps([...ops, { name: p.name, workCenterId: Number(p.wc), hours: p.hours }]); setP({ name: '', wc: '', hours: '' }); } }}>{tr('+ عملية', '+ Operation')} ({ops.length})</Btn>
      <Btn kind="primary" disabled={!h.code || !h.itemId || !comps.length} onClick={() => void act(() => call('factory:createBom', { code: h.code, itemId: Number(h.itemId), nameAr: h.nameAr || h.code, outputQty: h.outputQty, components: comps, operations: ops }), tr('أُنشئت', 'Created')).then(() => { setComps([]); setOps([]); setH({ code: '', itemId: '', nameAr: '', outputQty: '1' }); list.reload(); })}>{tr('حفظ', 'Save')}</Btn></div>
  </Loading>;
}

function WorkCenters() {
  const { tr, money } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('factory:workCenters', {}), []); const [f, setF] = useState({ code: '', nameAr: '', labourRate: '', overheadRate: '' });
  return <Loading loading={list.loading} error={list.error}>
    <Table rows={list.data ?? []} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'name_ar', label: tr('الاسم', 'Name') }, { key: 'l', label: tr('أجر الساعة', 'Labour/h'), num: true, render: (r) => money(r.labour_rate_minor) }, { key: 'o', label: tr('غير مباشرة/ساعة', 'Overhead/h'), num: true, render: (r) => money(r.overhead_rate_minor) }]} />
    <div className="filters"><TextInput label={tr('الرمز', 'Code')} value={f.code} onChange={(v) => setF({ ...f, code: v })} ltr /><TextInput label={tr('الاسم', 'Name')} value={f.nameAr} onChange={(v) => setF({ ...f, nameAr: v })} />
      <TextInput label={tr('أجر الساعة', 'Labour/h')} value={f.labourRate} onChange={(v) => setF({ ...f, labourRate: v })} ltr /><TextInput label={tr('غير مباشرة/ساعة', 'Overhead/h')} value={f.overheadRate} onChange={(v) => setF({ ...f, overheadRate: v })} ltr />
      <Btn kind="primary" onClick={() => void act(() => call('factory:saveWorkCenter', { ...f, labourRate: f.labourRate || '0', overheadRate: f.overheadRate || '0' })).then(() => { setF({ code: '', nameAr: '', labourRate: '', overheadRate: '' }); list.reload(); })}>{tr('حفظ', 'Save')}</Btn></div>
  </Loading>;
}

function Wip() {
  const { tr, money } = useApp(); const wip = useLoad<Row>(() => call('factory:wip', {}), []);
  return <Loading loading={wip.loading} error={wip.error}>
    <Table rows={wip.data?.orders ?? []} cols={[{ key: 'number', label: tr('الأمر', 'Order') }, { key: 'item_name', label: tr('المنتج', 'Product') }, { key: 'material', label: tr('مواد', 'Material'), num: true, render: (r) => money(r.material) }, { key: 'labour', label: tr('أجور', 'Labour'), num: true, render: (r) => money(r.labour) }, { key: 'overhead', label: tr('غير مباشرة', 'Overhead'), num: true, render: (r) => money(r.overhead) }, { key: 't', label: tr('الإجمالي', 'Total'), num: true, render: (r) => money(r.totalMinor) }]}
      foot={<b>{tr('إجمالي الإنتاج تحت التشغيل', 'Total WIP')}: {money(wip.data?.totalMinor ?? 0)}</b>} />
  </Loading>;
}
