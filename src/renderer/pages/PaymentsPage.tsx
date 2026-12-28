import { hasCap } from '../../shared/access';
import { useState } from 'react';
import { call } from '../api';
import { parseMoney, toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';

export function PaymentsPage() {
  const { tr, money, user } = useApp(); const act = useAct();
  const sellSide = hasCap(user, 'sales.read'), buySide = hasCap(user, 'purchasing.read');   // receipts are the sales side, payments the purchasing side
  const [kind, setKind] = useState<'receipt' | 'payment'>(sellSide ? 'receipt' : 'payment');
  const canWrite = hasCap(user, kind === 'receipt' ? 'sales.write' : 'purchasing.write');
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('payments:list', { kind }), [kind]);
  const [form, setForm] = useState(false); const [view, setView] = useState<Row | null>(null);
  return <section>
    <div className="bar"><h2>{tr('القبض والدفع', 'Receipts & payments')}</h2><span className="grow" />{canWrite && <Btn kind="primary" onClick={() => setForm(true)}>＋ {kind === 'receipt' ? tr('سند قبض', 'New receipt') : tr('سند صرف', 'New payment')}</Btn>}</div>
    <Tabs active={kind} onChange={(k) => setKind(k as 'receipt' | 'payment')} tabs={[...(sellSide ? [{ key: 'receipt', label: tr('سندات القبض (عملاء)', 'Receipts (customers)') }] : []), ...(buySide ? [{ key: 'payment', label: tr('سندات الصرف (موردون)', 'Payments (suppliers)') }] : [])]} />
    <Loading loading={loading} error={error}>
      <Table rows={data ?? []} onRow={setView} rowClass={(r) => (r.status === 'void' ? 'inactive' : '')} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'contactName', label: tr('الجهة', 'Contact') }, { key: 'method', label: tr('الطريقة', 'Method') },
        { key: 'a', label: tr('المبلغ', 'Amount'), num: true, render: (r) => `${money(r.amountMinor)} ${r.currency}` }, { key: 'u', label: tr('غير مخصص', 'Unallocated'), num: true, render: (r) => (r.unallocatedMinor ? money(r.unallocatedMinor) : '') },
        { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} />
    </Loading>
    {form && <PaymentForm kind={kind} onClose={() => setForm(false)} onSaved={() => { setForm(false); reload(); }} />}
    {view && <Modal title={`${view.number} — ${view.contactName}`} onClose={() => setView(null)}>
      <p><Status v={view.status} /> · {view.date} · {money(view.amountMinor)} {view.currency}</p>
      <Table rows={view.allocations} cols={[{ key: 'invoiceNumber', label: tr('الفاتورة', 'Invoice') }, { key: 'amountMinor', label: tr('المبلغ', 'Amount'), num: true, render: (a) => money(a.amountMinor) }]} />
      {canWrite && view.status === 'posted' && <footer>
        {view.unallocatedMinor > 0 && view.currency && <span className="muted small">{tr('يمكن تخصيص الرصيد لاحقًا (بالعملة الأساسية)', 'Remaining balance can be allocated later (base currency)')}</span>}
        <Btn kind="danger" onClick={async () => { if (confirm(tr('إلغاء السند وعكس قيده؟', 'Void this payment and reverse its entry?'))) { const r = await act(() => call('payments:void', { id: view.id }), tr('تم الإلغاء', 'Voided')); if (r) { setView(null); reload(); } } }}>{tr('إلغاء السند', 'Void')}</Btn></footer>}
    </Modal>}
  </section>;
}

function PaymentForm({ kind, onClose, onSaved }: { kind: 'receipt' | 'payment'; onClose: () => void; onSaved: () => void }) {
  const { tr, base, money, lang } = useApp(); const act = useAct();
  const contacts = useLoad<Row[]>(() => call('contacts:list', { kind: kind === 'receipt' ? 'customer' : 'supplier' }), []);
  const currencies = useLoad<Row[]>(() => call('fx:currencies'), []);
  const [v, setV] = useState({ contactId: '', date: today(), method: 'bank', amount: '', currency: base.code, fxRate: '', notes: '' });
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  const invs = useLoad<{ rows: Row[] }>(async () => (v.contactId ? call('invoices:list', { kind: kind === 'receipt' ? 'sales' : 'purchase', contactId: Number(v.contactId), status: 'issued', outstandingOnly: true, limit: 200 }) : { rows: [] }), [v.contactId]);
  const mu = (currencies.data ?? []).find((c) => c.code === v.currency)?.minorUnits ?? base.minorUnits;
  const open = (invs.data?.rows ?? []).filter((i) => i.currency === v.currency).sort((a, b) => a.issueDate.localeCompare(b.issueDate));
  const safe = (s: string) => { try { return s ? parseMoney(s, mu) : 0; } catch { return NaN; } };
  const allocated = Object.values(alloc).reduce((s, x) => s + safe(x), 0); const amount = safe(v.amount);
  const auto = () => { let left = amount; const next: Record<string, string> = {}; for (const i of open) { const a = Math.min(left, i.outstandingMinor); if (a > 0) next[i.id] = toDecimalString(a, mu); left -= a; } setAlloc(next); };
  const save = async () => {
    const r = await act(() => call('payments:record', { kind, contactId: Number(v.contactId), date: v.date, method: v.method, amount: v.amount, currency: v.currency !== base.code ? v.currency : undefined, fxRate: v.currency !== base.code && v.fxRate ? v.fxRate : undefined, notes: v.notes || undefined,
      allocations: Object.entries(alloc).filter(([, a]) => a).map(([id, a]) => ({ invoiceId: id, amount: a })) }), tr('تم تسجيل السند', 'Recorded'));
    if (r) onSaved();
  };
  return <Modal wide title={kind === 'receipt' ? tr('سند قبض', 'Receipt') : tr('سند صرف', 'Payment')} onClose={onClose}>
    <Loading loading={contacts.loading || currencies.loading} error={contacts.error ?? currencies.error}>
      <div className="grid">
        <SelectInput label={kind === 'receipt' ? tr('العميل', 'Customer') : tr('المورد', 'Supplier')} value={v.contactId} onChange={(x) => { setV({ ...v, contactId: x }); setAlloc({}); }} empty="—" options={(contacts.data ?? []).map((c) => ({ value: String(c.id), label: lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr }))} />
        <TextInput label={tr('التاريخ', 'Date')} type="date" value={v.date} onChange={(x) => setV({ ...v, date: x })} />
        <SelectInput label={tr('الطريقة', 'Method')} value={v.method} onChange={(x) => setV({ ...v, method: x })} options={['cash', 'bank', 'card', 'cheque'].map((m) => ({ value: m, label: m }))} />
        <SelectInput label={tr('العملة', 'Currency')} value={v.currency} onChange={(x) => { setV({ ...v, currency: x }); setAlloc({}); }} options={(currencies.data ?? []).map((c) => ({ value: c.code, label: c.code }))} />
        {v.currency !== base.code && <TextInput label={tr('سعر الصرف (اختياري)', 'Exchange rate (optional)')} value={v.fxRate} onChange={(x) => setV({ ...v, fxRate: x })} ltr />}
        <TextInput label={tr('المبلغ', 'Amount')} value={v.amount} onChange={(x) => setV({ ...v, amount: x })} ltr />
      </div>
      {v.contactId && <><div className="bar"><h4>{tr('الفواتير المفتوحة', 'Open invoices')}</h4><span className="grow" /><Btn onClick={auto}>{tr('تخصيص تلقائي (الأقدم أولًا)', 'Auto-allocate (oldest first)')}</Btn></div>
        <Table rows={open} empty={tr('لا فواتير مفتوحة بهذه العملة', 'No open invoices in this currency')} cols={[{ key: 'number', label: tr('الفاتورة', 'Invoice') }, { key: 'issueDate', label: tr('التاريخ', 'Date') }, { key: 'o', label: tr('المتبقي', 'Outstanding'), num: true, render: (i) => money(i.outstandingMinor, mu) },
          { key: 'a', label: tr('تخصيص', 'Allocate'), render: (i) => <input dir="ltr" size={10} value={alloc[i.id] ?? ''} onChange={(e) => setAlloc({ ...alloc, [i.id]: e.target.value })} /> }]} />
        <p className={allocated > amount ? 'error' : 'muted'}>{tr('المخصص', 'Allocated')} {money(Number.isNaN(allocated) ? 0 : allocated, mu)} / {money(Number.isNaN(amount) ? 0 : amount, mu)} · {tr('الباقي يبقى دفعة مقدمة', 'the remainder stays as an advance')}</p></>}
      <footer><Btn onClick={onClose}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={() => void save()} disabled={!v.contactId || !(amount > 0) || allocated > amount}>{tr('حفظ', 'Save')}</Btn></footer>
    </Loading></Modal>;
}
