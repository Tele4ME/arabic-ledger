import { useState, type ReactNode } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { Btn, Loading, SelectInput, Table, Tabs, TextInput, downloadText, today, useAct, useApp, useLoad, type Row, useCall } from '../ui';

type Key = 'tb' | 'is' | 'bs' | 'gl' | 'cf' | 'vat' | 'ageS' | 'ageP' | 'bud' | 'isc' | 'bsc' | 'cc';
interface Out { node: ReactNode; csv: (string | number)[][] }

type ExportName = 'trialBalance' | 'incomeStatement' | 'balanceSheet' | 'vatReturn' | 'agedReceivables' | 'agedPayables' | 'incomeStatementCompare' | 'balanceSheetCompare' | 'incomeByCostCenter' | 'generalLedger' | 'cashFlow';
const EXPORTABLE: Partial<Record<Key, ExportName>> =
  { tb: 'trialBalance', is: 'incomeStatement', bs: 'balanceSheet', vat: 'vatReturn', ageS: 'agedReceivables', ageP: 'agedPayables', isc: 'incomeStatementCompare', bsc: 'balanceSheetCompare', cc: 'incomeByCostCenter', gl: 'generalLedger', cf: 'cashFlow' };
const ASOF: Key[] = ['tb', 'bs', 'bsc', 'ageS', 'ageP'];
const CC_FILTER: Key[] = ['tb', 'is', 'bs', 'gl', 'isc', 'bsc'];

export function ReportsPage() {
  const { tr, lang, money, base, notify } = useApp(); const act = useAct();
  const years = useLoad<Row[]>(() => call('periods:list'), []);
  const accounts = useCall<Row[]>('accounts:list');
  const centers = useCall<Row[]>('costCenters:list');
  const [cc, setCc] = useState(''); const [cmp, setCmp] = useState<'previous' | 'year'>('previous');
  const [key, setKey] = useState<Key>('tb');
  const [fy, setFy] = useState(''); const [from, setFrom] = useState(''); const [to, setTo] = useState(''); const [acc, setAcc] = useState('');
  const [out, setOut] = useState<Out | null>(null); const [title, setTitle] = useState('');
  const mu = base.minorUnits; const d = (m: number) => toDecimalString(m, mu);
  const name = (r: Row) => (lang === 'ar' ? r.nameAr : r.nameEn || r.nameAr);

  const amountTable = (rows: Row[], total: number, label: string): Out => ({
    node: <Table rows={rows} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name }, { key: 'amountMinor', label: label, num: true, render: (r) => money(r.amountMinor) }]}
      foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(total)}</td></tr>} />,
    csv: [[tr('الرمز', 'Code'), tr('الحساب', 'Account'), label], ...rows.map((r) => [r.code, name(r), d(r.amountMinor)]), ['', tr('الإجمالي', 'Total'), d(total)]]
  });

  /** Same filters as the on-screen report, re-run in the main process for the PDF/Excel file. */
  const exportArgs = () => ({ report: EXPORTABLE[key], lang, fiscalYearId: fy ? Number(fy) : undefined, from: from || undefined, to: to || undefined, asOf: to || undefined,
    costCenterId: CC_FILTER.includes(key) && cc ? Number(cc) : undefined, compare: cmp, accountId: acc ? Number(acc) : undefined });
  const run = async () => {
    const base_ = { fiscalYearId: fy ? Number(fy) : undefined, from: from || undefined, to: to || undefined, costCenterId: CC_FILTER.includes(key) && cc ? Number(cc) : undefined };
    const res = await act(async (): Promise<Out> => {
      if (key === 'tb') {
        const r = await call('reports:trialBalance', { fiscalYearId: base_.fiscalYearId, asOf: to || undefined, costCenterId: base_.costCenterId });
        setTitle(tr('ميزان المراجعة', 'Trial balance') + ` — ${r.asOf}`);
        return { node: <><Table rows={r.rows} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name },
          { key: 'd', label: tr('مدين', 'Debit'), num: true, render: (x) => (x.debitMinor ? money(x.debitMinor) : '') }, { key: 'c', label: tr('دائن', 'Credit'), num: true, render: (x) => (x.creditMinor ? money(x.creditMinor) : '') }]}
          foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(r.totalDebitMinor)}</td><td className="num">{money(r.totalCreditMinor)}</td></tr>} />
          <p className={r.balanced ? 'ok' : 'error'}>{r.balanced ? tr('الميزان متوازن', 'Balanced') : tr('الميزان غير متوازن', 'Out of balance')}</p></>,
          csv: [[tr('الرمز', 'Code'), tr('الحساب', 'Account'), tr('مدين', 'Debit'), tr('دائن', 'Credit')], ...r.rows.map((x: Row) => [x.code, name(x), d(x.debitMinor), d(x.creditMinor)])] };
      }
      if (key === 'is') {
        const r = await call('reports:incomeStatement', base_);
        setTitle(`${tr('قائمة الدخل', 'Income statement')} — ${r.from} → ${r.to}`);
        const a = amountTable(r.revenue.rows, r.revenue.total, tr('الإيرادات', 'Revenue')), b = amountTable(r.expenses.rows, r.expenses.total, tr('المصروفات', 'Expenses'));
        return { node: <><h4>{tr('الإيرادات', 'Revenue')}</h4>{a.node}<h4>{tr('المصروفات', 'Expenses')}</h4>{b.node}<p className={`big ${r.netIncomeMinor >= 0 ? 'ok' : 'error'}`}>{tr('صافي الدخل', 'Net income')}: {money(r.netIncomeMinor)}</p></>,
          csv: [...a.csv, [], ...b.csv, [], ['', tr('صافي الدخل', 'Net income'), d(r.netIncomeMinor)]] };
      }
      if (key === 'bs') {
        const r = await call('reports:balanceSheet', { fiscalYearId: base_.fiscalYearId, asOf: to || undefined, costCenterId: base_.costCenterId });
        setTitle(`${tr('الميزانية العمومية', 'Balance sheet')} — ${r.asOf}`);
        const a = amountTable(r.assets.rows, r.assets.total, tr('الأصول', 'Assets')), l = amountTable(r.liabilities.rows, r.liabilities.total, tr('الخصوم', 'Liabilities')), e = amountTable(r.equity.rows, r.equity.total, tr('حقوق الملكية', 'Equity'));
        return { node: <><h4>{tr('الأصول', 'Assets')}</h4>{a.node}<h4>{tr('الخصوم', 'Liabilities')}</h4>{l.node}<h4>{tr('حقوق الملكية', 'Equity')}</h4>{e.node}
          <p>{tr('أرباح الفترة الحالية', 'Current-period earnings')}: {money(r.currentEarningsMinor)}</p><p>{tr('إجمالي الخصوم وحقوق الملكية', 'Total liabilities & equity')}: {money(r.totalLiabilitiesAndEquityMinor)}</p>
          <p className={r.balanced ? 'ok' : 'error'}>{r.balanced ? tr('الميزانية متوازنة', 'Balanced') : tr('الميزانية غير متوازنة', 'Out of balance')}</p></>,
          csv: [...a.csv, [], ...l.csv, [], ...e.csv, [], ['', tr('أرباح الفترة', 'Current earnings'), d(r.currentEarningsMinor)]] };
      }
      if (key === 'gl') {
        if (!acc) throw new Error(tr('اختر حسابًا', 'Pick an account'));
        const r = await call('reports:generalLedger', { accountId: Number(acc), ...base_ });
        setTitle(`${tr('كشف حساب', 'Account ledger')} — ${r.account.code} ${name(r.account)}`);
        return { node: <Table rows={r.lines} cols={[{ key: 'date', label: tr('التاريخ', 'Date') }, { key: 'entryNo', label: tr('القيد', 'Entry') }, { key: 'description', label: tr('البيان', 'Description') },
          { key: 'd', label: tr('مدين', 'Debit'), num: true, render: (x) => (x.debitMinor ? money(x.debitMinor) : '') }, { key: 'c', label: tr('دائن', 'Credit'), num: true, render: (x) => (x.creditMinor ? money(x.creditMinor) : '') }, { key: 'b', label: tr('الرصيد', 'Balance'), num: true, render: (x) => money(x.balanceMinor) }]}
          foot={<><tr><td colSpan={5}>{tr('رصيد أول المدة', 'Opening balance')}</td><td className="num">{money(r.openingMinor)}</td></tr><tr><td colSpan={3}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(r.totalDebitMinor)}</td><td className="num">{money(r.totalCreditMinor)}</td><td className="num">{money(r.closingMinor)}</td></tr></>} />,
          csv: [[tr('التاريخ', 'Date'), tr('القيد', 'Entry'), tr('البيان', 'Description'), tr('مدين', 'Debit'), tr('دائن', 'Credit'), tr('الرصيد', 'Balance')], ['', '', tr('رصيد أول المدة', 'Opening'), '', '', d(r.openingMinor)], ...r.lines.map((x: Row) => [x.date, x.entryNo, x.description, d(x.debitMinor), d(x.creditMinor), d(x.balanceMinor)])] };
      }
      if (key === 'cf') {
        const r = await call('reports:cashFlow', base_);
        setTitle(`${tr('التدفقات النقدية', 'Cash flow')} — ${r.from} → ${r.to}`);
        const names: Record<string, string> = { operating: tr('أنشطة تشغيلية', 'Operating'), investing: tr('أنشطة استثمارية', 'Investing'), financing: tr('أنشطة تمويلية', 'Financing') };
        const secs = r.sections.map((s: Row) => ({ s, o: amountTable(s.rows, s.totalMinor, names[s.key] as string) }));
        return { node: <><p>{tr('رصيد النقدية أول المدة', 'Opening cash')}: {money(r.openingCashMinor)}</p>{secs.map(({ s, o }: Row) => <div key={s.key}><h4>{names[s.key]}</h4>{o.node}</div>)}
          <p>{tr('صافي التغير', 'Net change')}: {money(r.netChangeMinor)} · {tr('رصيد النقدية آخر المدة', 'Closing cash')}: {money(r.closingCashMinor)}</p><p className={r.reconciled ? 'ok' : 'error'}>{r.reconciled ? tr('مطابق لأرصدة النقدية', 'Reconciles to cash balances') : tr('غير مطابق', 'Does not reconcile')}</p></>,
          csv: [...secs.flatMap(({ o }: Row) => [...o.csv, []]), [tr('صافي التغير', 'Net change'), d(r.netChangeMinor)]] };
      }
      if (key === 'vat') {
        const r = await call('reports:vatReturn', { from: from || `${today().slice(0, 4)}-01-01`, to: to || today() });
        setTitle(`${tr('إقرار ضريبة القيمة المضافة', 'VAT return')} — ${r.from} → ${r.to}`);
        const cat = (x: Row) => (x.category === 'standard' ? `${tr('خاضع', 'Standard')} ${x.vatBp / 100}%` : x.category === 'zero' ? tr('صفري', 'Zero-rated') : x.category === 'exempt' ? tr('معفى', 'Exempt') : tr('خارج النطاق', 'Out of scope'));
        const rows = [...r.rows.filter((x: Row) => x.side === 'output').map((x: Row) => ({ k: `${tr('مبيعات', 'Sales')} — ${cat(x)}`, t: x.taxableMinor, v: x.vatMinor, n: x.documents })), { k: tr('إجمالي المبيعات', 'Total sales'), t: r.output.taxableMinor, v: r.output.vatMinor, n: r.output.documents },
          ...r.rows.filter((x: Row) => x.side === 'input').map((x: Row) => ({ k: `${tr('مشتريات', 'Purchases')} — ${cat(x)}`, t: x.taxableMinor, v: x.vatMinor, n: x.documents })), { k: tr('إجمالي المشتريات', 'Total purchases'), t: r.input.taxableMinor, v: r.input.vatMinor, n: r.input.documents }];
        return { node: <><Table rows={rows} cols={[{ key: 'k', label: '' }, { key: 'n', label: tr('عدد المستندات', 'Documents'), num: true }, { key: 't', label: tr('المبلغ الخاضع', 'Taxable'), num: true, render: (x) => money(x.t) }, { key: 'v', label: tr('الضريبة', 'VAT'), num: true, render: (x) => money(x.v) }]} />
          <p className="big">{r.netPayableMinor >= 0 ? tr('الضريبة المستحقة للسداد', 'VAT payable') : tr('ضريبة مستردة', 'VAT refundable')}: {money(Math.abs(r.netPayableMinor))}</p></>,
          csv: [['', 'Documents', 'Taxable', 'VAT'], ...rows.map((x) => [x.k, x.n, d(x.t), d(x.v)]), [tr('الصافي', 'Net payable'), '', '', d(r.netPayableMinor)]] };
      }
      if (key === 'isc') {
        const r = await call('reports:incomeStatementCompare', { ...base_, compare: cmp });
        setTitle(`${tr('قائمة الدخل المقارنة', 'Comparative income statement')} — ${r.current.from} → ${r.current.to} / ${r.previous.from} → ${r.previous.to}`);
        const pct = (v: number | null) => (v == null ? '' : `${v}%`);
        const sec = (label: string, g: Row) => <><h4>{label}</h4><Table rows={g.rows} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name },
          { key: 'c', label: `${r.current.from} → ${r.current.to}`, num: true, render: (x) => money(x.currentMinor) }, { key: 'p', label: `${r.previous.from} → ${r.previous.to}`, num: true, render: (x) => money(x.previousMinor) },
          { key: 'd', label: tr('التغير', 'Change'), num: true, render: (x) => money(x.changeMinor) }, { key: 'pc', label: '%', num: true, render: (x) => pct(x.changePct) }]}
          foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(g.currentMinor)}</td><td className="num">{money(g.previousMinor)}</td><td className="num">{money(g.changeMinor)}</td><td className="num">{pct(g.changePct)}</td></tr>} /></>;
        const csvSec = (g: Row) => g.rows.map((x: Row) => [x.code, name(x), d(x.currentMinor), d(x.previousMinor), d(x.changeMinor), pct(x.changePct)]);
        return { node: <>{sec(tr('الإيرادات', 'Revenue'), r.revenue)}{sec(tr('المصروفات', 'Expenses'), r.expenses)}<p className={`big ${r.net.currentMinor >= 0 ? 'ok' : 'error'}`}>{tr('صافي الدخل', 'Net income')}: {money(r.net.currentMinor)} ({tr('السابق', 'previous')} {money(r.net.previousMinor)}, {pct(r.net.changePct)})</p></>,
          csv: [['Code', 'Account', 'Current', 'Previous', 'Change', '%'], ...csvSec(r.revenue), ...csvSec(r.expenses), ['', tr('صافي الدخل', 'Net income'), d(r.net.currentMinor), d(r.net.previousMinor), d(r.net.changeMinor), pct(r.net.changePct)]] };
      }
      if (key === 'bsc') {
        if (!to) throw new Error(tr('حدد تاريخ "حتى"', 'Pick the "as of" date'));
        const r = await call('reports:balanceSheetCompare', { asOf: to, costCenterId: base_.costCenterId });
        setTitle(`${tr('الميزانية المقارنة', 'Comparative balance sheet')} — ${r.asOf} / ${r.compareAsOf}`);
        const pct = (v: number | null) => (v == null ? '' : `${v}%`);
        const sec = (label: string, g: Row) => <><h4>{label}</h4><Table rows={g.rows} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name },
          { key: 'c', label: r.asOf, num: true, render: (x) => money(x.currentMinor) }, { key: 'p', label: r.compareAsOf, num: true, render: (x) => money(x.previousMinor) }, { key: 'd', label: tr('التغير', 'Change'), num: true, render: (x) => money(x.changeMinor) }, { key: 'pc', label: '%', num: true, render: (x) => pct(x.changePct) }]}
          foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td><td className="num">{money(g.currentMinor)}</td><td className="num">{money(g.previousMinor)}</td><td className="num">{money(g.changeMinor)}</td><td className="num">{pct(g.changePct)}</td></tr>} /></>;
        return { node: <>{sec(tr('الأصول', 'Assets'), r.assets)}{sec(tr('الخصوم', 'Liabilities'), r.liabilities)}{sec(tr('حقوق الملكية', 'Equity'), r.equity)}<p className={r.balanced ? 'ok' : 'error'}>{r.balanced ? tr('متوازنة في التاريخين', 'Balanced on both dates') : tr('غير متوازنة', 'Out of balance')}</p></>,
          csv: [['Code', 'Account', r.asOf, r.compareAsOf, 'Change'], ...[r.assets, r.liabilities, r.equity].flatMap((g: Row) => g.rows.map((x: Row) => [x.code, name(x), d(x.currentMinor), d(x.previousMinor), d(x.changeMinor)]))] };
      }
      if (key === 'cc') {
        const r = await call('reports:incomeByCostCenter', base_);
        setTitle(`${tr('الدخل حسب مركز التكلفة', 'Income by cost center')} — ${r.from} → ${r.to}`);
        const head = [{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name }, ...r.columns.map((c: Row) => ({ key: c.key, label: c.id == null ? tr('غير موزّع', 'Unassigned') : `${c.code} ${name(c)}`, num: true, render: (x: Row) => money(x.byCenter[c.key] ?? 0) })), { key: 't', label: tr('الإجمالي', 'Total'), num: true, render: (x: Row) => money(x.totalMinor) }];
        const sec = (label: string, g: Row) => <><h4>{label}</h4><Table rows={g.rows} cols={head} foot={<tr><td colSpan={2}>{tr('الإجمالي', 'Total')}</td>{r.columns.map((c: Row) => <td key={c.key} className="num">{money(g.totals[c.key] ?? 0)}</td>)}<td className="num">{money(g.totalMinor)}</td></tr>} /></>;
        return { node: <>{sec(tr('الإيرادات', 'Revenue'), r.revenue)}{sec(tr('المصروفات', 'Expenses'), r.expenses)}<p className="big">{tr('صافي الدخل', 'Net income')}: {money(r.netMinor)}</p></>,
          csv: [['Code', 'Account', ...r.columns.map((c: Row) => c.code || 'unassigned'), 'Total'], ...[r.revenue, r.expenses].flatMap((g: Row) => g.rows.map((x: Row) => [x.code, name(x), ...r.columns.map((c: Row) => d(x.byCenter[c.key] ?? 0)), d(x.totalMinor)]))] };
      }
      if (key === 'ageS' || key === 'ageP') {
        const r = await call('reports:ageing', { kind: key === 'ageS' ? 'sales' : 'purchase', asOf: to || undefined });
        setTitle(`${key === 'ageS' ? tr('أعمار الذمم المدينة', 'Receivables ageing') : tr('أعمار الذمم الدائنة', 'Payables ageing')} — ${r.asOf}`);
        const cols = [['current', tr('غير مستحق', 'Current')], ['d1_30', '1–30'], ['d31_60', '31–60'], ['d61_90', '61–90'], ['d90plus', '90+'], ['totalMinor', tr('الإجمالي', 'Total')]] as const;
        return { node: <Table rows={r.rows} cols={[{ key: 'contactName', label: tr('الجهة', 'Contact') }, ...cols.map(([k, l]) => ({ key: k, label: l, num: true, render: (x: Row) => (x[k] ? money(x[k]) : '') }))]}
          foot={<tr><td>{tr('الإجمالي', 'Total')}</td>{cols.map(([k]) => <td key={k} className="num">{money(r.totals[k])}</td>)}</tr>} />,
          csv: [[tr('الجهة', 'Contact'), ...cols.map(([, l]) => l)], ...r.rows.map((x: Row) => [x.contactName, ...cols.map(([k]) => d(x[k]))])] };
      }
      const r = await call('reports:budgetVariance', base_);
      setTitle(tr('الموازنة مقابل الفعلي', 'Budget vs actual'));
      return { node: <Table rows={r.rows} cols={[{ key: 'code', label: tr('الرمز', 'Code') }, { key: 'n', label: tr('الحساب', 'Account'), render: name }, { key: 'b', label: tr('الموازنة', 'Budget'), num: true, render: (x) => money(x.budgetMinor) },
        { key: 'a', label: tr('الفعلي', 'Actual'), num: true, render: (x) => money(x.actualMinor) }, { key: 'v', label: tr('الفرق', 'Variance'), num: true, render: (x) => money(x.varianceMinor) }, { key: 'p', label: '%', num: true, render: (x) => (x.variancePct == null ? '' : `${x.variancePct}%`) }]} />,
        csv: [['Code', 'Account', 'Budget', 'Actual', 'Variance'], ...r.rows.map((x: Row) => [x.code, name(x), d(x.budgetMinor), d(x.actualMinor), d(x.varianceMinor)])] };
    });
    if (res) setOut(res);
  };

  const tabs: { key: Key; label: string }[] = [
    { key: 'tb', label: tr('ميزان المراجعة', 'Trial balance') }, { key: 'is', label: tr('قائمة الدخل', 'Income') }, { key: 'bs', label: tr('الميزانية', 'Balance sheet') },
    { key: 'gl', label: tr('كشف حساب', 'Ledger') }, { key: 'cf', label: tr('التدفقات النقدية', 'Cash flow') }, { key: 'vat', label: tr('ضريبة القيمة المضافة', 'VAT') },
    { key: 'isc', label: tr('دخل مقارن', 'Income compare') }, { key: 'bsc', label: tr('ميزانية مقارنة', 'Balance compare') }, { key: 'cc', label: tr('مراكز التكلفة', 'Cost centers') },
    { key: 'ageS', label: tr('أعمار العملاء', 'AR ageing') }, { key: 'ageP', label: tr('أعمار الموردين', 'AP ageing') }, { key: 'bud', label: tr('الموازنة', 'Budget') }];
  return <section><h2>{tr('التقارير', 'Reports')}</h2>
    <Tabs tabs={tabs} active={key} onChange={(k) => { setKey(k as Key); setOut(null); }} />
    <Loading loading={years.loading || accounts.loading || centers.loading} error={years.error ?? accounts.error ?? centers.error}>
      <div className="filters">
        <SelectInput label={tr('السنة المالية', 'Fiscal year')} value={fy} onChange={setFy} empty={tr('الحالية', 'Current')} options={(years.data ?? []).map((y) => ({ value: String(y.id), label: y.name }))} />
        <TextInput label={ASOF.includes(key) ? tr('حتى تاريخ', 'As of') : tr('من', 'From')} type="date" value={ASOF.includes(key) ? to : from} onChange={ASOF.includes(key) ? setTo : setFrom} />
        {!ASOF.includes(key) && <TextInput label={tr('إلى', 'To')} type="date" value={to} onChange={setTo} />}
        {key === 'isc' && <SelectInput label={tr('المقارنة مع', 'Compare with')} value={cmp} onChange={(v) => setCmp(v as 'previous' | 'year')} options={[{ value: 'previous', label: tr('الفترة السابقة', 'Previous period') }, { value: 'year', label: tr('نفس الفترة من السنة السابقة', 'Same period last year') }]} />}
        {CC_FILTER.includes(key) && <SelectInput label={tr('مركز التكلفة', 'Cost center')} value={cc} onChange={setCc} empty={tr('الكل', 'All')} options={(centers.data ?? []).map((c) => ({ value: String(c.id), label: `${c.code} ${c.nameAr}` }))} />}
        {key === 'gl' && <SelectInput label={tr('الحساب', 'Account')} value={acc} onChange={setAcc} empty="—" options={(accounts.data ?? []).filter((a) => a.isPostable).map((a) => ({ value: String(a.id), label: `${a.code} ${a.nameAr}` }))} />}
        <Btn kind="primary" onClick={() => void run()}>{tr('عرض', 'Run')}</Btn>
        {out && <><Btn onClick={() => window.print()}>{tr('طباعة', 'Print')}</Btn>{EXPORTABLE[key] && <>
          <Btn onClick={() => void act(async () => { const r = await call<{ saved: string | null }>('export:reportPdf', exportArgs()); if (r.saved) notify(r.saved); })}>PDF</Btn>
          <Btn onClick={() => void act(async () => { const r = await call<{ saved: string | null }>('export:reportXlsx', exportArgs()); if (r.saved) notify(r.saved); })}>Excel</Btn></>}<Btn onClick={() => downloadText(`${key}-report.csv`, '\uFEFF' + out.csv.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n'))}>CSV</Btn></>}
      </div>
      {out && <div className="report"><h3>{title}</h3>{out.node}</div>}
    </Loading></section>;
}
