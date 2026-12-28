import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, Table, Tabs, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

/** Price lists: lists, per-item prices with quantity tiers, and the customers tied to a list. */
export function PricingPage() {
  const { tr, money, base, lang } = useApp(); const act = useAct();
  const lists = useLoad<Row[]>(() => call('pricing:list'), []);
  const items = useCall<Row[]>('items:list', {});
  const customers = useCall<Row[]>('contacts:list', { kind: 'customer' });
  const [open, setOpen] = useState<Row | null>(null);
  const [nl, setNl] = useState({ code: '', nameAr: '', nameEn: '' });
  const [pr, setPr] = useState({ itemId: '', price: '', minQty: '' });
  const [assign, setAssign] = useState({ contactId: '' });
  const load = async (id: number) => setOpen(await call<Row>('pricing:get', { id }));
  const create = async () => { const r = await act(() => call<Row>('pricing:create', { code: nl.code, nameAr: nl.nameAr, nameEn: nl.nameEn || undefined }), tr('تم الحفظ', 'Saved')); if (r) { setNl({ code: '', nameAr: '', nameEn: '' }); lists.reload(); } };
  const setPrice = async () => { if (!open) return; const r = await act(() => call('pricing:setPrice', { listId: open.id, itemId: Number(pr.itemId), price: pr.price, minQty: pr.minQty || undefined }), tr('تم الحفظ', 'Saved')); if (r !== undefined) { await load(open.id); setPr({ itemId: '', price: '', minQty: '' }); lists.reload(); } };
  return <section><h2>{tr('قوائم الأسعار', 'Price lists')}</h2>
    <p className="muted">{tr('اربط عميلاً بقائمة فيُسعَّر تلقائياً بها في الفواتير وعروض الأسعار. السعر الذي تكتبه يدوياً يتقدّم دائماً.', 'Tie a customer to a list and invoices and quotations are priced from it automatically. A price you type always wins.')}</p>
    <Loading loading={lists.loading} error={lists.error}>
      <Table rows={lists.data ?? []} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'nameAr', label: tr('الاسم', 'Name') }, { key: 'itemCount', label: tr('الأصناف', 'Items'), num: true }, { key: 'customerCount', label: tr('العملاء', 'Customers'), num: true },
        { key: 'a', label: '', render: (r) => <><Btn onClick={() => void load(r.id)}>{tr('فتح', 'Open')}</Btn> <Btn kind="ghost" onClick={() => void act(() => call('pricing:setActive', { id: r.id, active: !r.isActive })).then(() => lists.reload())}>{r.isActive ? tr('إيقاف', 'Disable') : tr('تفعيل', 'Enable')}</Btn></> }]} />
      <div className="filters"><TextInput label={tr('الرمز', 'Code')} value={nl.code} onChange={(v) => setNl({ ...nl, code: v })} ltr /><TextInput label={tr('الاسم بالعربية', 'Arabic name')} value={nl.nameAr} onChange={(v) => setNl({ ...nl, nameAr: v })} /><Btn kind="primary" onClick={() => void create()}>{tr('إضافة قائمة', 'Add list')}</Btn></div>
    </Loading>
    {open && <Modal wide title={`${open.code} — ${open.nameAr}`} onClose={() => setOpen(null)}>
      <Table rows={open.items} cols={[{ key: 'sku', label: 'SKU' }, { key: 'nameAr', label: tr('الصنف', 'Item') }, { key: 'minQtyMilli', label: tr('من كمية', 'From qty'), num: true, render: (r) => r.minQtyMilli / 1000 }, { key: 'priceMinor', label: tr('السعر', 'Price'), num: true, render: (r) => money(r.priceMinor) },
        { key: 'x', label: '', render: (r) => <Btn kind="ghost" onClick={() => void act(() => call('pricing:removePrice', { listId: open.id, itemId: r.itemId, minQty: toDecimalString(r.minQtyMilli, 3) })).then(() => load(open.id))}>✕</Btn> }]} />
      <div className="filters"><SelectInput label={tr('الصنف', 'Item')} value={pr.itemId} onChange={(v) => setPr({ ...pr, itemId: v })} empty="—" options={(items.data ?? []).map((i) => ({ value: String(i.id), label: `${i.sku} · ${i.nameAr}` }))} />
        <TextInput label={`${tr('السعر', 'Price')} (${base.code})`} value={pr.price} onChange={(v) => setPr({ ...pr, price: v })} ltr /><TextInput label={tr('من كمية (اختياري)', 'From quantity (optional)')} value={pr.minQty} onChange={(v) => setPr({ ...pr, minQty: v })} ltr />
        <Btn kind="primary" onClick={() => void setPrice()}>{tr('حفظ السعر', 'Save price')}</Btn></div>
      <div className="filters"><SelectInput label={tr('ربط عميل بهذه القائمة', 'Tie a customer to this list')} value={assign.contactId} onChange={(v) => setAssign({ contactId: v })} empty="—" options={(customers.data ?? []).map((c) => ({ value: String(c.id), label: lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr }))} />
        <Btn onClick={() => void act(() => call('pricing:setContactList', { contactId: Number(assign.contactId), listId: open.id }), tr('تم الربط', 'Linked')).then(() => lists.reload())}>{tr('ربط', 'Link')}</Btn>
        <Btn kind="ghost" onClick={() => void act(() => call('pricing:setContactList', { contactId: Number(assign.contactId), listId: null }), tr('تم الفك', 'Unlinked')).then(() => lists.reload())}>{tr('فك الربط', 'Unlink')}</Btn></div>
    </Modal>}
  </section>;
}

const FREQ: [string, string, string][] = [['weekly', 'أسبوعي', 'Weekly'], ['monthly', 'شهري', 'Monthly'], ['quarterly', 'ربع سنوي', 'Quarterly'], ['yearly', 'سنوي', 'Yearly']];
/** Recurring invoices: a template per customer/supplier; due occurrences become drafts (or issued invoices) on demand and when the app starts. */
export function RecurringInvoicesPage() {
  const { tr, lang } = useApp(); const act = useAct();
  const [tab, setTab] = useState('sales');
  const list = useLoad<Row[]>(() => call('recurringInvoices:list'), []);
  const contacts = useCall<Row[]>('contacts:list', {});
  const items = useCall<Row[]>('items:list', {});
  const [f, setF] = useState({ name: '', contactId: '', frequency: 'monthly', startDate: today(), endDate: '', autoIssue: false, itemId: '', qty: '1', unitPrice: '', description: '' });
  const [result, setResult] = useState('');
  const cname = (id: number) => { const c = (contacts.data ?? []).find((x) => x.id === id); return c ? (lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr) : String(id); };
  const create = async () => {
    const r = await act(() => call('recurringInvoices:create', { name: f.name, kind: tab, contactId: Number(f.contactId), frequency: f.frequency, startDate: f.startDate, endDate: f.endDate || undefined, autoIssue: f.autoIssue,
      lines: [{ itemId: f.itemId ? Number(f.itemId) : undefined, description: f.description || undefined, qty: f.qty, unitPrice: f.unitPrice || undefined }] }), tr('تم الحفظ', 'Saved'));
    if (r) { list.reload(); setF({ ...f, name: '', description: '' }); }
  };
  const run = async () => { const r = await act(() => call<{ created: Row[]; warnings: string[] }>('recurringInvoices:runDue', { asOf: today() })); if (r) { setResult(tr(`أُنشئ ${r.created.length} مستند`, `${r.created.length} document(s) created`) + (r.warnings.length ? ` · ${r.warnings.join(' | ')}` : '')); list.reload(); } };
  const rows = (list.data ?? []).filter((r) => r.kind === tab);
  return <section><h2>{tr('الفواتير المتكررة', 'Recurring invoices')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'sales', label: tr('مبيعات', 'Sales') }, { key: 'purchase', label: tr('مشتريات', 'Purchases') }]} />
    <Loading loading={list.loading || contacts.loading || items.loading} error={list.error ?? contacts.error ?? items.error}>
      <p><Btn kind="primary" onClick={() => void run()}>{tr('إنشاء المستحق الآن', 'Generate what is due now')}</Btn> <span className="muted">{result}</span></p>
      <Table rows={rows} cols={[{ key: 'name', label: tr('الاسم', 'Name') }, { key: 'c', label: tr('الجهة', 'Contact'), render: (r) => cname(r.contactId) }, { key: 'frequency', label: tr('التكرار', 'Every'), render: (r) => FREQ.find((x) => x[0] === r.frequency)?.[lang === 'ar' ? 1 : 2] },
        { key: 'nextDate', label: tr('القادم', 'Next') }, { key: 'autoIssue', label: tr('إصدار تلقائي', 'Auto-issue'), render: (r) => (r.autoIssue ? '✓' : '') }, { key: 'isActive', label: tr('الحالة', 'Status'), render: (r) => (r.isActive ? tr('فعّال', 'Active') : tr('متوقف', 'Paused')) },
        { key: 'a', label: '', render: (r) => <><Btn kind="ghost" onClick={() => void act(() => call('recurringInvoices:setActive', { id: r.id, active: !r.isActive })).then(() => list.reload())}>{r.isActive ? tr('إيقاف', 'Pause') : tr('استئناف', 'Resume')}</Btn> <Btn kind="ghost" onClick={() => void act(() => call('recurringInvoices:remove', { id: r.id })).then(() => list.reload())}>✕</Btn></> }]} />
      <h3>{tr('قالب جديد', 'New template')}</h3>
      <div className="grid">
        <TextInput label={tr('الاسم', 'Name')} value={f.name} onChange={(v) => setF({ ...f, name: v })} />
        <SelectInput label={tab === 'sales' ? tr('العميل', 'Customer') : tr('المورد', 'Supplier')} value={f.contactId} onChange={(v) => setF({ ...f, contactId: v })} empty="—" options={(contacts.data ?? []).filter((c) => (tab === 'sales' ? c.kind !== 'supplier' : c.kind !== 'customer')).map((c) => ({ value: String(c.id), label: cname(c.id) }))} />
        <SelectInput label={tr('التكرار', 'Frequency')} value={f.frequency} onChange={(v) => setF({ ...f, frequency: v })} options={FREQ.map((x) => ({ value: x[0], label: x[lang === 'ar' ? 1 : 2] }))} />
        <TextInput label={tr('أول استحقاق', 'First date')} type="date" value={f.startDate} onChange={(v) => setF({ ...f, startDate: v })} />
        <TextInput label={tr('ينتهي في (اختياري)', 'Ends (optional)')} type="date" value={f.endDate} onChange={(v) => setF({ ...f, endDate: v })} />
        <SelectInput label={tr('الصنف', 'Item')} value={f.itemId} onChange={(v) => setF({ ...f, itemId: v })} empty="—" options={(items.data ?? []).map((i) => ({ value: String(i.id), label: `${i.sku} · ${i.nameAr}` }))} />
        <TextInput label={tr('الوصف', 'Description')} value={f.description} onChange={(v) => setF({ ...f, description: v })} />
        <TextInput label={tr('الكمية', 'Qty')} value={f.qty} onChange={(v) => setF({ ...f, qty: v })} ltr />
        <TextInput label={tr('السعر (فارغ = سعر الصنف/القائمة)', 'Price (empty = item/list price)')} value={f.unitPrice} onChange={(v) => setF({ ...f, unitPrice: v })} ltr />
        <label><input type="checkbox" checked={f.autoIssue} onChange={(e) => setF({ ...f, autoIssue: e.target.checked })} /> {tr('إصدار تلقائي (وإلا تُنشأ مسودات للمراجعة)', 'Issue automatically (otherwise drafts to review)')}</label>
      </div>
      <p><Btn kind="primary" onClick={() => void create()}>{tr('حفظ القالب', 'Save template')}</Btn></p>
    </Loading></section>;
}
