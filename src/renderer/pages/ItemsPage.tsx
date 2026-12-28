import { useState } from 'react';
import { call } from '../api';
import { useBarcodeScanner } from '../scanner';
import { toDecimalString } from '../../shared/money';
import { Btn, CrudPage, Loading, Modal, SelectInput, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';

export function ItemsPage() {
  const { tr, lang, money, base, notify } = useApp();
  const [tab, setTab] = useState('items');
  // scan anywhere on this screen = look the item up (price and stock appear as a notice)
  useBarcodeScanner(async (code) => {
    try { const i = await call<Row>('items:byBarcode', { code }); notify(`${lang === 'ar' ? i.nameAr : i.nameEn || i.nameAr} · ${money(i.salePriceMinor)}${i.isStock ? ` · ${tr('المتوفر', 'On hand')} ${i.onHandMilli / 1000}` : ''}`); }
    catch (e) { notify(`${code}: ${(e as Error).message}`, 'error'); }
  });
  return <div>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'items', label: tr('الأصناف', 'Items') }, { key: 'stock', label: tr('المخزون', 'Stock') }, { key: 'wh', label: tr('المستودعات', 'Warehouses') }]} />
    {tab === 'items' && <CrudPage title={tr('الأصناف والخدمات', 'Items & services')} base="items"
      cols={[{ key: 'sku', label: 'SKU' }, { key: 'nameAr', label: tr('الاسم', 'Name'), render: (r) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr) }, { key: 'unit', label: tr('الوحدة', 'Unit') },
        { key: 'isStock', label: tr('مخزني', 'Stocked'), render: (r) => (r.isStock ? '✓' : '') }, { key: 'salePriceMinor', label: tr('سعر البيع', 'Sale price'), num: true, render: (r) => money(r.salePriceMinor) },
        { key: 'vatBp', label: tr('الضريبة', 'VAT'), num: true, render: (r) => (r.vatCategory === 'standard' ? `${r.vatBp / 100}%` : r.vatCategory === 'zero' ? tr('صفرية', 'Zero') : r.vatCategory === 'exempt' ? tr('معفى', 'Exempt') : tr('خارج النطاق', 'Out of scope')) }, { key: 'onHandMilli', label: tr('الكمية', 'On hand'), num: true, render: (r) => (r.isStock ? r.onHandMilli / 1000 : '') }]}
      fields={[{ name: 'sku', label: 'SKU', type: 'ltr' }, { name: 'barcode', label: tr('الباركود', 'Barcode'), type: 'ltr' }, { name: 'nameAr', label: tr('الاسم بالعربية', 'Arabic name') }, { name: 'nameEn', label: tr('الاسم بالإنجليزية', 'English name'), type: 'ltr' },
        { name: 'unit', label: tr('الوحدة', 'Unit') }, { name: 'isStock', label: tr('صنف مخزني', 'Stock item'), type: 'checkbox' },
        { name: 'salePrice', label: `${tr('سعر البيع', 'Sale price')} (${base.code})`, type: 'ltr', from: (r) => toDecimalString(r.salePriceMinor, base.minorUnits) },
        { name: 'vatCategory', label: tr('فئة الضريبة', 'VAT category'), type: 'select', from: (r) => r.vatCategory ?? 'standard', options: [{ value: 'standard', label: tr('خاضع للنسبة', 'Standard-rated') }, { value: 'zero', label: tr('خاضع بنسبة صفر', 'Zero-rated') }, { value: 'exempt', label: tr('معفى', 'Exempt') }, { value: 'out_of_scope', label: tr('خارج النطاق', 'Out of scope') }] },
        { name: 'vatPct', label: tr('الضريبة % (للخاضع)', 'VAT % (standard-rated)'), type: 'ltr', from: (r) => toDecimalString(r.vatBp, 2) },
        { name: 'reorderPoint', label: tr('حد إعادة الطلب', 'Reorder point'), type: 'ltr', from: (r) => toDecimalString(r.reorderPointMilli, 3) }]} />}
    {tab === 'wh' && <CrudPage title={tr('المستودعات', 'Warehouses')} base="warehouses" noEdit cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'nameAr', label: tr('الاسم', 'Name') }]}
      fields={[{ name: 'code', label: tr('الرمز', 'Code'), type: 'ltr' }, { name: 'nameAr', label: tr('الاسم بالعربية', 'Arabic name') }, { name: 'nameEn', label: tr('الاسم بالإنجليزية', 'English name'), type: 'ltr' }]} />}
    {tab === 'stock' && <StockPanel />}
  </div>;
}

function StockPanel() {
  const { tr, money, lang } = useApp(); const act = useAct();
  const stock = useLoad<Row[]>(() => call('inventory:stock', {}), []);
  const whs = useLoad<Row[]>(() => call('warehouses:list'), []);
  const [op, setOp] = useState<{ kind: 'adjust' | 'transfer'; item: Row; v: Record<string, string> } | null>(null);
  const wOpts = (whs.data ?? []).map((w) => ({ value: String(w.id), label: w.nameAr }));
  const submit = async () => {
    if (!op) return; const { v, item } = op;
    const r = await act(() => op.kind === 'adjust'
      ? call('inventory:adjust', { itemId: item.itemId, warehouseId: Number(v.wh), countedQty: v.qty, unitCost: v.cost || undefined, date: today(), reason: v.reason || undefined })
      : call('inventory:transfer', { itemId: item.itemId, fromWarehouseId: Number(v.from), toWarehouseId: Number(v.to), qty: v.qty, date: today() }), tr('تم', 'Done'));
    if (r !== undefined) { setOp(null); stock.reload(); }
  };
  const set = (k: string, x: string) => op && setOp({ ...op, v: { ...op.v, [k]: x } });
  return <section><h2>{tr('تقرير المخزون', 'Stock report')}</h2>
    <Loading loading={stock.loading || whs.loading} error={stock.error ?? whs.error}>
      <Table rows={stock.data ?? []} rowClass={(r) => (r.low ? 'warn' : '')} cols={[{ key: 'sku', label: 'SKU' }, { key: 'n', label: tr('الصنف', 'Item'), render: (r) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr) },
        { key: 'q', label: tr('الكمية', 'Qty'), num: true, render: (r) => r.qtyMilli / 1000 }, { key: 'a', label: tr('متوسط التكلفة', 'Avg cost'), num: true, render: (r) => money(r.avgCostMinor) },
        { key: 'v', label: tr('القيمة', 'Value'), num: true, render: (r) => money(r.valueMinor) },
        { key: '_', label: '', render: (r) => <span className="actions"><Btn kind="ghost" onClick={() => setOp({ kind: 'adjust', item: r, v: { wh: String(whs.data?.[0]?.id ?? ''), qty: '', cost: '', reason: '' } })}>{tr('جرد', 'Count')}</Btn>
          <Btn kind="ghost" onClick={() => setOp({ kind: 'transfer', item: r, v: { from: String(whs.data?.[0]?.id ?? ''), to: '', qty: '' } })}>{tr('تحويل', 'Transfer')}</Btn></span> }]} />
    </Loading>
    {op && <Modal title={`${op.kind === 'adjust' ? tr('جرد', 'Stock count') : tr('تحويل بين المستودعات', 'Transfer')} — ${op.item.sku}`} onClose={() => setOp(null)}>
      <div className="grid">
        {op.kind === 'adjust' ? <>
          <SelectInput label={tr('المستودع', 'Warehouse')} value={op.v.wh ?? ''} onChange={(x) => set('wh', x)} options={wOpts} />
          <TextInput label={tr('الكمية المجرودة', 'Counted quantity')} value={op.v.qty ?? ''} onChange={(x) => set('qty', x)} ltr />
          <TextInput label={tr('تكلفة الوحدة (عند الزيادة من الصفر)', 'Unit cost (when adding to empty stock)')} value={op.v.cost ?? ''} onChange={(x) => set('cost', x)} ltr />
          <TextInput label={tr('السبب', 'Reason')} value={op.v.reason ?? ''} onChange={(x) => set('reason', x)} /></> : <>
          <SelectInput label={tr('من', 'From')} value={op.v.from ?? ''} onChange={(x) => set('from', x)} options={wOpts} />
          <SelectInput label={tr('إلى', 'To')} value={op.v.to ?? ''} onChange={(x) => set('to', x)} options={wOpts} empty="—" />
          <TextInput label={tr('الكمية', 'Quantity')} value={op.v.qty ?? ''} onChange={(x) => set('qty', x)} ltr /></>}
      </div>
      <footer><Btn onClick={() => setOp(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={() => void submit()}>{tr('تنفيذ', 'Apply')}</Btn></footer></Modal>}
  </section>;
}
