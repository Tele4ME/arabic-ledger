import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, CrudPage, Loading, Modal, Table, useApp, useLoad, type Row } from '../ui';

export function ContactsPage() {
  const { tr, lang, money, base } = useApp();
  const [stmt, setStmt] = useState<Row | null>(null);
  const kinds = [{ value: 'customer', label: tr('عميل', 'Customer') }, { value: 'supplier', label: tr('مورد', 'Supplier') }, { value: 'both', label: tr('عميل ومورد', 'Both') }];
  return <>
    <CrudPage title={tr('العملاء والموردون', 'Customers & suppliers')} base="contacts"
      cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'nameAr', label: tr('الاسم', 'Name'), render: (r) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr) },
        { key: 'kind', label: tr('النوع', 'Type'), render: (r) => kinds.find((k) => k.value === r.kind)?.label }, { key: 'phone', label: tr('الهاتف', 'Phone') }, { key: 'vatNumber', label: tr('الرقم الضريبي', 'VAT no.') },
        { key: 'creditLimitMinor', label: tr('حد الائتمان', 'Credit limit'), num: true, render: (r) => (r.creditLimitMinor ? money(r.creditLimitMinor) : '—') }]}
      fields={[{ name: 'kind', label: tr('النوع', 'Type'), type: 'select', options: kinds }, { name: 'code', label: tr('الرمز (اختياري)', 'Code (optional)'), type: 'ltr', createOnly: true },
        { name: 'nameAr', label: tr('الاسم بالعربية', 'Arabic name') }, { name: 'nameEn', label: tr('الاسم بالإنجليزية', 'English name'), type: 'ltr' },
        { name: 'vatNumber', label: tr('الرقم الضريبي', 'VAT number'), type: 'ltr' }, { name: 'phone', label: tr('الهاتف', 'Phone'), type: 'ltr' }, { name: 'email', label: tr('البريد', 'Email'), type: 'ltr' },
        { name: 'creditLimit', label: `${tr('حد الائتمان', 'Credit limit')} (${base.code})`, type: 'ltr', from: (r) => (r.creditLimitMinor ? toDecimalString(r.creditLimitMinor, base.minorUnits) : '') },
        { name: 'paymentTermsDays', label: tr('مدة السداد (يوم)', 'Payment terms (days)'), type: 'ltr' }, { name: 'address', label: tr('العنوان', 'Address'), wide: true }]}
      rowActions={(r) => <Btn kind="ghost" onClick={() => setStmt(r)}>{tr('كشف حساب', 'Statement')}</Btn>} />
    {stmt && <Statement contact={stmt} onClose={() => setStmt(null)} />}
  </>;
}

function Statement({ contact, onClose }: { contact: Row; onClose: () => void }) {
  const { tr, money } = useApp();
  const [side, setSide] = useState<'receivable' | 'payable'>(contact.kind === 'supplier' ? 'payable' : 'receivable');
  const { data, error, loading } = useLoad<Row>(() => call('contacts:statement', { id: contact.id, side }), [side]);
  return <Modal wide title={`${tr('كشف حساب', 'Statement')} — ${contact.nameAr}`} onClose={onClose}>
    {contact.kind === 'both' && <div className="bar"><Btn kind={side === 'receivable' ? 'primary' : undefined} onClick={() => setSide('receivable')}>{tr('مدين', 'Receivable')}</Btn><Btn kind={side === 'payable' ? 'primary' : undefined} onClick={() => setSide('payable')}>{tr('دائن', 'Payable')}</Btn></div>}
    <Loading loading={loading} error={error}>{data && <>
      <Table rows={data.lines} cols={[{ key: 'date', label: tr('التاريخ', 'Date') }, { key: 'ref', label: tr('المرجع', 'Ref') }, { key: 'type', label: tr('النوع', 'Type') },
        { key: 'delta', label: tr('الحركة', 'Movement'), num: true, render: (r) => money(r.delta) }, { key: 'balance', label: tr('الرصيد', 'Balance'), num: true, render: (r) => money(r.balance) }]} />
      <p className="big">{tr('الرصيد الحالي', 'Closing balance')}: {money(data.closingMinor)}</p></>}</Loading></Modal>;
}
