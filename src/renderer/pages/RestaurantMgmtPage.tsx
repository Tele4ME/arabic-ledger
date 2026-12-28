import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, SelectInput, Table, Tabs, TextInput, downloadText, monthStart, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Restaurant management: floor set-up, menu & recipes, shifts / Z-reports, tips, waste and sales. */
export function RestaurantMgmtPage() {
  const { tr } = useApp(); const [tab, setTab] = useState('shifts');
  return <section><h2>{tr('إدارة المطعم', 'Restaurant management')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'shifts', label: tr('الورديات وتقرير Z', 'Shifts & Z') }, { key: 'menu', label: tr('القائمة والوصفات', 'Menu & recipes') }, { key: 'floor', label: tr('الصالة', 'Floor') }, { key: 'waste', label: tr('الهالك', 'Waste') }, { key: 'sales', label: tr('المبيعات', 'Sales') }]} />
    {tab === 'shifts' && <Shifts />}{tab === 'menu' && <Menu />}{tab === 'floor' && <Floor />}{tab === 'waste' && <Waste />}{tab === 'sales' && <Sales />}</section>;
}

function Shifts() {
  const { tr, money } = useApp(); const act = useAct();
  const shifts = useLoad<Row[]>(() => call('restaurant:shifts', {}), []);
  const emps = useCall<Row[]>('employees:list', {});
  const [sel, setSel] = useState<Row | null>(null); const [tips, setTips] = useState<Row[]>([]); const [pts, setPts] = useState<Record<number, string>>({});
  const view = async (r: Row) => { const z = await call<Row>('restaurant:zReport', { shiftId: r.id }); setSel({ ...r, ...z }); setTips(await call<Row[]>('restaurant:tips', { shiftId: r.id })); };
  const z = sel?.z;
  return <Loading loading={shifts.loading} error={shifts.error}>
    <Table rows={shifts.data ?? []} onRow={(r) => void view(r)} cols={[{ key: 'z_no', label: 'Z' }, { key: 'business_date', label: tr('التاريخ', 'Date') }, { key: 'opened_by', label: tr('الكاشير', 'Cashier') }, { key: 'status', label: tr('الحالة', 'Status') },
      { key: 'o', label: tr('زيادة/عجز', 'Over/short'), num: true, render: (r) => (r.over_short_minor == null ? '' : money(r.over_short_minor)) }]} />
    {z && <div><h3>{sel!.zNo}</h3>
      <p>{tr('صافي المبيعات', 'Net sales')}: {money(z.netSalesMinor)} · {tr('تكلفة المواد', 'COGS')}: {money(z.cogsMinor)} ({z.foodCostBp == null ? '—' : (z.foodCostBp / 100).toFixed(1) + '%'}) · {tr('هالك', 'Waste')}: {money(z.wasteMinor)} · {tr('إكراميات', 'Tips')}: {money(z.tipsMinor)} · {tr('زيادة/عجز', 'Over/short')}: {money(z.overShortMinor)}</p>
      <Btn onClick={() => void call<string>('restaurant:zReportHtml', { shiftId: sel!.shiftId }).then((h) => downloadText(`${sel!.zNo}.html`, h, 'text/html;charset=utf-8'))}>{tr('تنزيل التقرير', 'Download report')}</Btn>
      <h4>{tr('توزيع الإكراميات', 'Tip distribution')}</h4>
      {tips.length ? <Table rows={tips} cols={[{ key: 'name_ar', label: tr('الموظف', 'Employee') }, { key: 'points', label: tr('نقاط', 'Points'), num: true }, { key: 'amount_minor', label: tr('المبلغ', 'Amount'), num: true, render: (r) => money(r.amount_minor) }, { key: 'status', label: tr('الحالة', 'Status') }]} /> :
        <div className="filters">{(emps.data ?? []).filter((e) => e.isActive !== false).map((e) => <TextInput key={e.id} label={e.nameAr} value={pts[e.id] ?? ''} onChange={(v) => setPts({ ...pts, [e.id]: v })} ltr />)}
          <Btn onClick={() => void act(() => call('restaurant:distributeTips', { shiftId: sel!.shiftId, shares: Object.entries(pts).filter(([, v]) => Number(v) > 0).map(([k, v]) => ({ employeeId: Number(k), points: Number(v) })) })).then(() => view(sel!))}>{tr('توزيع', 'Distribute')}</Btn></div>}
      {tips.some((r) => r.status === 'pending') && <Btn kind="primary" onClick={() => void act(() => call('restaurant:payTips', { shiftId: sel!.shiftId, method: 'cash' }), tr('دُفعت الإكراميات', 'Tips paid')).then(() => view(sel!))}>{tr('صرف نقداً', 'Pay in cash')}</Btn>}</div>}
  </Loading>;
}

function Menu() {
  const { tr, money } = useApp(); const act = useAct();
  const menu = useLoad<Row>(() => call('restaurant:menu', {}), []); const items = useCall<Row[]>('items:list', {});
  const [f, setF] = useState({ itemId: '', categoryId: '' }); const [r, setR] = useState({ itemId: '', ing: '', qty: '', waste: '0' }); const [lines, setLines] = useState<Row[]>([]);
  const [cost, setCost] = useState<Row | null>(null);
  const opts = (items.data ?? []).map((i) => ({ value: String(i.id), label: i.nameAr }));
  return <Loading loading={menu.loading || items.loading} error={menu.error ?? items.error}>
    <Table rows={menu.data?.items ?? []} cols={[{ key: 'name_ar', label: tr('الصنف', 'Dish') }, { key: 'category_ar', label: tr('الفئة', 'Category') }, { key: 'station', label: tr('المحطة', 'Station') }, { key: 'p', label: tr('السعر', 'Price'), num: true, render: (x) => money(x.sale_price_minor) },
      { key: 'rc', label: '', render: (x) => <Btn kind="ghost" onClick={() => void call<Row>('restaurant:recipe', { itemId: x.id }).then(setCost)}>{tr('الوصفة', 'Recipe')}</Btn> }]} />
    {cost && <p>{tr('تكلفة الحصة', 'Cost per portion')}: {money(cost.costPerPortionMinor)} · {cost.foodCostBp == null ? '' : (cost.foodCostBp / 100).toFixed(1) + '%'} ({(cost.lines ?? []).map((l: Row) => `${l.name_ar} ${toDecimalString(l.qty_milli, 3)}`).join('، ')})</p>}
    <div className="filters"><SelectInput label={tr('إضافة للقائمة', 'Put on menu')} value={f.itemId} onChange={(v) => setF({ ...f, itemId: v })} empty="—" options={opts} />
      <SelectInput label={tr('الفئة', 'Category')} value={f.categoryId} onChange={(v) => setF({ ...f, categoryId: v })} empty="—" options={(menu.data?.categories ?? []).map((c: Row) => ({ value: String(c.id), label: c.name_ar }))} />
      <Btn kind="primary" onClick={() => void act(() => call('restaurant:setMenuItem', { itemId: Number(f.itemId), isMenuItem: true, categoryId: f.categoryId ? Number(f.categoryId) : null })).then(menu.reload)}>{tr('حفظ', 'Save')}</Btn></div>
    <h3>{tr('وصفة', 'Recipe')}</h3>
    <div className="filters"><SelectInput label={tr('الطبق', 'Dish')} value={r.itemId} onChange={(v) => setR({ ...r, itemId: v })} empty="—" options={opts} />
      <SelectInput label={tr('مكوّن', 'Ingredient')} value={r.ing} onChange={(v) => setR({ ...r, ing: v })} empty="—" options={(items.data ?? []).filter((i) => i.isStock).map((i) => ({ value: String(i.id), label: i.nameAr }))} />
      <TextInput label={tr('الكمية', 'Qty')} value={r.qty} onChange={(v) => setR({ ...r, qty: v })} ltr /><TextInput label={tr('هالك %', 'Waste %')} value={r.waste} onChange={(v) => setR({ ...r, waste: v })} ltr />
      <Btn onClick={() => { if (r.ing && r.qty) { setLines([...lines, { ingredientItemId: Number(r.ing), qty: r.qty, wastePct: Number(r.waste) || 0 }]); setR({ ...r, ing: '', qty: '' }); } }}>{tr('+ مكوّن', '+ Ingredient')}</Btn>
      <Btn kind="primary" disabled={!r.itemId || !lines.length} onClick={() => void act(() => call('restaurant:setRecipe', { itemId: Number(r.itemId), lines }), tr('حُفظت الوصفة', 'Recipe saved')).then(() => setLines([]))}>{tr('حفظ الوصفة', 'Save recipe')} ({lines.length})</Btn></div>
  </Loading>;
}

function Floor() {
  const { tr } = useApp(); const act = useAct();
  const floor = useLoad<Row[]>(() => call('restaurant:floor', {}), []);
  const [s, setS] = useState({ code: '', nameAr: '' }); const [t, setT] = useState({ sectionId: '', number: '', seats: '4' });
  return <Loading loading={floor.loading} error={floor.error}>
    {(floor.data ?? []).map((sec) => <p key={sec.id}><b>{sec.name_ar}</b>: {(sec.tables as Row[]).map((x) => x.number).join('، ') || '—'}</p>)}
    <div className="filters"><TextInput label={tr('رمز القسم', 'Section code')} value={s.code} onChange={(v) => setS({ ...s, code: v })} ltr /><TextInput label={tr('اسم القسم', 'Name')} value={s.nameAr} onChange={(v) => setS({ ...s, nameAr: v })} />
      <Btn onClick={() => void act(() => call('restaurant:createSection', s)).then(() => { setS({ code: '', nameAr: '' }); floor.reload(); })}>{tr('إضافة قسم', 'Add section')}</Btn></div>
    <div className="filters"><SelectInput label={tr('القسم', 'Section')} value={t.sectionId} onChange={(v) => setT({ ...t, sectionId: v })} empty="—" options={(floor.data ?? []).map((x) => ({ value: String(x.id), label: x.name_ar }))} />
      <TextInput label={tr('رقم الطاولة', 'Table no.')} value={t.number} onChange={(v) => setT({ ...t, number: v })} ltr /><TextInput label={tr('المقاعد', 'Seats')} value={t.seats} onChange={(v) => setT({ ...t, seats: v })} ltr />
      <Btn onClick={() => void act(() => call('restaurant:createTable', { sectionId: Number(t.sectionId), number: t.number, seats: Number(t.seats) || 4 })).then(() => { setT({ ...t, number: '' }); floor.reload(); })}>{tr('إضافة طاولة', 'Add table')}</Btn></div>
  </Loading>;
}

function Waste() {
  const { tr, money } = useApp(); const act = useAct();
  const log = useLoad<Row[]>(() => call('restaurant:wasteLog', {}), []); const items = useCall<Row[]>('items:list', {});
  const [w, setW] = useState({ itemId: '', qty: '', reason: 'spoilage' });
  return <Loading loading={log.loading || items.loading} error={log.error ?? items.error}>
    <Table rows={log.data ?? []} cols={[{ key: 'waste_date', label: tr('التاريخ', 'Date') }, { key: 'name_ar', label: tr('الصنف', 'Item') }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (r) => toDecimalString(r.qty_milli, 3) }, { key: 'reason', label: tr('السبب', 'Reason') }, { key: 'v', label: tr('القيمة', 'Value'), num: true, render: (r) => money(r.value_minor) }]} />
    <div className="filters"><SelectInput label={tr('الصنف', 'Item')} value={w.itemId} onChange={(v) => setW({ ...w, itemId: v })} empty="—" options={(items.data ?? []).filter((i) => i.isStock).map((i) => ({ value: String(i.id), label: i.nameAr }))} />
      <TextInput label={tr('الكمية', 'Qty')} value={w.qty} onChange={(v) => setW({ ...w, qty: v })} ltr />
      <SelectInput label={tr('السبب', 'Reason')} value={w.reason} onChange={(v) => setW({ ...w, reason: v })} options={['spoilage', 'prep_trim', 'breakage', 'expired', 'theft', 'other'].map((x) => ({ value: x, label: x }))} />
      <Btn kind="primary" onClick={() => void act(() => call('restaurant:waste', { itemId: Number(w.itemId), qty: w.qty, reason: w.reason }), tr('سُجّل الهالك', 'Waste recorded')).then(() => { setW({ ...w, qty: '' }); log.reload(); })}>{tr('تسجيل', 'Record')}</Btn></div>
  </Loading>;
}

function Sales() {
  const { tr, money } = useApp();
  const [from, setFrom] = useState(monthStart()); const [to, setTo] = useState(today());
  const rep = useLoad<Row>(() => call('restaurant:salesReport', { from, to }), [from, to]);
  return <div><div className="filters"><TextInput label={tr('من', 'From')} type="date" value={from} onChange={setFrom} /><TextInput label={tr('إلى', 'To')} type="date" value={to} onChange={setTo} /></div>
    <Loading loading={rep.loading} error={rep.error}>
      <h4>{tr('حسب القناة', 'By channel')}</h4><Table rows={(rep.data?.byChannel ?? []).map((r: Row) => ({ id: r.k, ...r }))} cols={[{ key: 'k', label: tr('القناة', 'Channel') }, { key: 'checks', label: tr('فواتير', 'Checks'), num: true }, { key: 'net', label: tr('صافي', 'Net'), num: true, render: (r) => money(r.net) }]} />
      <h4>{tr('الأكثر مبيعاً', 'Top items')}</h4><Table rows={(rep.data?.topItems ?? []).map((r: Row) => ({ id: r.description, ...r }))} cols={[{ key: 'description', label: tr('الصنف', 'Item') }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (r) => toDecimalString(r.qty_milli, 0) }]} /></Loading></div>;
}
