import { call } from '../api';
import { Loading, useApp, useLoad, type Row } from '../ui';

function Kpi({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'bad' }) {
  return <div className="kpi"><span>{label}</span><strong className={tone ?? ''}>{value}</strong></div>;
}

export function DashboardPage() {
  const { tr, money } = useApp();
  const { data: d, error, loading } = useLoad<Row>(() => call('reports:dashboard'), []);
  return <section><h2>{tr('لوحة المؤشرات', 'Dashboard')}</h2>
    <Loading loading={loading} error={error}>{d && <>
      <p className="muted">{d.fiscalYear.name} · {tr('حتى', 'as of')} {d.asOf}</p>
      <div className="kpis">
        <Kpi label={tr('النقدية والبنوك', 'Cash & bank')} value={money(d.cashMinor)} />
        <Kpi label={tr('الذمم المدينة', 'Receivables')} value={money(d.receivableMinor)} />
        <Kpi label={tr('الذمم الدائنة', 'Payables')} value={money(d.payableMinor)} />
        <Kpi label={tr('الإيرادات', 'Revenue')} value={money(d.revenueMinor)} />
        <Kpi label={tr('المصروفات', 'Expenses')} value={money(d.expensesMinor)} />
        <Kpi label={tr('صافي الدخل', 'Net income')} value={money(d.netIncomeMinor)} tone={d.netIncomeMinor >= 0 ? 'good' : 'bad'} />
        <Kpi label={tr('فواتير متأخرة', 'Overdue invoices')} value={`${d.overdueInvoices} · ${money(d.overdueAmountMinor)}`} tone={d.overdueInvoices ? 'bad' : undefined} />
        <Kpi label={tr('أصناف تحت حد الطلب', 'Low-stock items')} value={String(d.lowStockItems)} tone={d.lowStockItems ? 'bad' : undefined} />
      </div>
      <MonthlyChart data={d.monthly} />
    </>}</Loading></section>;
}

function MonthlyChart({ data }: { data: { month: string; revenueMinor: number; expensesMinor: number }[] }) {
  const { tr } = useApp();
  if (!data.length) return <p className="muted">{tr('لا توجد حركة بعد.', 'No activity yet.')}</p>;
  const max = Math.max(1, ...data.flatMap((m) => [m.revenueMinor, m.expensesMinor]));
  const w = 56, h = 160;
  return <figure className="chart"><figcaption>{tr('الإيرادات مقابل المصروفات شهريًا', 'Revenue vs expenses by month')}</figcaption>
    <svg viewBox={`0 0 ${data.length * w + 10} ${h + 28}`} role="img" aria-label={tr('رسم بياني شهري', 'Monthly chart')} style={{ direction: 'ltr' }}>
      {data.map((m, i) => <g key={m.month} transform={`translate(${i * w + 10},0)`}>
        <rect x="0" y={h - (m.revenueMinor / max) * h} width="20" height={(m.revenueMinor / max) * h} className="bar-rev" />
        <rect x="23" y={h - (m.expensesMinor / max) * h} width="20" height={(m.expensesMinor / max) * h} className="bar-exp" />
        <text x="21" y={h + 16} textAnchor="middle" fontSize="11" className="axis">{m.month.slice(5)}</text></g>)}
    </svg>
    <div className="legend"><span className="sw rev" />{tr('إيرادات', 'Revenue')} <span className="sw exp" />{tr('مصروفات', 'Expenses')}</div></figure>;
}
