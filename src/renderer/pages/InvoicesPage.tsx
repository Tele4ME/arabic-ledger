import { hasCap } from '../../shared/access';
import { useEffect, useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';
import { InvoiceForm, type FormKind } from './InvoiceForm';

export function InvoicesPage({ side }: { side: 'sales' | 'purchase' }) {
  const { tr, money, user } = useApp();
  const writeRole = hasCap(user, side === 'sales' ? 'sales.write' : 'purchasing.write');
  const [sub, setSub] = useState<'inv' | 'ret'>('inv');
  const kind = (sub === 'inv' ? side : `${side}_return`) as FormKind;
  const [f, setF] = useState({ status: '', search: '', outstanding: false });
  const { data, error, loading, reload } = useLoad<{ rows: Row[] }>(() => call('invoices:list', { kind, status: f.status || undefined, search: f.search || undefined, outstandingOnly: f.outstanding || undefined, limit: 200 }), [kind, JSON.stringify(f)]);
  const [form, setForm] = useState<{ existing?: Row; related?: Row } | null>(null);
  const [view, setView] = useState<number | null>(null);
  return <section>
    <div className="bar"><h2>{side === 'sales' ? tr('فواتير المبيعات', 'Sales invoices') : tr('فواتير المشتريات', 'Purchase invoices')}</h2><span className="grow" />
      {writeRole && <Btn kind="primary" onClick={() => setForm({})}>＋ {sub === 'inv' ? tr('فاتورة جديدة', 'New invoice') : side === 'sales' ? tr('إشعار دائن', 'New credit note') : tr('إشعار مدين', 'New debit note')}</Btn>}</div>
    <Tabs active={sub} onChange={(k) => setSub(k as 'inv' | 'ret')} tabs={[{ key: 'inv', label: side === 'sales' ? tr('الفواتير', 'Invoices') : tr('الفواتير', 'Bills') }, { key: 'ret', label: side === 'sales' ? tr('إشعارات دائنة', 'Credit notes') : tr('إشعارات مدينة', 'Debit notes') }]} />
    <div className="filters">
      <SelectInput label={tr('الحالة', 'Status')} value={f.status} onChange={(v) => setF({ ...f, status: v })} empty={tr('الكل', 'All')} options={['draft', 'issued', 'void'].map((s) => ({ value: s, label: s === 'draft' ? tr('مسودة', 'Draft') : s === 'issued' ? tr('صادرة', 'Issued') : tr('ملغاة', 'Void') }))} />
      <TextInput label={tr('بحث', 'Search')} value={f.search} onChange={(v) => setF({ ...f, search: v })} />
      {sub === 'inv' && <label className="field"><span>{tr('غير مسددة فقط', 'Unpaid only')}</span><input type="checkbox" checked={f.outstanding} onChange={(e) => setF({ ...f, outstanding: e.target.checked })} /></label>}</div>
    <Loading loading={loading} error={error}>
      <Table rows={data?.rows ?? []} onRow={(r) => setView(r.id)} rowClass={(r) => (r.status === 'void' ? 'inactive' : '')} cols={[
        { key: 'number', label: tr('الرقم', 'No.') }, { key: 'issueDate', label: tr('التاريخ', 'Date') }, { key: 'contactName', label: side === 'sales' ? tr('العميل', 'Customer') : tr('المورد', 'Supplier') },
        { key: 'totalMinor', label: tr('الإجمالي', 'Total'), num: true, render: (r) => `${money(r.totalMinor)} ${r.currency}` },
        ...(sub === 'inv' ? [{ key: 'o', label: tr('المتبقي', 'Outstanding'), num: true, render: (r: Row) => (r.outstandingMinor ? money(r.outstandingMinor) : '') }, { key: 'dueDate', label: tr('الاستحقاق', 'Due') }] : []),
        { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} />
    </Loading>
    {view !== null && <InvoiceDetail id={view} writeRole={writeRole} onClose={() => setView(null)} onChanged={reload}
      onEdit={(inv) => { setView(null); setForm({ existing: inv }); }} onCredit={(inv) => { setView(null); setSub('ret'); setForm({ related: inv }); }} />}
    {form && <InvoiceForm kind={form.existing ? (form.existing.kind as FormKind) : form.related ? (`${side}_return` as FormKind) : kind} existing={form.existing} related={form.related} onClose={() => setForm(null)} onSaved={(r) => { setForm(null); reload(); setView(r.id); }} />}
  </section>;
}

function QrImg({ data }: { data: string }) {
  const [src, setSrc] = useState('');
  useEffect(() => { let alive = true; import('qrcode').then((Q) => Q.toDataURL(data, { margin: 1, width: 140 })).then((u) => alive && setSrc(u)).catch(() => undefined); return () => { alive = false; }; }, [data]);
  return src ? <img src={src} alt="QR" width={110} height={110} /> : <code className="small" dir="ltr">{data.slice(0, 32)}…</code>;
}

function InvoiceDetail({ id, writeRole, onClose, onChanged, onEdit, onCredit }: { id: number; writeRole: boolean; onClose: () => void; onChanged: () => void; onEdit: (i: Row) => void; onCredit: (i: Row) => void }) {
  const { tr, money, base, notify } = useApp(); const act = useAct();
  const { data: inv, error, loading, reload } = useLoad<Row>(() => call('invoices:get', { id }), [id]);
  const [pay, setPay] = useState<{ amount: string; method: string; date: string } | null>(null);
  const mu = inv && inv.currency !== base.code ? 2 : base.minorUnits;
  const done = (r: unknown) => { if (r !== undefined) { reload(); onChanged(); } };
  const isSales = inv?.kind === 'sales' || inv?.kind === 'sales_return';
  return <Modal wide title={inv ? `${inv.number} — ${inv.contactName}` : '…'} onClose={onClose}>
    <Loading loading={loading} error={error}>{inv && <div className="printable">
      <p><Status v={inv.status} /> · {inv.issueDate} {inv.dueDate && <>· {tr('الاستحقاق', 'due')} {inv.dueDate}</>} · {inv.currency}{inv.currency !== base.code && ` @ ${inv.fxRateE8 / 1e8}`}</p>
      <Table rows={inv.lines} cols={[{ key: 'description', label: tr('الوصف', 'Description') }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (l) => l.qtyMilli / 1000 },
        { key: 'p', label: tr('السعر', 'Price'), num: true, render: (l) => money(l.unitPriceMinor, mu) }, { key: 'd', label: tr('خصم', 'Disc'), num: true, render: (l) => (l.discountBp ? `${l.discountBp / 100}%` : '') },
        { key: 'v', label: tr('ضريبة', 'VAT'), num: true, render: (l) => money(l.vatMinor, mu) }, { key: 't', label: tr('الإجمالي', 'Total'), num: true, render: (l) => money(l.totalMinor, mu) }]}
        foot={<><tr><td colSpan={5}>{tr('قبل الضريبة', 'Subtotal')}</td><td className="num">{money(inv.subtotalMinor, mu)}</td></tr><tr><td colSpan={5}>{tr('الضريبة', 'VAT')}</td><td className="num">{money(inv.vatMinor, mu)}</td></tr>
          <tr><td colSpan={5}><strong>{tr('الإجمالي', 'Total')}</strong></td><td className="num"><strong>{money(inv.totalMinor, mu)}</strong></td></tr></>} />
      {inv.status === 'issued' && (inv.kind === 'sales' || inv.kind === 'purchase') && <p>{tr('المسدد', 'Paid')} {money(inv.paidMinor, mu)} · {tr('إشعارات', 'Credited')} {money(inv.creditedMinor, mu)} · <strong>{tr('المتبقي', 'Outstanding')} {money(inv.outstandingMinor, mu)}</strong></p>}
      {inv.qrBase64 && <div className="qr"><QrImg data={inv.qrBase64} /><span className="muted small">{tr('رمز QR (المرحلة الأولى)', 'ZATCA phase-1 QR')}</span></div>}
      {inv.notes && <p className="muted">{inv.notes}</p>}
    </div>}</Loading>
    {inv && writeRole && <footer>
      <Btn onClick={() => window.print()}>{tr('طباعة', 'Print')}</Btn>
      {inv.status !== 'draft' && <Btn onClick={() => void act(async () => { const r = await call<{ saved: string | null }>('export:invoicePdf', { id, lang: document.documentElement.lang === 'en' ? 'en' : 'ar' }); if (r.saved) notify(r.saved); })}>PDF</Btn>}
      {inv.status === 'draft' && <><Btn kind="danger" onClick={async () => { if (confirm(tr('حذف المسودة؟', 'Delete draft?'))) { const r = await act(() => call('invoices:deleteDraft', { id }), tr('تم الحذف', 'Deleted')); if (r !== undefined) { onChanged(); onClose(); } } }}>{tr('حذف', 'Delete')}</Btn>
        <Btn onClick={() => onEdit(inv)}>{tr('تعديل', 'Edit')}</Btn><Btn kind="primary" onClick={async () => done(await act(() => call('invoices:issue', { id }), tr('تم الإصدار', 'Issued')))}>{tr('إصدار', 'Issue')}</Btn></>}
      {inv.status === 'issued' && <>
        <Btn kind="danger" onClick={async () => { if (confirm(tr('إلغاء الفاتورة وعكس قيودها؟', 'Void this invoice and reverse its entries?'))) done(await act(() => call('invoices:void', { id }), tr('تم الإلغاء', 'Voided'))); }}>{tr('إلغاء', 'Void')}</Btn>
        {(inv.kind === 'sales' || inv.kind === 'purchase') && <Btn onClick={() => onCredit(inv)}>{isSales ? tr('إشعار دائن', 'Credit note') : tr('إشعار مدين', 'Debit note')}</Btn>}
        {inv.outstandingMinor > 0 && <Btn kind="primary" onClick={() => setPay({ amount: toDecimalString(inv.outstandingMinor, mu), method: 'bank', date: today() })}>{isSales ? tr('تسجيل قبض', 'Receive payment') : tr('تسجيل دفع', 'Pay')}</Btn>}</>}
    </footer>}
    {pay && inv && <div className="inline-form"><div className="grid">
      <TextInput label={tr('المبلغ', 'Amount')} value={pay.amount} onChange={(v) => setPay({ ...pay, amount: v })} ltr />
      <SelectInput label={tr('الطريقة', 'Method')} value={pay.method} onChange={(v) => setPay({ ...pay, method: v })} options={['cash', 'bank', 'card', 'cheque'].map((m) => ({ value: m, label: m }))} />
      <TextInput label={tr('التاريخ', 'Date')} type="date" value={pay.date} onChange={(v) => setPay({ ...pay, date: v })} /></div>
      <Btn kind="primary" onClick={async () => done(await act(async () => { const r = await call('payments:record', { kind: isSales ? 'receipt' : 'payment', contactId: inv.contactId, date: pay.date, method: pay.method, currency: inv.currency !== base.code ? inv.currency : undefined, amount: pay.amount, allocations: [{ invoiceId: id, amount: pay.amount }] }); setPay(null); return r; }, tr('تم تسجيل الدفعة', 'Payment recorded')))}>{tr('حفظ الدفعة', 'Save payment')}</Btn></div>}
  </Modal>;
}
