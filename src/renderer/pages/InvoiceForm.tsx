import { useMemo, useState } from 'react';
import { call } from '../api';
import { lineAmounts, parseMoney, toDecimalString } from '../../shared/money';
import { Btn, Loading, Modal, SelectInput, TextInput, today, useAct, useApp, useLoad, type Row, useCall } from '../ui';

interface L { itemId: string; description: string; qty: string; unitPrice: string; discountPct: string; vatPct: string; vatCategory: string; costCenterId: string }
const blank = (vat: string): L => ({ itemId: '', description: '', qty: '1', unitPrice: '', discountPct: '', vatPct: vat, vatCategory: 'standard', costCenterId: '' });
export type FormKind = 'sales' | 'purchase' | 'sales_return' | 'purchase_return' | 'sales_quotation' | 'sales_order' | 'purchase_order';

/** One form for invoices, credit/debit notes, quotations and orders. `existing` = edit a draft; `related` = credit note against an invoice. */
export function InvoiceForm({ kind, existing, related, onClose, onSaved }: { kind: FormKind; existing?: Row; related?: Row; onClose: () => void; onSaved: (r: Row) => void }) {
  const { tr, base, money, lang } = useApp(); const act = useAct();
  const isDoc = kind.endsWith('quotation') || kind.endsWith('order');
  const isSales = kind.startsWith('sales');
  const contacts = useCall<Row[]>('contacts:list', { kind: isSales ? 'customer' : 'supplier' });
  const items = useCall<Row[]>('items:list', {});
  const currencies = useLoad<Row[]>(() => call('fx:currencies'), []);
  const centers = useLoad<Row[]>(() => call('costCenters:list'), []);
  const defVat = '15';
  const seed = existing ?? related;
  const seedMu = (seed?.currency ?? base.code) === base.code ? base.minorUnits : 2;
  const [contactId, setContactId] = useState(String(seed?.contactId ?? ''));
  const [date, setDate] = useState(existing?.issueDate ?? existing?.date ?? today());
  const [dueDate, setDueDate] = useState(existing?.dueDate ?? '');
  const [currency, setCurrency] = useState(existing?.currency ?? related?.currency ?? base.code);
  const [fxRate, setFxRate] = useState('');
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const mu = (currencies.data ?? []).find((c) => c.code === currency)?.minorUnits ?? base.minorUnits;
  const [lines, setLines] = useState<L[]>(() => (seed?.lines?.length ? seed.lines.map((l: Row): L => ({
    itemId: l.itemId ? String(l.itemId) : '', description: l.description, qty: toDecimalString(l.qtyMilli, 3), unitPrice: toDecimalString(l.unitPriceMinor, seedMu),
    discountPct: l.discountBp ? toDecimalString(l.discountBp, 2) : '', vatPct: toDecimalString(l.vatBp, 2), vatCategory: l.vatCategory ?? 'standard', costCenterId: l.costCenterId ? String(l.costCenterId) : '' })) : [blank(defVat)]));
  const setLine = (i: number, p: Partial<L>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...p } : l)));
  const pickItem = async (i: number, id: string) => {
    const it = (items.data ?? []).find((x) => String(x.id) === id);
    if (!it) { setLine(i, { itemId: '' }); return; }
    let price = isSales && currency === base.code ? it.salePriceMinor : null;          // the customer's price list wins over the item's own price
    if (price !== null && !isDoc && contactId) { try { price = (await call<{ priceMinor: number }>('pricing:resolve', { itemId: it.id, contactId: Number(contactId), qty: lines[i]!.qty || '1' })).priceMinor; } catch { /* keep the item price */ } }
    setLine(i, { itemId: id, description: it.nameAr, vatCategory: it.vatCategory ?? 'standard', vatPct: toDecimalString(it.vatBp, 2), unitPrice: price !== null ? toDecimalString(price, base.minorUnits) : lines[i]!.unitPrice });
  };
  const calc = (l: L) => { try { return lineAmounts(parseMoney(l.qty || '0', 3), parseMoney(l.unitPrice || '0', mu), l.discountPct ? parseMoney(l.discountPct, 2) : 0, parseMoney(l.vatPct || '0', 2)); } catch { return null; } };
  const totals = useMemo(() => lines.reduce((t, l) => { const c = calc(l); return c ? { net: t.net + c.net, vat: t.vat + c.vat, total: t.total + c.total } : t; }, { net: 0, vat: 0, total: 0 }), [lines, mu]); // eslint-disable-line react-hooks/exhaustive-deps

  const payload = () => ({
    kind, contactId: Number(contactId), [isDoc ? 'date' : 'issueDate']: date, dueDate: dueDate || undefined, currency: currency !== base.code ? currency : undefined,
    fxRate: currency !== base.code && fxRate ? fxRate : undefined, relatedInvoiceId: related?.id, notes: notes || undefined,
    lines: lines.filter((l) => l.itemId || l.description).map((l) => ({ itemId: l.itemId ? Number(l.itemId) : undefined, description: l.description || undefined, qty: l.qty, unitPrice: l.unitPrice || undefined, discountPct: l.discountPct || undefined, vatPct: l.vatCategory === 'standard' ? l.vatPct || undefined : undefined, vatCategory: l.vatCategory as 'standard', costCenterId: l.costCenterId ? Number(l.costCenterId) : undefined }))
  });
  const save = async (issue: boolean) => {
    const r = await act(async () => {
      if (!contactId) throw new Error(tr('اختر الجهة', 'Pick a contact'));
      const p = payload();
      if (isDoc) return call('documents:create', p);
      const d = existing ? await call('invoices:updateDraft', { id: existing.id, invoice: p }) : await call('invoices:createDraft', p);
      return issue ? call('invoices:issue', { id: d.id }) : d;
    }, issue ? tr('تم الإصدار', 'Issued') : tr('تم الحفظ', 'Saved'));
    if (r) onSaved(r);
  };
  const titles: Record<string, [string, string]> = { sales: ['فاتورة مبيعات', 'Sales invoice'], purchase: ['فاتورة مشتريات', 'Purchase invoice'], sales_return: ['إشعار دائن', 'Credit note'], purchase_return: ['إشعار مدين', 'Debit note'], sales_quotation: ['عرض سعر', 'Quotation'], sales_order: ['أمر بيع', 'Sales order'], purchase_order: ['أمر شراء', 'Purchase order'] };
  const t = titles[kind] as [string, string];
  return <Modal wide title={tr(t[0], t[1])} onClose={onClose}>
    <Loading loading={contacts.loading || items.loading || currencies.loading} error={contacts.error ?? items.error ?? currencies.error}>
      <div className="grid">
        <SelectInput label={isSales ? tr('العميل', 'Customer') : tr('المورد', 'Supplier')} value={contactId} onChange={setContactId} empty="—" options={(contacts.data ?? []).map((c) => ({ value: String(c.id), label: lang === 'ar' ? c.nameAr : c.nameEn || c.nameAr }))} />
        <TextInput label={tr('التاريخ', 'Date')} type="date" value={date} onChange={setDate} />
        {!isDoc && <TextInput label={tr('تاريخ الاستحقاق', 'Due date')} type="date" value={dueDate} onChange={setDueDate} />}
        <SelectInput label={tr('العملة', 'Currency')} value={currency} onChange={setCurrency} options={(currencies.data ?? []).map((c) => ({ value: c.code, label: c.code }))} />
        {currency !== base.code && <TextInput label={tr('سعر الصرف (اختياري)', 'Exchange rate (optional)')} value={fxRate} onChange={setFxRate} ltr placeholder={tr('من الجدول', 'from rate table')} />}
        <TextInput label={tr('ملاحظات', 'Notes')} value={notes} onChange={setNotes} wide />
      </div>
      <div className="tablewrap"><table className="lines"><thead><tr><th>{tr('الصنف', 'Item')}</th><th>{tr('الوصف', 'Description')}</th><th>{tr('الكمية', 'Qty')}</th><th>{tr('السعر', 'Price')}</th><th>{tr('خصم %', 'Disc %')}</th><th>{tr('فئة الضريبة', 'VAT cat.')}</th><th>{tr('ضريبة %', 'VAT %')}</th><th>{tr('مركز التكلفة', 'Cost center')}</th><th>{tr('الإجمالي', 'Total')}</th><th /></tr></thead><tbody>
        {lines.map((l, i) => { const c = calc(l); return <tr key={i}>
          <td><select value={l.itemId} onChange={(e) => void pickItem(i, e.target.value)}><option value="">—</option>{(items.data ?? []).map((it) => <option key={it.id} value={it.id}>{it.sku} · {it.nameAr}</option>)}</select></td>
          <td><input value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} /></td>
          <td><input dir="ltr" size={6} value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} /></td>
          <td><input dir="ltr" size={9} value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></td>
          <td><input dir="ltr" size={4} value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} /></td>
          <td><select value={l.vatCategory} aria-label={tr('فئة الضريبة', 'VAT category')} onChange={(e) => setLine(i, { vatCategory: e.target.value, ...(e.target.value !== 'standard' ? { vatPct: '0' } : l.vatPct === '0' ? { vatPct: defVat } : {}) })}>
            <option value="standard">{tr('نسبة', 'Standard')}</option><option value="zero">{tr('صفرية', 'Zero')}</option><option value="exempt">{tr('معفى', 'Exempt')}</option><option value="out_of_scope">{tr('خارج النطاق', 'Out of scope')}</option></select></td>
          <td><input dir="ltr" size={4} disabled={l.vatCategory !== 'standard'} value={l.vatPct} onChange={(e) => setLine(i, { vatPct: e.target.value })} /></td>
          <td><select value={l.costCenterId} aria-label={tr('مركز التكلفة', 'Cost center')} onChange={(e) => setLine(i, { costCenterId: e.target.value })}><option value="">—</option>{(centers.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} {c.nameAr}</option>)}</select></td>
          <td className="num">{c ? money(c.total, mu) : <span className="error">!</span>}</td>
          <td><Btn kind="ghost" onClick={() => setLines(lines.length > 1 ? lines.filter((_, k) => k !== i) : lines)}>✕</Btn></td></tr>; })}
      </tbody></table></div>
      <div className="bar"><Btn onClick={() => setLines([...lines, blank(defVat)])}>＋ {tr('سطر', 'Line')}</Btn><span className="grow" />
        <span>{tr('الإجمالي قبل الضريبة', 'Subtotal')} {money(totals.net, mu)} · {tr('الضريبة', 'VAT')} {money(totals.vat, mu)} · <strong>{tr('الإجمالي', 'Total')} {money(totals.total, mu)} {currency}</strong></span></div>
      <footer><Btn onClick={onClose}>{tr('إلغاء', 'Cancel')}</Btn><Btn onClick={() => void save(false)}>{isDoc ? tr('حفظ', 'Save') : tr('حفظ كمسودة', 'Save draft')}</Btn>
        {!isDoc && <Btn kind="primary" onClick={() => void save(true)}>{tr('حفظ وإصدار', 'Save & issue')}</Btn>}</footer>
    </Loading></Modal>;
}
