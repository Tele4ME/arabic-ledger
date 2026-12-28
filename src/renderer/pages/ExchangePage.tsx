import { useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, SelectInput, Status, Table, Tabs, TextInput, today, useAct, useApp, useLoad, type Row } from '../ui';

const e8 = (v: number | null | undefined) => (v == null ? '—' : toDecimalString(v, 8).replace(/0+$/, '').replace(/\.$/, ''));
/** Money exchange: counter (quote + deal), rates, tills, daily position. */
export function ExchangePage() {
  const { tr } = useApp(); const [tab, setTab] = useState('counter');
  return <section><h2>{tr('الصرافة', 'Money exchange')}</h2>
    <Tabs active={tab} onChange={setTab} tabs={[{ key: 'counter', label: tr('الشباك', 'Counter') }, { key: 'rates', label: tr('الأسعار', 'Rates') }, { key: 'tills', label: tr('الصناديق', 'Tills') }, { key: 'position', label: tr('الموقف اليومي', 'Daily position') }]} />
    {tab === 'counter' ? <Counter /> : tab === 'rates' ? <Rates /> : tab === 'tills' ? <Tills /> : <Position />}</section>;
}

function Counter() {
  const { tr, money } = useApp(); const act = useAct();
  const rates = useLoad<Row[]>(() => call('exchange:rates', {}), []); const list = useLoad<Row[]>(() => call('exchange:transactions', { date: today() }), []);
  const [f, setF] = useState({ kind: 'buy', currency: '', amount: '', customerName: '', idType: 'national_id', idNumber: '', nationality: '', phone: '' }); const [q, setQ] = useState<Row | null>(null);
  const reset = () => { setQ(null); setF({ ...f, amount: '', customerName: '', idNumber: '', nationality: '', phone: '' }); list.reload(); };
  return <Loading loading={rates.loading || list.loading} error={rates.error ?? list.error}>
    <div className="filters"><SelectInput label={tr('العملية', 'Operation')} value={f.kind} onChange={(v) => { setF({ ...f, kind: v }); setQ(null); }} options={[{ value: 'buy', label: tr('شراء من العميل', 'Buy from customer') }, { value: 'sell', label: tr('بيع للعميل', 'Sell to customer') }]} />
      <SelectInput label={tr('العملة', 'Currency')} value={f.currency} onChange={(v) => { setF({ ...f, currency: v }); setQ(null); }} empty="—" options={(rates.data ?? []).map((r) => ({ value: r.currency, label: r.currency }))} />
      <TextInput label={tr('المبلغ بالعملة الأجنبية', 'Foreign amount')} value={f.amount} onChange={(v) => { setF({ ...f, amount: v }); setQ(null); }} ltr />
      <Btn disabled={!f.currency || !f.amount} onClick={() => void act(async () => setQ(await call<Row>('exchange:quote', { kind: f.kind, currency: f.currency, amount: f.amount })))}>{tr('عرض السعر', 'Quote')}</Btn></div>
    {q && <p><b>{tr('السعر', 'Rate')} {e8(q.rateE8)} → {money(q.baseMinor)}</b></p>}
    <div className="filters"><TextInput label={tr('اسم العميل', 'Customer name')} value={f.customerName} onChange={(v) => setF({ ...f, customerName: v })} />
      <SelectInput label={tr('نوع الهوية', 'ID type')} value={f.idType} onChange={(v) => setF({ ...f, idType: v })} options={[{ value: 'national_id', label: tr('هوية وطنية', 'National ID') }, { value: 'passport', label: tr('جواز سفر', 'Passport') }, { value: 'residence', label: tr('إقامة', 'Residence') }]} />
      <TextInput label={tr('رقم الهوية', 'ID number')} value={f.idNumber} onChange={(v) => setF({ ...f, idNumber: v })} ltr /><TextInput label={tr('الجنسية', 'Nationality')} value={f.nationality} onChange={(v) => setF({ ...f, nationality: v })} /><TextInput label={tr('الهاتف', 'Phone')} value={f.phone} onChange={(v) => setF({ ...f, phone: v })} ltr />
      <Btn kind="primary" disabled={!q} onClick={() => void act(() => call('exchange:deal', { kind: f.kind, currency: f.currency, amount: f.amount, customerName: f.customerName || undefined, idType: f.idNumber ? f.idType : undefined, idNumber: f.idNumber || undefined, nationality: f.nationality || undefined, phone: f.phone || undefined }), tr('تمت العملية', 'Deal booked')).then(reset)}>{tr('تنفيذ', 'Execute')}</Btn></div>
    <Table rows={list.data ?? []} cols={[{ key: 'number', label: '#' }, { key: 'kind', label: tr('النوع', 'Kind') }, { key: 'currency', label: tr('العملة', 'Currency') }, { key: 'fx', label: tr('المبلغ', 'Amount'), num: true, render: (r) => toDecimalString(r.fx_minor, 2) }, { key: 'rate', label: tr('السعر', 'Rate'), num: true, render: (r) => e8(r.rate_e8) }, { key: 'b', label: tr('بالأساس', 'Base'), num: true, render: (r) => money(r.base_minor) }, { key: 'st', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> },
      { key: 'v', label: '', render: (r) => r.status === 'ok' ? <Btn kind="ghost" onClick={() => { const reason = prompt(tr('سبب الإلغاء', 'Void reason')); if (reason) void act(() => call('exchange:voidDeal', { id: r.id, reason })).then(() => list.reload()); }}>{tr('إلغاء', 'Void')}</Btn> : null }]} />
  </Loading>;
}

function Rates() {
  const { tr } = useApp(); const act = useAct(); const list = useLoad<Row[]>(() => call('exchange:rates', {}), []);
  const [f, setF] = useState({ currency: '', buy: '', sell: '' });
  const save = (confirm: boolean) => act(() => call('exchange:setRate', { ...f, confirm }), tr('نُشر السعر', 'Rate published')).then(() => { setF({ currency: '', buy: '', sell: '' }); list.reload(); });
  return <Loading loading={list.loading} error={list.error}>
    <Table rows={list.data ?? []} cols={[{ key: 'currency', label: tr('العملة', 'Currency') }, { key: 'b', label: tr('شراء', 'Buy'), num: true, render: (r) => e8(r.buy_rate_e8) }, { key: 's', label: tr('بيع', 'Sell'), num: true, render: (r) => e8(r.sell_rate_e8) }, { key: 'm', label: tr('منتصف', 'Mid'), num: true, render: (r) => e8(r.mid_rate_e8) }, { key: 'by', label: tr('بواسطة', 'By'), render: (r) => r.set_by }]} />
    <div className="filters"><TextInput label={tr('العملة (3 أحرف)', 'Currency (3 letters)')} value={f.currency} onChange={(v) => setF({ ...f, currency: v.toUpperCase() })} ltr /><TextInput label={tr('سعر الشراء', 'Buy rate')} value={f.buy} onChange={(v) => setF({ ...f, buy: v })} ltr /><TextInput label={tr('سعر البيع', 'Sell rate')} value={f.sell} onChange={(v) => setF({ ...f, sell: v })} ltr />
      <Btn kind="primary" onClick={() => void save(false).catch(() => { if (confirm(tr('تغيّر السعر كثيراً، هل تؤكد؟', 'Large move — confirm?'))) void save(true); })}>{tr('نشر', 'Publish')}</Btn></div>
  </Loading>;
}

function Tills() {
  const { tr, money } = useApp(); const act = useAct(); const list = useLoad<Row[]>(() => call('exchange:tills', {}), []);
  const [c, setC] = useState({ currency: '', counted: '' });
  return <Loading loading={list.loading} error={list.error}>
    <Table rows={list.data ?? []} cols={[{ key: 'currency', label: tr('العملة', 'Currency') }, { key: 'b', label: tr('الرصيد', 'Balance'), num: true, render: (r) => toDecimalString(r.balance_minor, 2) }, { key: 'c', label: tr('التكلفة', 'Cost'), num: true, render: (r) => money(r.cost_base_minor) }, { key: 'a', label: tr('متوسط التكلفة', 'Avg cost'), num: true, render: (r) => e8(r.avgCostE8) }]} />
    <div className="filters"><SelectInput label={tr('جرد صندوق', 'Count till')} value={c.currency} onChange={(v) => setC({ ...c, currency: v })} empty="—" options={(list.data ?? []).map((r) => ({ value: r.currency, label: r.currency }))} /><TextInput label={tr('المعدود فعلياً', 'Counted')} value={c.counted} onChange={(v) => setC({ ...c, counted: v })} ltr />
      <Btn kind="primary" disabled={!c.currency || !c.counted} onClick={() => void act(() => call('exchange:countTill', c), tr('سُجّل الجرد', 'Count recorded')).then(() => { setC({ currency: '', counted: '' }); list.reload(); })}>{tr('تسجيل الجرد', 'Record count')}</Btn></div>
  </Loading>;
}

function Position() {
  const { tr, money } = useApp(); const [date, setDate] = useState(today()); const list = useLoad<Row[]>(() => call('exchange:position', { date }), [date]);
  const q = (v: number) => toDecimalString(v, 2);
  return <Loading loading={list.loading} error={list.error}>
    <div className="filters"><TextInput label={tr('التاريخ', 'Date')} value={date} onChange={setDate} ltr /></div>
    <Table rows={list.data ?? []} cols={[{ key: 'currency', label: tr('العملة', 'Currency') }, { key: 'o', label: tr('افتتاحي', 'Opening'), num: true, render: (r) => q(r.openingMinor) }, { key: 'bo', label: tr('مشترى', 'Bought'), num: true, render: (r) => q(r.boughtMinor) }, { key: 'ab', label: tr('متوسط الشراء', 'Avg buy'), num: true, render: (r) => e8(r.avgBuyRateE8) }, { key: 'so', label: tr('مباع', 'Sold'), num: true, render: (r) => q(r.soldMinor) }, { key: 'as', label: tr('متوسط البيع', 'Avg sell'), num: true, render: (r) => e8(r.avgSellRateE8) }, { key: 'cl', label: tr('ختامي', 'Closing'), num: true, render: (r) => q(r.closingMinor) }, { key: 'p', label: tr('ربح محقق', 'Realised'), num: true, render: (r) => money(r.realisedProfitMinor) }, { key: 'u', label: tr('غير محقق', 'Unrealised'), num: true, render: (r) => (r.unrealisedMinor == null ? '—' : money(r.unrealisedMinor)) }]} />
  </Loading>;
}
