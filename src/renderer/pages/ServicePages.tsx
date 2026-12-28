import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Status, Table, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Service jobs: from a confirmed quotation (or from scratch) → log time → complete → invoice. */
export function ServiceJobsPage() {
  const { tr, money, lang } = useApp(); const act = useAct();
  const jobs = useLoad<Row[]>(() => call('jobs:list', {}), []);
  const customers = useCall<Row[]>('contacts:list', { kind: 'customer' });
  const items = useCall<Row[]>('items:list', {});
  const quotes = useCall<Row[]>('documents:list', { kind: 'sales_quotation', status: 'confirmed' });
  const [open, setOpen] = useState<Row | null>(null); const [time, setTime] = useState<Row[]>([]);
  const [f, setF] = useState({ contactId: '', title: '', timeItemId: '', hourlyRate: '', quotationId: '' });
  const [t, setT] = useState({ date: today(), hours: '', description: '' });
  const [ln, setLn] = useState({ itemId: '', qty: '1', unitPrice: '' });
  const cname = (id: number) => { const c = (customers.data ?? []).find((x) => x.id === id); return c ? (lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr) : String(id); };
  const load = async (id: number) => { setOpen(await call<Row>('jobs:get', { id })); setTime(await call<Row[]>('jobs:time', { jobId: id })); };
  const create = async () => {
    const common = { timeItemId: f.timeItemId ? Number(f.timeItemId) : undefined, hourlyRate: f.hourlyRate || undefined };
    const r = await act(() => f.quotationId ? call<Row>('jobs:fromQuotation', { quotationId: f.quotationId, date: today(), title: f.title || undefined, ...common }) : call<Row>('jobs:create', { contactId: Number(f.contactId), title: f.title, date: today(), ...common }), tr('تم الحفظ', 'Saved'));
    if (r) { setF({ contactId: '', title: '', timeItemId: '', hourlyRate: '', quotationId: '' }); jobs.reload(); quotes.reload(); void load(r.id); }
  };
  const refresh = async () => { if (open) await load(open.id); jobs.reload(); };
  return <section><h2>{tr('الأعمال والخدمات', 'Service jobs')}</h2>
    <Loading loading={jobs.loading || customers.loading || items.loading} error={jobs.error ?? customers.error ?? items.error}>
      <Table rows={jobs.data ?? []} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'title', label: tr('العنوان', 'Title') }, { key: 'c', label: tr('العميل', 'Customer'), render: (r) => cname(r.contactId) }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
        { key: 'h', label: tr('ساعات غير مفوترة', 'Unbilled h'), num: true, render: (r) => toDecimalString(r.unbilledHoursMilli, 2) }, { key: 'a', label: '', render: (r) => <Btn onClick={() => void load(r.id)}>{tr('فتح', 'Open')}</Btn> }]} />
      <h3>{tr('عمل جديد', 'New job')}</h3>
      <div className="filters">
        <SelectInput label={tr('من عرض سعر مؤكد', 'From a confirmed quotation')} value={f.quotationId} onChange={(v) => setF({ ...f, quotationId: v })} empty={tr('— بدون —', '— none —')} options={(quotes.data ?? []).map((q) => ({ value: String(q.id), label: `${q.number} · ${q.contactName ?? ''}` }))} />
        {!f.quotationId && <SelectInput label={tr('العميل', 'Customer')} value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} empty="—" options={(customers.data ?? []).map((c) => ({ value: String(c.id), label: lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr }))} />}
        <TextInput label={tr('العنوان', 'Title')} value={f.title} onChange={(v) => setF({ ...f, title: v })} />
        <SelectInput label={tr('صنف الساعات', 'Hours item')} value={f.timeItemId} onChange={(v) => setF({ ...f, timeItemId: v })} empty="—" options={(items.data ?? []).filter((i) => !i.isStock).map((i) => ({ value: String(i.id), label: lang === 'ar' ? i.nameAr : i.nameEn || i.nameAr }))} />
        <TextInput label={tr('سعر الساعة', 'Hourly rate')} value={f.hourlyRate} onChange={(v) => setF({ ...f, hourlyRate: v })} ltr />
        <Btn kind="primary" onClick={() => void create()}>{tr('إنشاء', 'Create')}</Btn></div>
    </Loading>
    {open && <Modal wide title={`${open.number} — ${open.title}`} onClose={() => setOpen(null)}>
      <p><Status v={open.status} /> · {tr('ساعات', 'Hours')} {toDecimalString(open.hoursMilli, 2)} · {tr('غير مفوترة', 'unbilled')} {toDecimalString(open.unbilledHoursMilli, 2)} ({money(open.unbilledTimeMinor)})</p>
      <Table rows={open.lines.map((l: Row) => ({ id: l.lineNo, ...l }))} cols={[{ key: 'description', label: tr('الوصف', 'Description') }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (l) => toDecimalString(l.qtyMilli, 3) }, { key: 'p', label: tr('السعر', 'Price'), num: true, render: (l) => money(l.unitPriceMinor) }]} />
      {open.status !== 'invoiced' && open.status !== 'cancelled' && <div className="filters">
        <SelectInput label={tr('بند', 'Add line')} value={ln.itemId} onChange={(v) => setLn({ ...ln, itemId: v })} empty="—" options={(items.data ?? []).map((i) => ({ value: String(i.id), label: lang === 'ar' ? i.nameAr : i.nameEn || i.nameAr }))} />
        <TextInput label={tr('الكمية', 'Qty')} value={ln.qty} onChange={(v) => setLn({ ...ln, qty: v })} ltr /><TextInput label={tr('السعر', 'Price')} value={ln.unitPrice} onChange={(v) => setLn({ ...ln, unitPrice: v })} ltr />
        <Btn onClick={() => void act(() => call('jobs:addLine', { jobId: open.id, itemId: ln.itemId ? Number(ln.itemId) : undefined, qty: ln.qty, unitPrice: ln.unitPrice || '0' })).then(refresh)}>{tr('إضافة', 'Add')}</Btn></div>}
      <h3>{tr('الوقت', 'Time')}</h3>
      <Table rows={time} cols={[{ key: 'date', label: tr('التاريخ', 'Date') }, { key: 'who', label: tr('الموظف', 'By') }, { key: 'h', label: tr('ساعات', 'Hours'), num: true, render: (r) => toDecimalString(r.hoursMilli, 2) }, { key: 'description', label: tr('الوصف', 'Description') }, { key: 'b', label: '', render: (r) => (r.billedInvoiceId ? '✓' : '') }]} />
      {!['invoiced', 'cancelled'].includes(open.status) && <div className="filters"><TextInput label={tr('التاريخ', 'Date')} type="date" value={t.date} onChange={(v) => setT({ ...t, date: v })} /><TextInput label={tr('ساعات', 'Hours')} value={t.hours} onChange={(v) => setT({ ...t, hours: v })} ltr /><TextInput label={tr('الوصف', 'Description')} value={t.description} onChange={(v) => setT({ ...t, description: v })} />
        <Btn onClick={() => void act(() => call('jobs:logTime', { jobId: open.id, date: t.date, hours: t.hours, description: t.description || undefined })).then(() => { setT({ ...t, hours: '', description: '' }); return refresh(); })}>{tr('تسجيل وقت', 'Log time')}</Btn></div>}
      <footer>
        {open.status === 'open' && <Btn onClick={() => void act(() => call('jobs:setStatus', { id: open.id, status: 'in_progress' })).then(refresh)}>{tr('بدء التنفيذ', 'Start')}</Btn>}
        {['open', 'in_progress'].includes(open.status) && <Btn onClick={() => void act(() => call('jobs:setStatus', { id: open.id, status: 'completed' })).then(refresh)}>{tr('إكمال', 'Complete')}</Btn>}
        {open.status === 'completed' && <Btn kind="primary" onClick={() => void act(() => call('jobs:invoice', { id: open.id, date: today() }), tr('أُنشئت مسودة فاتورة', 'Draft invoice created')).then(refresh)}>{tr('إنشاء الفاتورة', 'Invoice')}</Btn>}
        {!['invoiced', 'cancelled'].includes(open.status) && <Btn kind="ghost" onClick={() => void act(() => call('jobs:setStatus', { id: open.id, status: 'cancelled' })).then(refresh)}>{tr('إلغاء', 'Cancel')}</Btn>}
      </footer></Modal>}
  </section>;
}

/** Retainers: a monthly fee with an hours allowance; bill a month at a time. */
export function RetainersPage() {
  const { tr, money, lang } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('retainers:list'), []);
  const customers = useCall<Row[]>('contacts:list', { kind: 'customer' });
  const items = useCall<Row[]>('items:list', {});
  const [f, setF] = useState({ contactId: '', name: '', feeItemId: '', fee: '', includedHours: '', overageItemId: '', overageRate: '', startDate: today() });
  const [period, setPeriod] = useState(today().slice(0, 7)); const [tl, setTl] = useState({ id: '', date: today(), hours: '' });
  const svc = (items.data ?? []).filter((i) => !i.isStock).map((i) => ({ value: String(i.id), label: lang === 'ar' ? i.nameAr : i.nameEn || i.nameAr }));
  const create = async () => { const r = await act(() => call('retainers:create', { contactId: Number(f.contactId), name: f.name, feeItemId: Number(f.feeItemId), fee: f.fee, includedHours: f.includedHours || undefined, overageItemId: f.overageItemId ? Number(f.overageItemId) : undefined, overageRate: f.overageRate || undefined, startDate: f.startDate }), tr('تم الحفظ', 'Saved')); if (r) list.reload(); };
  return <section><h2>{tr('الاشتراكات الشهرية', 'Retainers')}</h2>
    <Loading loading={list.loading || customers.loading || items.loading} error={list.error ?? customers.error ?? items.error}>
      <div className="filters"><TextInput label={tr('الشهر', 'Period')} value={period} onChange={setPeriod} ltr /></div>
      <Table rows={list.data ?? []} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'name', label: tr('الاسم', 'Name') }, { key: 'f', label: tr('الرسم', 'Fee'), num: true, render: (r) => money(r.feeMinor) }, { key: 'i', label: tr('ساعات مشمولة', 'Included h'), num: true, render: (r) => toDecimalString(r.includedHoursMilli, 2) },
        { key: 'last', label: tr('آخر فوترة', 'Last billed'), render: (r) => r.bills[0]?.period ?? '—' },
        { key: 'a', label: '', render: (r) => <span className="actions"><Btn kind="primary" onClick={() => void act(() => call('retainers:bill', { id: r.id, period, date: today() }), tr('أُنشئت مسودة فاتورة', 'Draft invoice created')).then(() => list.reload())}>{tr('فوترة الشهر', 'Bill month')}</Btn>
          <Btn kind="ghost" onClick={() => void act(() => call('retainers:setActive', { id: r.id, active: !r.isActive })).then(() => list.reload())}>{r.isActive ? tr('إيقاف', 'Pause') : tr('تفعيل', 'Resume')}</Btn></span> }]} />
      <h3>{tr('تسجيل وقت على اشتراك', 'Log time on a retainer')}</h3>
      <div className="filters"><SelectInput label={tr('الاشتراك', 'Retainer')} value={tl.id} onChange={(v) => setTl({ ...tl, id: v })} empty="—" options={(list.data ?? []).map((r) => ({ value: String(r.id), label: `${r.number} ${r.name}` }))} />
        <TextInput label={tr('التاريخ', 'Date')} type="date" value={tl.date} onChange={(v) => setTl({ ...tl, date: v })} /><TextInput label={tr('ساعات', 'Hours')} value={tl.hours} onChange={(v) => setTl({ ...tl, hours: v })} ltr />
        <Btn onClick={() => void act(() => call('jobs:logTime', { retainerId: Number(tl.id), date: tl.date, hours: tl.hours }), tr('تم', 'Logged')).then(() => setTl({ ...tl, hours: '' }))}>{tr('تسجيل', 'Log')}</Btn></div>
      <h3>{tr('اشتراك جديد', 'New retainer')}</h3>
      <div className="filters"><SelectInput label={tr('العميل', 'Customer')} value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} empty="—" options={(customers.data ?? []).map((c) => ({ value: String(c.id), label: lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr }))} />
        <TextInput label={tr('الاسم', 'Name')} value={f.name} onChange={(v) => setF({ ...f, name: v })} /><SelectInput label={tr('صنف الرسم', 'Fee item')} value={f.feeItemId} onChange={(v) => setF({ ...f, feeItemId: v })} empty="—" options={svc} /><TextInput label={tr('الرسم الشهري', 'Monthly fee')} value={f.fee} onChange={(v) => setF({ ...f, fee: v })} ltr />
        <TextInput label={tr('ساعات مشمولة', 'Included hours')} value={f.includedHours} onChange={(v) => setF({ ...f, includedHours: v })} ltr /><SelectInput label={tr('صنف الزيادة', 'Overage item')} value={f.overageItemId} onChange={(v) => setF({ ...f, overageItemId: v })} empty="—" options={svc} />
        <TextInput label={tr('سعر ساعة الزيادة', 'Overage rate')} value={f.overageRate} onChange={(v) => setF({ ...f, overageRate: v })} ltr /><TextInput label={tr('البداية', 'Start')} type="date" value={f.startDate} onChange={(v) => setF({ ...f, startDate: v })} />
        <Btn kind="primary" onClick={() => void create()}>{tr('إنشاء', 'Create')}</Btn></div>
    </Loading>
  </section>;
}
