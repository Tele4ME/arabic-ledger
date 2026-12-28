import { useState } from 'react';
import { call } from '../api';
import { Btn, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Clinic front desk: day agenda, patients, visits and billing. Administrative only — no clinical notes. */
export function ClinicPage() {
  const { tr } = useApp(); const [tab, setTab] = useState('agenda');
  return <section><h2>{tr('العيادة', 'Clinic')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'agenda', label: tr('المواعيد', 'Agenda') }, { key: 'patients', label: tr('المرضى', 'Patients') }, { key: 'visits', label: tr('الزيارات', 'Visits') }, { key: 'setup', label: tr('الأطباء والخدمات', 'Doctors & services') }]} />
    {tab === 'agenda' && <Agenda />}{tab === 'patients' && <Patients />}{tab === 'visits' && <Visits />}{tab === 'setup' && <Setup />}</section>;
}

function Agenda() {
  const { tr } = useApp(); const act = useAct();
  const [date, setDate] = useState(today()); const [doc, setDoc] = useState('');
  const docs = useCall<Row[]>('clinic:doctors', {});
  const list = useLoad<Row[]>(() => call('clinic:agenda', { date, doctorId: doc ? Number(doc) : undefined }), [date, doc]);
  const [f, setF] = useState({ q: '', patientId: '', doctorId: '', time: '09:00', dur: '15', reason: '' }); const [found, setFound] = useState<Row[]>([]);
  return <div>
    <div className="filters"><TextInput label={tr('التاريخ', 'Date')} type="date" value={date} onChange={setDate} />
      <SelectInput label={tr('الطبيب', 'Doctor')} value={doc} onChange={setDoc} empty={tr('الكل', 'All')} options={(docs.data ?? []).map((d) => ({ value: String(d.id), label: d.name_ar }))} /></div>
    <Loading loading={list.loading} error={list.error}>
      <Table rows={list.data ?? []} cols={[{ key: 't', label: tr('الوقت', 'Time'), render: (r) => r.start_at.slice(11) }, { key: 'patient', label: tr('المريض', 'Patient') }, { key: 'doctor', label: tr('الطبيب', 'Doctor') }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
        { key: 'a', label: '', render: (r) => <>{r.status === 'booked' && <Btn kind="primary" onClick={() => void act(() => call('clinic:checkIn', { id: r.id }), tr('تم الاستقبال', 'Checked in')).then(list.reload)}>{tr('وصل', 'Arrived')}</Btn>}
          {r.status === 'booked' && <Btn kind="ghost" onClick={() => void act(() => call('clinic:setAppointmentStatus', { id: r.id, status: 'cancelled' })).then(list.reload)}>{tr('إلغاء', 'Cancel')}</Btn>}</> }]} />
    </Loading>
    <h3>{tr('حجز موعد', 'Book')}</h3>
    <div className="filters"><TextInput label={tr('بحث مريض', 'Find patient')} value={f.q} onChange={(v) => { setF({ ...f, q: v }); if (v.length > 1) void call<Row[]>('clinic:searchPatients', { q: v }).then(setFound); }} />
      <SelectInput label={tr('المريض', 'Patient')} value={f.patientId} onChange={(v) => setF({ ...f, patientId: v })} empty="—" options={found.map((p) => ({ value: String(p.id), label: `${p.file_no} ${p.name_ar}` }))} />
      <SelectInput label={tr('الطبيب', 'Doctor')} value={f.doctorId} onChange={(v) => setF({ ...f, doctorId: v })} empty="—" options={(docs.data ?? []).map((d) => ({ value: String(d.id), label: d.name_ar }))} />
      <TextInput label={tr('الساعة', 'Time')} type="time" value={f.time} onChange={(v) => setF({ ...f, time: v })} /><TextInput label={tr('المدة (د)', 'Min')} value={f.dur} onChange={(v) => setF({ ...f, dur: v })} ltr />
      <Btn kind="primary" disabled={!f.patientId || !f.doctorId} onClick={() => void act(() => call('clinic:book', { patientId: Number(f.patientId), doctorId: Number(f.doctorId), startAt: `${date}T${f.time}`, durationMin: Number(f.dur) || 15, reason: f.reason }), tr('تم الحجز', 'Booked')).then(list.reload)}>{tr('حجز', 'Book')}</Btn></div>
  </div>;
}

function Patients() {
  const { tr, money } = useApp(); const act = useAct();
  const [q, setQ] = useState(''); const res = useLoad<Row[]>(() => call('clinic:searchPatients', { q }), [q]);
  const [file, setFile] = useState<Row | null>(null); const [n, setN] = useState({ nameAr: '', phone: '', nationalId: '' });
  return <div>
    <div className="filters"><TextInput label={tr('بحث', 'Search')} value={q} onChange={setQ} /></div>
    <Loading loading={res.loading} error={res.error}><Table rows={res.data ?? []} onRow={(r) => void call<Row>('clinic:file', { id: r.id }).then(setFile)} cols={[{ key: 'file_no', label: tr('رقم الملف', 'File') }, { key: 'name_ar', label: tr('الاسم', 'Name') }, { key: 'phone', label: tr('الهاتف', 'Phone') }]} /></Loading>
    <div className="filters"><TextInput label={tr('الاسم', 'Name')} value={n.nameAr} onChange={(v) => setN({ ...n, nameAr: v })} /><TextInput label={tr('الهاتف', 'Phone')} value={n.phone} onChange={(v) => setN({ ...n, phone: v })} ltr /><TextInput label={tr('رقم الهوية', 'ID no.')} value={n.nationalId} onChange={(v) => setN({ ...n, nationalId: v })} ltr />
      <Btn kind="primary" onClick={() => void act(() => call('clinic:createPatient', { nameAr: n.nameAr, phone: n.phone || undefined, nationalId: n.nationalId || undefined }), tr('أُنشئ الملف', 'File created')).then(() => { setN({ nameAr: '', phone: '', nationalId: '' }); res.reload(); })}>{tr('مريض جديد', 'New patient')}</Btn></div>
    {file && <Modal title={`${file.patient.file_no} — ${file.patient.name_ar}`} onClose={() => setFile(null)}>
      <p>{tr('المستحق على الملف', 'Balance due')}: <b>{money(file.balanceMinor)}</b></p>
      <Table rows={file.visits} cols={[{ key: 'number', label: tr('الزيارة', 'Visit') }, { key: 'visit_date', label: tr('التاريخ', 'Date') }, { key: 'doctor', label: tr('الطبيب', 'Doctor') }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} /></Modal>}
  </div>;
}

function Visits() {
  const { tr, money } = useApp(); const act = useAct();
  const list = useLoad<Row[]>(() => call('clinic:visits', {}), []); const svcs = useCall<Row[]>('clinic:services', {});
  const [v, setV] = useState<Row | null>(null); const [item, setItem] = useState('');
  const open = async (id: string) => setV(await call<Row>('clinic:visit', { id }));
  const run = (fn: () => Promise<unknown>, ok?: string) => act(fn, ok).then(async () => { list.reload(); if (v) await open(v.id); });
  return <Loading loading={list.loading || svcs.loading} error={list.error ?? svcs.error}>
    <Table rows={list.data ?? []} onRow={(r) => void open(r.id)} cols={[{ key: 'number', label: tr('الزيارة', 'Visit') }, { key: 'visit_date', label: tr('التاريخ', 'Date') }, { key: 'patient', label: tr('المريض', 'Patient') }, { key: 'doctor', label: tr('الطبيب', 'Doctor') }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} />
    {v && <Modal wide title={`${v.number} — ${v.patient}`} onClose={() => setV(null)}>
      <Table rows={v.lines} cols={[{ key: 'description', label: tr('الخدمة', 'Service') }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (l) => l.qty_milli / 1000 }, { key: 'p', label: tr('السعر', 'Price'), num: true, render: (l) => money(l.unit_price_minor) }, { key: 'd', label: '%', num: true, render: (l) => l.discount_bp / 100 },
        { key: 'x', label: '', render: (l) => (v.status === 'open' ? <Btn kind="ghost" onClick={() => void run(() => call('clinic:removeLine', { visitId: v.id, lineId: l.id }))}>✕</Btn> : null) }]} />
      <p><b>{tr('الإجمالي قبل الضريبة', 'Subtotal')}: {money(v.subtotalMinor)}</b></p>
      {v.status === 'open' && <div className="filters"><SelectInput label={tr('خدمة', 'Service')} value={item} onChange={setItem} empty="—" options={(svcs.data ?? []).map((s) => ({ value: String(s.item_id), label: `${s.name_ar} — ${money(s.sale_price_minor)}` }))} />
        <Btn disabled={!item} onClick={() => void run(() => call('clinic:addService', { visitId: v.id, itemId: Number(item) }))}>{tr('إضافة', 'Add')}</Btn><Btn kind="primary" onClick={() => void run(() => call('clinic:completeVisit', { visitId: v.id }))}>{tr('إنهاء الزيارة', 'Complete')}</Btn></div>}
      {v.status === 'completed' && <Btn kind="primary" onClick={() => void run(() => call('clinic:invoiceVisit', { visitId: v.id, issue: true }), tr('صدرت الفاتورة', 'Invoice issued'))}>{tr('إصدار الفاتورة', 'Issue invoice')}</Btn>}
    </Modal>}
  </Loading>;
}

function Setup() {
  const { tr, money } = useApp(); const act = useAct();
  const docs = useLoad<Row[]>(() => call('clinic:doctors', {}), []); const svcs = useLoad<Row[]>(() => call('clinic:services', {}), []); const items = useCall<Row[]>('items:list', {});
  const [d, setD] = useState({ nameAr: '', specialty: '' }); const [s, setS] = useState({ itemId: '', category: 'consultation', dur: '15' });
  return <Loading loading={docs.loading || svcs.loading || items.loading} error={docs.error ?? svcs.error ?? items.error}>
    <Table rows={docs.data ?? []} cols={[{ key: 'name_ar', label: tr('الطبيب', 'Doctor') }, { key: 'specialty', label: tr('التخصص', 'Specialty') }]} />
    <div className="filters"><TextInput label={tr('الاسم', 'Name')} value={d.nameAr} onChange={(v) => setD({ ...d, nameAr: v })} /><TextInput label={tr('التخصص', 'Specialty')} value={d.specialty} onChange={(v) => setD({ ...d, specialty: v })} />
      <Btn kind="primary" onClick={() => void act(() => call('clinic:saveDoctor', d)).then(() => { setD({ nameAr: '', specialty: '' }); docs.reload(); })}>{tr('إضافة طبيب', 'Add doctor')}</Btn></div>
    <Table rows={svcs.data ?? []} cols={[{ key: 'name_ar', label: tr('الخدمة', 'Service') }, { key: 'category', label: tr('الفئة', 'Category') }, { key: 'p', label: tr('السعر', 'Price'), num: true, render: (r) => money(r.sale_price_minor) }]} />
    <div className="filters"><SelectInput label={tr('صنف', 'Item')} value={s.itemId} onChange={(v) => setS({ ...s, itemId: v })} empty="—" options={(items.data ?? []).filter((i) => !i.isStock).map((i) => ({ value: String(i.id), label: i.nameAr }))} />
      <SelectInput label={tr('الفئة', 'Category')} value={s.category} onChange={(v) => setS({ ...s, category: v })} options={[{ value: 'consultation', label: tr('كشف', 'Consultation') }, { value: 'procedure', label: tr('إجراء', 'Procedure') }, { value: 'pharmacy', label: tr('صيدلية', 'Pharmacy') }]} />
      <Btn kind="primary" disabled={!s.itemId} onClick={() => void act(() => call('clinic:saveService', { itemId: Number(s.itemId), category: s.category, durationMin: Number(s.dur) || 15 })).then(svcs.reload)}>{tr('اعتماد كخدمة', 'Register service')}</Btn></div>
  </Loading>;
}
