import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useCall, useLoad, type Row } from '../ui';

interface DocLine { itemId: string; qty: string; amount: string; batchNo: string; expiry: string; serials: string; binId: string }
const emptyLine: DocLine = { itemId: '', qty: '1', amount: '', batchNo: '', expiry: '', serials: '', binId: '' };
const lotOf = (l: DocLine) => { const lot: Row = {}; if (l.batchNo) lot.batchNo = l.batchNo; if (l.expiry) lot.expiry = l.expiry; if (l.serials.trim()) lot.serialNos = l.serials.split(/[,\s]+/).filter(Boolean); if (l.binId) lot.binId = Number(l.binId); return Object.keys(lot).length ? lot : undefined; };

/** Warehouse: tracked stock (batches, expiry, serials), bins, goods receipts, delivery notes, stocktake sheets and in-transit transfers. */
export function WarehousePage() {
  const { tr, money, lang } = useApp(); const act = useAct();
  const [tab, setTab] = useState('stock');
  const whs = useCall<Row[]>('warehouses:list'); const items = useCall<Row[]>('items:list', {}); const contacts = useCall<Row[]>('contacts:list', {});
  const layers = useLoad<Row[]>(() => call('warehouse:layers', { withinDays: undefined }), []);
  const bins = useLoad<Row[]>(() => call('warehouse:bins', {}), []);
  const grns = useLoad<Row[]>(() => call('warehouse:grnList'), []); const dns = useLoad<Row[]>(() => call('warehouse:dnList'), []);
  const cnts = useLoad<Row[]>(() => call('warehouse:stocktakes'), []); const trs = useLoad<Row[]>(() => call('warehouse:transfers', {}), []);
  const name = (r: Row) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr);
  const wopts = (whs.data ?? []).map((w) => ({ value: String(w.id), label: name(w) }));
  const iopts = (items.data ?? []).filter((i) => i.isStock).map((i) => ({ value: String(i.id), label: `${i.sku} ${name(i)}` }));
  const copts = (kind: string) => (contacts.data ?? []).filter((c) => c.kind === kind || c.kind === 'both').map((c) => ({ value: String(c.id), label: name(c) }));
  const wname = (id: number) => wopts.find((w) => w.value === String(id))?.label ?? String(id);
  const iname = (id: number) => iopts.find((i) => i.value === String(id))?.label ?? String(id);
  const reloadAll = () => { layers.reload(); bins.reload(); grns.reload(); dns.reload(); cnts.reload(); trs.reload(); };
  const run = async (fn: () => Promise<unknown>, ok?: string) => { const r = await act(fn, ok); if (r !== undefined && r !== null) reloadAll(); return r; };

  // item tracking
  const [tk, setTk] = useState({ itemId: '', tracking: 'none', expiry: false, cost: 'avg' });
  // bins
  const [nb, setNb] = useState({ warehouseId: '', code: '', name: '' }); const [pa, setPa] = useState({ itemId: '', warehouseId: '', fromBinId: '', toBinId: '', qty: '' });
  // GRN / DN
  const [doc, setDoc] = useState({ contactId: '', warehouseId: '', date: today(), reference: '' }); const [ln, setLn] = useState<DocLine>(emptyLine); const [lines, setLines] = useState<DocLine[]>([]);
  // stocktake / transfer
  const [st, setSt] = useState({ warehouseId: '', date: today() }); const [open, setOpen] = useState<Row | null>(null);
  const [tf, setTf] = useState({ from: '', to: '', itemId: '', qty: '' });
  const addLine = () => { if (!ln.itemId) return; setLines([...lines, ln]); setLn(emptyLine); };
  const docLines = (kind: 'grn' | 'dn') => lines.map((l) => ({ itemId: Number(l.itemId), qty: l.qty, ...(kind === 'grn' ? { unitCost: l.amount || '0' } : l.amount ? { unitPrice: l.amount } : {}), lot: lotOf(l) }));
  const lineEditor = (kind: 'grn' | 'dn') => <>
    <Table rows={lines.map((l, i) => ({ id: i, ...l }))} cols={[{ key: 'i', label: tr('الصنف', 'Item'), render: (l) => iname(Number(l.itemId)) }, { key: 'qty', label: tr('الكمية', 'Qty'), num: true }, { key: 'amount', label: kind === 'grn' ? tr('التكلفة', 'Cost') : tr('السعر', 'Price'), num: true }, { key: 'batchNo', label: tr('التشغيلة', 'Batch') }, { key: 'expiry', label: tr('الانتهاء', 'Expiry') }]} />
    <div className="filters"><SelectInput label={tr('الصنف', 'Item')} value={ln.itemId} onChange={(v) => setLn({ ...ln, itemId: v })} empty="—" options={iopts} /><TextInput label={tr('الكمية', 'Qty')} value={ln.qty} onChange={(v) => setLn({ ...ln, qty: v })} ltr />
      <TextInput label={kind === 'grn' ? tr('تكلفة الوحدة', 'Unit cost') : tr('سعر الوحدة', 'Unit price')} value={ln.amount} onChange={(v) => setLn({ ...ln, amount: v })} ltr /><TextInput label={tr('التشغيلة', 'Batch')} value={ln.batchNo} onChange={(v) => setLn({ ...ln, batchNo: v })} ltr />
      <TextInput label={tr('الانتهاء', 'Expiry')} type="date" value={ln.expiry} onChange={(v) => setLn({ ...ln, expiry: v })} /><TextInput label={tr('أرقام تسلسلية', 'Serials')} value={ln.serials} onChange={(v) => setLn({ ...ln, serials: v })} ltr />
      <SelectInput label={tr('الرف', 'Bin')} value={ln.binId} onChange={(v) => setLn({ ...ln, binId: v })} empty="—" options={(bins.data ?? []).filter((b) => String(b.warehouseId) === doc.warehouseId).map((b) => ({ value: String(b.id), label: b.code }))} /><Btn onClick={addLine}>{tr('إضافة بند', 'Add line')}</Btn></div></>;
  const docHead = (kind: 'grn' | 'dn') => <div className="filters"><SelectInput label={kind === 'grn' ? tr('المورد', 'Supplier') : tr('العميل', 'Customer')} value={doc.contactId} onChange={(v) => setDoc({ ...doc, contactId: v })} empty="—" options={copts(kind === 'grn' ? 'supplier' : 'customer')} />
    <SelectInput label={tr('المستودع', 'Warehouse')} value={doc.warehouseId} onChange={(v) => setDoc({ ...doc, warehouseId: v })} empty="—" options={wopts} /><TextInput label={tr('التاريخ', 'Date')} type="date" value={doc.date} onChange={(v) => setDoc({ ...doc, date: v })} /><TextInput label={tr('المرجع', 'Reference')} value={doc.reference} onChange={(v) => setDoc({ ...doc, reference: v })} /></div>;
  const createDoc = (kind: 'grn' | 'dn') => run(() => call(kind === 'grn' ? 'warehouse:createGrn' : 'warehouse:createDn', { contactId: Number(doc.contactId), warehouseId: Number(doc.warehouseId), date: doc.date, reference: doc.reference || undefined, lines: docLines(kind) }), tr('تم الحفظ', 'Saved')).then((r) => { if (r) setLines([]); });
  const docTable = (rows: Row[], kind: 'grn' | 'dn') => <Table rows={rows} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'w', label: tr('المستودع', 'Warehouse'), render: (r) => wname(r.warehouseId) }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
    { key: 'a', label: '', render: (r) => <span className="actions">{r.status === 'draft' && <Btn kind="primary" onClick={() => void run(() => call(kind === 'grn' ? 'warehouse:grnAction' : 'warehouse:dnAction', { id: r.id, action: 'post' }), tr('تم الترحيل', 'Posted'))}>{tr('ترحيل', 'Post')}</Btn>}
      {r.status === 'posted' && r.lines.some((l: Row) => l.qtyMilli > l.invoicedQtyMilli) && <Btn onClick={() => void run(() => call(kind === 'grn' ? 'warehouse:grnAction' : 'warehouse:dnAction', { id: r.id, action: 'toInvoice', date: today() }), tr('أُنشئت مسودة فاتورة', 'Draft invoice created'))}>{tr('فاتورة', 'To invoice')}</Btn>}</span> }]} />;

  return <section><h2>{tr('المستودع', 'Warehouse')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'stock', label: tr('التشغيلات والانتهاء', 'Batches & expiry') }, { key: 'bins', label: tr('الرفوف', 'Bins') }, { key: 'grn', label: tr('استلام بضاعة', 'Goods receipts') }, { key: 'dn', label: tr('إذن تسليم', 'Delivery notes') }, { key: 'count', label: tr('الجرد', 'Stocktake') }, { key: 'transit', label: tr('تحويلات بالطريق', 'In transit') }]} />
    <Loading loading={whs.loading || items.loading || contacts.loading} error={whs.error ?? items.error ?? contacts.error}>
      {tab === 'stock' && <>
        <Table rows={layers.data ?? []} cols={[{ key: 'sku', label: 'SKU' }, { key: 'nameAr', label: tr('الصنف', 'Item') }, { key: 'w', label: tr('المستودع', 'Warehouse'), render: (r) => wname(r.warehouseId) }, { key: 'batchNo', label: tr('التشغيلة', 'Batch') }, { key: 'serialNo', label: tr('تسلسلي', 'Serial') },
          { key: 'expiry', label: tr('الانتهاء', 'Expiry'), render: (r) => <span style={{ color: r.expired ? 'var(--danger, #b00020)' : undefined }}>{r.expiry ?? '—'}{r.expired ? ' ⚠' : ''}</span> }, { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (r) => toDecimalString(r.qtyMilli, 3) }, { key: 'v', label: tr('القيمة', 'Value'), num: true, render: (r) => money(r.valueMinor) }]} />
        <h3>{tr('تتبّع صنف', 'Item tracking')}</h3>
        <div className="filters"><SelectInput label={tr('الصنف', 'Item')} value={tk.itemId} onChange={(v) => setTk({ ...tk, itemId: v })} empty="—" options={iopts} />
          <SelectInput label={tr('التتبع', 'Tracking')} value={tk.tracking} onChange={(v) => setTk({ ...tk, tracking: v })} options={[{ value: 'none', label: tr('بدون', 'None') }, { value: 'batch', label: tr('بالتشغيلة', 'Batch') }, { value: 'serial', label: tr('بالرقم التسلسلي', 'Serial') }]} />
          <SelectInput label={tr('طريقة التكلفة', 'Costing')} value={tk.cost} onChange={(v) => setTk({ ...tk, cost: v })} options={[{ value: 'avg', label: tr('متوسط مرجّح', 'Weighted average') }, { value: 'fifo', label: 'FIFO' }]} />
          <label className="check"><input type="checkbox" checked={tk.expiry} onChange={(e) => setTk({ ...tk, expiry: e.target.checked })} /> {tr('تاريخ انتهاء', 'Expiry dates')}</label>
          <Btn kind="primary" onClick={() => void run(() => call('warehouse:configureItem', { itemId: Number(tk.itemId), tracking: tk.tracking, trackExpiry: tk.expiry, costMethod: tk.cost }), tr('تم الحفظ', 'Saved'))}>{tr('حفظ', 'Save')}</Btn></div></>}
      {tab === 'bins' && <>
        <Table rows={bins.data ?? []} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'name', label: tr('الاسم', 'Name') }, { key: 'w', label: tr('المستودع', 'Warehouse'), render: (r) => wname(r.warehouseId) }, { key: 'q', label: tr('إجمالي الكمية', 'Total qty'), num: true, render: (r) => toDecimalString(r.totalQtyMilli, 3) }]} />
        <div className="filters"><SelectInput label={tr('المستودع', 'Warehouse')} value={nb.warehouseId} onChange={(v) => setNb({ ...nb, warehouseId: v })} empty="—" options={wopts} /><TextInput label={tr('الرمز', 'Code')} value={nb.code} onChange={(v) => setNb({ ...nb, code: v })} ltr /><TextInput label={tr('الاسم', 'Name')} value={nb.name} onChange={(v) => setNb({ ...nb, name: v })} />
          <Btn kind="primary" onClick={() => void run(() => call('warehouse:createBin', { warehouseId: Number(nb.warehouseId), code: nb.code, name: nb.name || undefined }), tr('تم', 'Saved'))}>{tr('إضافة رف', 'Add bin')}</Btn></div>
        <h3>{tr('تخزين / نقل بين الرفوف', 'Put-away / move between bins')}</h3>
        <div className="filters"><SelectInput label={tr('الصنف', 'Item')} value={pa.itemId} onChange={(v) => setPa({ ...pa, itemId: v })} empty="—" options={iopts} /><SelectInput label={tr('المستودع', 'Warehouse')} value={pa.warehouseId} onChange={(v) => setPa({ ...pa, warehouseId: v })} empty="—" options={wopts} />
          <SelectInput label={tr('من رف', 'From bin')} value={pa.fromBinId} onChange={(v) => setPa({ ...pa, fromBinId: v })} empty={tr('غير مخصّص', 'Unassigned')} options={(bins.data ?? []).filter((b) => String(b.warehouseId) === pa.warehouseId).map((b) => ({ value: String(b.id), label: b.code }))} />
          <SelectInput label={tr('إلى رف', 'To bin')} value={pa.toBinId} onChange={(v) => setPa({ ...pa, toBinId: v })} empty="—" options={(bins.data ?? []).filter((b) => String(b.warehouseId) === pa.warehouseId).map((b) => ({ value: String(b.id), label: b.code }))} />
          <TextInput label={tr('الكمية', 'Qty')} value={pa.qty} onChange={(v) => setPa({ ...pa, qty: v })} ltr /><Btn onClick={() => void run(() => call('warehouse:putaway', { itemId: Number(pa.itemId), warehouseId: Number(pa.warehouseId), fromBinId: pa.fromBinId ? Number(pa.fromBinId) : undefined, toBinId: Number(pa.toBinId), qty: pa.qty }), tr('تم', 'Done'))}>{tr('تنفيذ', 'Move')}</Btn></div></>}
      {tab === 'grn' && <>{docTable(grns.data ?? [], 'grn')}<h3>{tr('استلام جديد', 'New goods receipt')}</h3>{docHead('grn')}{lineEditor('grn')}<Btn kind="primary" onClick={() => void createDoc('grn')}>{tr('حفظ الاستلام', 'Save receipt')}</Btn></>}
      {tab === 'dn' && <>{docTable(dns.data ?? [], 'dn')}<h3>{tr('إذن تسليم جديد', 'New delivery note')}</h3>{docHead('dn')}{lineEditor('dn')}<Btn kind="primary" onClick={() => void createDoc('dn')}>{tr('حفظ الإذن', 'Save delivery note')}</Btn></>}
      {tab === 'count' && <>
        <Table rows={cnts.data ?? []} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'w', label: tr('المستودع', 'Warehouse'), render: (r) => wname(r.warehouseId) }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }, { key: 'a', label: '', render: (r) => <Btn onClick={() => setOpen(r)}>{tr('فتح', 'Open')}</Btn> }]} />
        <div className="filters"><SelectInput label={tr('المستودع', 'Warehouse')} value={st.warehouseId} onChange={(v) => setSt({ ...st, warehouseId: v })} empty="—" options={wopts} /><TextInput label={tr('التاريخ', 'Date')} type="date" value={st.date} onChange={(v) => setSt({ ...st, date: v })} />
          <Btn kind="primary" onClick={() => void run(() => call<Row>('warehouse:startStocktake', { warehouseId: Number(st.warehouseId), date: st.date }), tr('بدأ الجرد', 'Count started')).then((r) => r && setOpen(r as Row))}>{tr('بدء جرد', 'Start count')}</Btn></div>
        {open && <div><h3>{open.number}</h3>
          <Table rows={open.lines} cols={[{ key: 'sku', label: 'SKU' }, { key: 'nameAr', label: tr('الصنف', 'Item') }, { key: 's', label: tr('الدفتري', 'System'), num: true, render: (l) => toDecimalString(l.systemQtyMilli, 3) },
            { key: 'c', label: tr('المعدود', 'Counted'), render: (l) => open.status === 'counting' ? <input className="mini" style={{ width: 80 }} dir="ltr" inputMode="decimal" defaultValue={l.countedQtyMilli == null ? '' : toDecimalString(l.countedQtyMilli, 3)} onBlur={(e) => void act(() => call<Row>('warehouse:setCount', { id: open.id, itemId: l.itemId, counted: e.target.value.trim() === '' ? null : e.target.value.trim() })).then((r) => r && setOpen(r))} /> : (l.countedQtyMilli == null ? '' : toDecimalString(l.countedQtyMilli, 3)) },
            { key: 'd', label: tr('الفرق', 'Diff'), num: true, render: (l) => (l.diffMilli == null ? '' : toDecimalString(l.diffMilli, 3)) }]} />
          <footer><Btn onClick={() => void act(() => call('warehouse:sheetPdf', { id: open.id, lang, blind: true }))}>{tr('ورقة جرد (أعمى) PDF', 'Blind count sheet PDF')}</Btn>
            {open.status === 'counting' && <Btn kind="primary" onClick={() => void run(() => call<Row>('warehouse:stocktakeAction', { id: open.id, action: 'post' }), tr('رُحّلت التسويات', 'Adjustments posted')).then(() => setOpen(null))}>{tr('ترحيل الفروقات', 'Post variances')}</Btn>}</footer></div>}</>}
      {tab === 'transit' && <>
        <Table rows={trs.data ?? []} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'dispatchDate', label: tr('الإرسال', 'Dispatched') }, { key: 'f', label: tr('من', 'From'), render: (r) => wname(r.fromWarehouseId) }, { key: 't', label: tr('إلى', 'To'), render: (r) => wname(r.toWarehouseId) }, { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
          { key: 'a', label: '', render: (r) => r.status === 'in_transit' ? <Btn kind="primary" onClick={() => void run(() => call('warehouse:receiveTransfer', { id: r.id, date: today() }), tr('تم الاستلام', 'Received'))}>{tr('استلام كامل', 'Receive all')}</Btn> : null }]} />
        <div className="filters"><SelectInput label={tr('من', 'From')} value={tf.from} onChange={(v) => setTf({ ...tf, from: v })} empty="—" options={wopts} /><SelectInput label={tr('إلى', 'To')} value={tf.to} onChange={(v) => setTf({ ...tf, to: v })} empty="—" options={wopts} /><SelectInput label={tr('الصنف', 'Item')} value={tf.itemId} onChange={(v) => setTf({ ...tf, itemId: v })} empty="—" options={iopts} />
          <TextInput label={tr('الكمية', 'Qty')} value={tf.qty} onChange={(v) => setTf({ ...tf, qty: v })} ltr /><Btn kind="primary" onClick={() => void run(() => call('warehouse:dispatch', { fromWarehouseId: Number(tf.from), toWarehouseId: Number(tf.to), date: today(), lines: [{ itemId: Number(tf.itemId), qty: tf.qty }] }), tr('أُرسل', 'Dispatched'))}>{tr('إرسال', 'Dispatch')}</Btn></div></>}
    </Loading>
  </section>;
}
