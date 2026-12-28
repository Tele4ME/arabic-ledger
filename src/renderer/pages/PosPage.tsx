import { useEffect, useState } from 'react';
import { call } from '../api';
import { lineAmounts, parseMoney, toDecimalString } from '../../shared/money';
import { useBarcodeScanner } from '../scanner';
import type { PosHardware } from '../../shared/hardware';
import { Btn, Modal, SelectInput, Table, TextInput, today, useAct, useApp, type Row } from '../ui';

interface CartLine { item: Row; qty: number; disc?: string }
interface PosCfg { maxDiscountPct: number; canDiscount: boolean; canReturn: boolean; requireShift: boolean }

/** Point of sale: scan/search → cart → tender → one atomic checkout (invoice + stock + ledger + receipt). */
export function PosPage() {
  const { tr, lang, money, base, notify } = useApp(); const act = useAct();
  const [hw, setHw] = useState<PosHardware | null>(null);
  useEffect(() => { call<PosHardware>('hardware:posConfig').then(setHw).catch(() => setHw(null)); }, []);
  const [q, setQ] = useState(''); const [found, setFound] = useState<Row[]>([]);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [method, setMethod] = useState('cash'); const [tender, setTender] = useState('');
  const [done, setDone] = useState<Row | null>(null);
  const [cfg, setCfg] = useState<PosCfg | null>(null); const [shift, setShift] = useState<Row | null>(null); const [held, setHeld] = useState<Row[]>([]);
  const [showHeld, setShowHeld] = useState(false); const [ret, setRet] = useState<Row | null>(null);
  const refresh = () => { call<PosCfg>('pos:settings').then(setCfg).catch(() => undefined); call<Row | null>('pos:currentShift').then(setShift).catch(() => undefined); call<Row[]>('pos:held').then(setHeld).catch(() => undefined); };
  useEffect(refresh, []);
  const dBp = (l: CartLine) => Math.round(Math.max(0, Math.min(100, Number(l.disc || 0))) * 100);
  const add = (item: Row) => setCart((c) => (c.some((l) => l.item.id === item.id) ? c.map((l) => (l.item.id === item.id ? { ...l, qty: l.qty + 1 } : l)) : [...c, { item, qty: 1 }]));
  useBarcodeScanner(async (code) => {
    try { add(await call<Row>('items:byBarcode', { code })); setQ(''); setFound([]); }
    catch (e) { notify(`${code}: ${(e as Error).message}`, 'error'); }
  }, { enabled: hw?.scanner.enabled ?? true, minLength: hw?.scanner.minLength, maxGapMs: hw?.scanner.maxGapMs });
  const search = async (text: string) => {
    setQ(text);
    const rows = await act(() => call<Row[]>('items:list', { search: text }));
    if (rows) { const exact = rows.find((r) => r.barcode === text || r.sku === text); if (exact) { add(exact); setQ(''); setFound([]); } else setFound(text ? rows.slice(0, 8) : []); }
  };
  const totals = cart.reduce((t, l) => { const a = lineAmounts(l.qty * 1000, l.item.salePriceMinor, dBp(l as unknown as CartLine), l.item.vatBp); return { net: t.net + a.net, vat: t.vat + a.vat, total: t.total + a.total }; }, { net: 0, vat: 0, total: 0 });
  const checkout = async () => {
    const r = await act(() => call('pos:checkout', { date: today(), lines: cart.map((l) => ({ itemId: l.item.id, qty: String(l.qty), ...(l.disc && Number(l.disc) > 0 ? { discountPct: l.disc } : {}) })), payments: [{ method, amount: tender || toDecimalString(totals.total, base.minorUnits) }] }), tr('تمت العملية', 'Sale completed'));
    if (!r) return;
    setDone(r); setCart([]); setTender(''); refresh();
    // the sale is final at this point: a missing paper roll or an unplugged drawer is reported, never undone
    const tenderedMinor = tender ? parseMoney(tender, base.minorUnits) : undefined;
    if (method === 'cash' && hw?.drawerOnCash) call('drawer:open').catch((e: Error) => notify(`${tr('تعذّر فتح الدرج', 'Drawer did not open')}: ${e.message}`, 'error'));
    if (hw?.autoPrint && hw.hasPrinter) call('receipt:print', { invoiceId: r.invoice.id, tenderedMinor }).catch((e: Error) => notify(`${tr('تمت العملية لكن تعذّرت الطباعة', 'Sale completed but printing failed')}: ${e.message}`, 'error'));
  };
  const openShift = async () => { const f = prompt(tr('عهدة الافتتاح (النقد في الدرج)', 'Opening float (cash in the drawer)'), '0'); if (f === null) return; if (await act(() => call('pos:openShift', { float: f || '0' }), tr('فُتحت الوردية', 'Shift opened'))) refresh(); };
  const closeShift = async () => {
    const counted = prompt(tr('النقد المعدود في الدرج', 'Counted cash in the drawer')); if (counted === null || counted === '') return;
    const res = await act(() => call<Row>('pos:closeShift', { counted, date: today() }), tr('أُغلقت الوردية', 'Shift closed')); if (!res) return;
    refresh();
    notify(`${tr('المتوقع', 'Expected')} ${money(res.summary.expectedCashMinor)} · ${tr('الفرق', 'Difference')} ${money(res.varianceMinor)}`, res.varianceMinor === 0 ? 'ok' : 'error');
    if (confirm(tr('طباعة تقرير الوردية PDF؟', 'Save the shift report as PDF?'))) void act(() => call('pos:shiftPdf', { shiftId: res.shift.id, lang }));
  };
  const hold = async () => { const label = prompt(tr('اسم/ملاحظة للفاتورة المعلّقة (اختياري)', 'Label for the held sale (optional)'), '') ?? ''; if (await act(() => call('pos:hold', { label, lines: cart.map((l) => ({ itemId: l.item.id, qty: String(l.qty), ...(l.disc && Number(l.disc) > 0 ? { discountPct: l.disc } : {}) })) }), tr('عُلّقت الفاتورة', 'Sale held'))) { setCart([]); refresh(); } };
  const resume = async (id: number) => {
    const h = await act(() => call<Row>('pos:resume', { id })); if (!h) return;
    const all = (await act(() => call<Row[]>('items:list', {}))) ?? [];
    const lines: CartLine[] = []; for (const l of h.lines as Row[]) { const item = all.find((i) => i.id === l.itemId); if (item) lines.push({ item, qty: Number(l.qty), disc: l.discountPct }); }
    setCart((c) => [...c, ...lines]); setShowHeld(false); refresh();
  };
  const lookup = async (refNo: string) => { const sale = await act(() => call<Row>('pos:lookupSale', { ref: refNo })); if (sale) setRet({ sale, qty: {} as Record<number, string>, method: 'cash', reason: '' }); };
  const doReturn = async () => {
    if (!ret) return; const lines = Object.entries(ret.qty as Record<string, string>).filter(([, q]) => Number(q) > 0).map(([itemId, qty]) => ({ itemId: Number(itemId), qty }));
    const res = await act(() => call<Row>('pos:return', { invoiceId: ret.sale.id, lines, method: ret.method, date: today(), reason: ret.reason }), tr('تم المرتجع والاسترداد', 'Return and refund done'));
    if (res) { notify(`${tr('المبلغ المسترد', 'Refunded')}: ${money(res.refundMinor)}`, 'ok'); if (ret.method === 'cash' && hw?.drawerOnCash) call('drawer:open').catch(() => undefined); setRet(null); refresh(); }
  };
  return <section><h2>{tr('نقطة البيع', 'Point of sale')}</h2>
    <div className="bar">{shift ? <><span className="muted">{tr('الوردية', 'Shift')} #{shift.id} · {tr('مبيعات', 'Sales')} {money(shift.summary.salesTotalMinor)} · {shift.summary.salesCount}</span><span className="grow" /><Btn onClick={() => void closeShift()}>{tr('إغلاق الوردية', 'Close shift')}</Btn></> : <><span className="muted">{cfg?.requireShift ? tr('افتح وردية لبدء البيع', 'Open a shift to start selling') : tr('لا توجد وردية مفتوحة', 'No open shift')}</span><span className="grow" /><Btn kind="primary" onClick={() => void openShift()}>{tr('فتح وردية', 'Open shift')}</Btn></>}
      <Btn onClick={() => setShowHeld(true)}>{tr('المعلّقة', 'Held')} ({held.length})</Btn>{cfg?.canReturn && <Btn onClick={() => { const n = prompt(tr('رقم الفاتورة', 'Receipt / invoice number')); if (n) void lookup(n.trim()); }}>{tr('مرتجع', 'Return')}</Btn>}</div>
    {showHeld && <Modal title={tr('فواتير معلّقة', 'Held sales')} onClose={() => setShowHeld(false)}><Table rows={held} empty={tr('لا يوجد', 'None')} cols={[{ key: 'label', label: tr('الاسم', 'Label') }, { key: 'cashier', label: tr('الكاشير', 'Cashier') }, { key: 'n', label: tr('بنود', 'Lines'), num: true, render: (h) => h.lines.length },
      { key: 'a', label: '', render: (h) => <span className="actions"><Btn kind="primary" onClick={() => void resume(h.id)}>{tr('استئناف', 'Resume')}</Btn><Btn kind="ghost" onClick={() => void act(() => call('pos:discardHold', { id: h.id })).then(refresh)}>✕</Btn></span> }]} /></Modal>}
    {ret && <Modal wide title={`${tr('مرتجع', 'Return')} ${ret.sale.number}`} onClose={() => setRet(null)}>
      <Table rows={ret.sale.lines.filter((l: Row) => l.itemId != null)} cols={[{ key: 'description', label: tr('الصنف', 'Item') }, { key: 'q', label: tr('المباع', 'Sold'), num: true, render: (l) => toDecimalString(l.qtyMilli, 3) }, { key: 'r', label: tr('يمكن إرجاعه', 'Returnable'), num: true, render: (l) => toDecimalString(l.returnableMilli, 3) },
        { key: 'x', label: tr('كمية المرتجع', 'Return qty'), render: (l) => <input className="mini" style={{ width: 70 }} dir="ltr" inputMode="decimal" value={ret.qty[l.itemId] ?? ''} disabled={l.returnableMilli <= 0} onChange={(e) => setRet({ ...ret, qty: { ...ret.qty, [l.itemId]: e.target.value.replace(/[^0-9.]/g, '') } })} /> }]} />
      <div className="grid"><SelectInput label={tr('طريقة الاسترداد', 'Refund by')} value={ret.method} onChange={(v) => setRet({ ...ret, method: v })} options={['cash', 'card', 'bank'].map((m) => ({ value: m, label: m }))} /><TextInput label={tr('السبب', 'Reason')} value={ret.reason} onChange={(v) => setRet({ ...ret, reason: v })} /></div>
      <footer><Btn kind="primary" onClick={() => void doReturn()}>{tr('تنفيذ المرتجع والاسترداد', 'Return and refund')}</Btn></footer></Modal>}
    {done && <div className="card ok-card"><strong>{done.invoice.number}</strong> · {tr('الإجمالي', 'Total')} {money(done.invoice.totalMinor)} · {tr('الباقي للعميل', 'Change')} <strong>{money(done.changeMinor)}</strong> <Btn onClick={() => void act(() => call('receipt:print', { invoiceId: done.invoice.id, reprint: true }), tr('أُرسل الإيصال للطابعة', 'Receipt sent to printer'))}>{tr('طباعة الإيصال', 'Print receipt')}</Btn> <Btn onClick={() => void act(() => call('receipt:savePdf', { invoiceId: done.invoice.id }))}>PDF</Btn> <Btn onClick={() => setDone(null)}>{tr('عملية جديدة', 'New sale')}</Btn></div>}
    <div className="pos">
      <div><TextInput label={tr('باركود أو بحث', 'Scan barcode or search')} value={q} onChange={(v) => void search(v)} autoFocus ltr />
        <div className="chips">{found.map((i) => <button key={i.id} className="chip" onClick={() => { add(i); setQ(''); setFound([]); }}>{lang === 'ar' ? i.nameAr : i.nameEn || i.nameAr} · {money(i.salePriceMinor)}</button>)}</div></div>
      <div>
        <Table rows={cart.map((l) => ({ id: l.item.id, ...l })) as Row[]} empty={tr('السلة فارغة', 'Cart is empty')} cols={[{ key: 'n', label: tr('الصنف', 'Item'), render: (l) => (lang === 'ar' ? l.item.nameAr : l.item.nameEn || l.item.nameAr) },
          { key: 'q', label: tr('الكمية', 'Qty'), render: (l) => <span className="actions"><Btn kind="ghost" onClick={() => setCart(cart.map((x) => (x.item.id === l.item.id ? { ...x, qty: Math.max(1, x.qty - 1) } : x)))}>−</Btn>{l.qty}<Btn kind="ghost" onClick={() => setCart(cart.map((x) => (x.item.id === l.item.id ? { ...x, qty: x.qty + 1 } : x)))}>＋</Btn></span> },
          { key: 't', label: tr('الإجمالي', 'Total'), num: true, render: (l) => money(lineAmounts(l.qty * 1000, l.item.salePriceMinor, dBp(l as unknown as CartLine), l.item.vatBp).total) },
          { key: 'd', label: tr('خصم %', 'Disc %'), render: (l) => <input className="mini" style={{ width: 56 }} dir="ltr" inputMode="decimal" value={l.disc ?? ''} placeholder="0" title={cfg?.canDiscount ? '' : `${tr('الحد الأقصى', 'Max')} ${cfg?.maxDiscountPct ?? 10}%`} onChange={(e) => setCart(cart.map((x) => (x.item.id === l.item.id ? { ...x, disc: e.target.value.replace(/[^0-9.]/g, '') } : x)))} /> },
          { key: 'x', label: '', render: (l) => <Btn kind="ghost" onClick={() => setCart(cart.filter((x) => x.item.id !== l.item.id))}>✕</Btn> }]} />
        <p className="big">{tr('المجموع', 'Total')}: {money(totals.total)} <span className="muted small">({tr('ضريبة', 'VAT')} {money(totals.vat)})</span></p>
        <div className="grid"><SelectInput label={tr('الدفع', 'Pay by')} value={method} onChange={setMethod} options={['cash', 'card', 'bank'].map((m) => ({ value: m, label: m }))} />
          <TextInput label={tr('المبلغ المستلم', 'Amount tendered')} value={tender} onChange={setTender} ltr placeholder={toDecimalString(totals.total, base.minorUnits)} /></div>
        <Btn kind="primary" disabled={!cart.length} onClick={() => void checkout()}>{tr('إتمام البيع', 'Complete sale')}</Btn></div></div>
  </section>;
}
