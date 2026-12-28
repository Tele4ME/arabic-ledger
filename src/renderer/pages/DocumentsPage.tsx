import { hasCap } from '../../shared/access';
import { useState } from 'react';
import { call } from '../api';
import { Btn, Loading, Status, Table, Tabs, today, useAct, useApp, useLoad, type Row } from '../ui';
import { InvoiceForm, type FormKind } from './InvoiceForm';

export function DocumentsPage() {
  const { tr, money, user } = useApp(); const act = useAct();
  const sellSide = hasCap(user, 'sales.read'), buySide = hasCap(user, 'purchasing.read');   // a purchasing clerk starts on purchase orders, not on a sales tab they may not read
  const [kind, setKind] = useState<'sales_quotation' | 'sales_order' | 'purchase_order'>(sellSide ? 'sales_quotation' : 'purchase_order');
  const canWrite = hasCap(user, kind === 'purchase_order' ? 'purchasing.write' : 'sales.write');
  const { data, error, loading, reload } = useLoad<Row[]>(() => call('documents:list', { kind }), [kind]);
  const [form, setForm] = useState(false);
  const step = async (r: Row, what: 'confirmed' | 'cancelled' | 'convert') => {
    const res = await act(() => (what === 'convert' ? call('documents:convert', { id: r.id, date: today() }) : call('documents:setStatus', { id: r.id, status: what })),
      what === 'convert' ? tr('تم التحويل — راجع المستند الجديد', 'Converted — see the new document') : tr('تم', 'Done'));
    if (res !== undefined) reload();
  };
  const next: Record<string, [string, string]> = { sales_quotation: ['تحويل إلى أمر بيع', 'Convert to order'], sales_order: ['تحويل إلى فاتورة', 'Convert to invoice'], purchase_order: ['تحويل إلى فاتورة شراء', 'Convert to bill'] };
  return <section>
    <div className="bar"><h2>{tr('عروض الأسعار والأوامر', 'Quotations & orders')}</h2><span className="grow" />{canWrite && <Btn kind="primary" onClick={() => setForm(true)}>＋ {tr('جديد', 'New')}</Btn>}</div>
    <Tabs active={kind} onChange={(k) => setKind(k as typeof kind)} tabs={[...(sellSide ? [{ key: 'sales_quotation', label: tr('عروض الأسعار', 'Quotations') }, { key: 'sales_order', label: tr('أوامر البيع', 'Sales orders') }] : []), ...(buySide ? [{ key: 'purchase_order', label: tr('أوامر الشراء', 'Purchase orders') }] : [])]} />
    <Loading loading={loading} error={error}>
      <Table rows={data ?? []} cols={[{ key: 'number', label: tr('الرقم', 'No.') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'contactName', label: tr('الجهة', 'Contact') },
        { key: 't', label: tr('الإجمالي', 'Total'), num: true, render: (r) => `${money(r.totalMinor)} ${r.currency}` }, { key: 's', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
        { key: 'a', label: '', render: (r) => canWrite ? <span className="actions">
          {r.status === 'draft' && <Btn onClick={() => void step(r, 'confirmed')}>{tr('تأكيد', 'Confirm')}</Btn>}
          {r.status === 'confirmed' && <Btn kind="primary" onClick={() => void step(r, 'convert')}>{tr(next[r.kind]![0], next[r.kind]![1])}</Btn>}
          {(r.status === 'draft' || r.status === 'confirmed') && <Btn kind="ghost" onClick={() => void step(r, 'cancelled')}>{tr('إلغاء', 'Cancel')}</Btn>}</span> : null }]} />
    </Loading>
    {form && <InvoiceForm kind={kind as FormKind} onClose={() => setForm(false)} onSaved={() => { setForm(false); reload(); }} />}
  </section>;
}
