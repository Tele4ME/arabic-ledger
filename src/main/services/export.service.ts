import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db';
import { formatMoney } from '../../shared/money';
import { bad } from './errors';
import type { SettingsService } from './settings.service';
import type { InvoicesService } from './invoices.service';
import type { ReportsService } from './reports.service';
import type { ContactsService } from './contacts.service';

export type Lang = 'ar' | 'en';
export interface Column { label: string; kind: 'text' | 'money' | 'int'; width?: number }
/** One neutral table model feeds both the PDF (HTML) and the Excel writer, so the two can never disagree. */
export interface Table { title: string; subtitle?: string; columns: Column[]; rows: (string | number)[][]; footer?: (string | number)[]; minorUnits: number; currency?: string }

export const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const L = (lang: Lang) => (ar: string, en: string) => (lang === 'ar' ? ar : en);

/** @font-face rules with the fonts embedded as data URIs (the print window has no network and no access to the app's CSS bundle). */
let fontCache: string | null = null;
export function fontCss(appRoot: string): string {
  if (fontCache !== null) return fontCache;
  const faces: string[] = [];
  for (const [fam, w] of [['cairo', 400], ['cairo', 700]] as const) for (const subset of ['arabic', 'latin']) {
    const f = path.join(appRoot, 'node_modules', '@fontsource', fam, 'files', `${fam}-${subset}-${w}-normal.woff2`);
    if (!fs.existsSync(f)) continue;
    const range = subset === 'arabic' ? 'U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF' : 'U+0000-00FF,U+0131,U+0152-0153,U+2000-206F,U+20AC';
    faces.push(`@font-face{font-family:'Cairo';font-weight:${w};src:url(data:font/woff2;base64,${fs.readFileSync(f).toString('base64')}) format('woff2');unicode-range:${range}}`);
  }
  return (fontCache = faces.join('\n'));
}

const BASE_CSS = `
*{box-sizing:border-box} body{font-family:'Cairo','Segoe UI',Tahoma,sans-serif;font-size:11pt;color:#111;margin:0}
h1{font-size:18pt;margin:0 0 4pt} .muted{color:#555;font-size:9.5pt}
table{width:100%;border-collapse:collapse;margin-top:10pt} th,td{padding:5pt 6pt;border-bottom:1px solid #ccc;vertical-align:top}
th{background:#f1f1f1;font-weight:700;text-align:start} td.n,th.n{text-align:end;font-variant-numeric:tabular-nums;white-space:nowrap}
tfoot td{font-weight:700;border-top:2px solid #111;border-bottom:none}
.head{display:flex;justify-content:space-between;gap:16pt;margin-bottom:12pt} .box{border:1px solid #ccc;border-radius:6pt;padding:8pt;min-width:40%}
.totals{margin-top:10pt;margin-inline-start:auto;width:48%} .totals div{display:flex;justify-content:space-between;padding:3pt 0}
.totals .grand{font-weight:700;font-size:13pt;border-top:2px solid #111;margin-top:3pt;padding-top:5pt}
.qr{width:96pt;height:96pt} .qr svg{width:100%;height:100%} @page{size:A4;margin:14mm}`;

const page = (lang: Lang, fonts: string, body: string) =>
  `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><style>${fonts}${BASE_CSS}</style></head><body>${body}</body></html>`;

export const tableHtml = (t: Table, lang: Lang, fonts = ''): string => {
  const cell = (c: Column, v: string | number) => c.kind === 'money' ? `<td class="n">${esc(formatMoney(Number(v), t.minorUnits, lang === 'ar' ? 'ar-SA' : 'en-US'))}</td>`
    : c.kind === 'int' ? `<td class="n">${esc(v)}</td>` : `<td>${esc(v)}</td>`;
  return page(lang, fonts, `<h1>${esc(t.title)}</h1><div class="muted">${esc(t.subtitle ?? '')}${t.currency ? ` · ${esc(t.currency)}` : ''}</div>
<table><thead><tr>${t.columns.map((c) => `<th class="${c.kind === 'text' ? '' : 'n'}">${esc(c.label)}</th>`).join('')}</tr></thead>
<tbody>${t.rows.map((r) => `<tr>${t.columns.map((c, i) => cell(c, r[i] ?? '')).join('')}</tr>`).join('')}</tbody>
${t.footer ? `<tfoot><tr>${t.columns.map((c, i) => cell(c, t.footer![i] ?? '')).join('')}</tr></tfoot>` : ''}</table>`);
};

export interface InvoiceDoc {
  number: string; kind: string; status: string; issueDate: string; dueDate: string | null; currency: string; notes: string; qrBase64: string | null;
  subtotalMinor: number; vatMinor: number; totalMinor: number;
  lines: { description: string; qtyMilli: number; unitPriceMinor: number; discountBp: number; vatBp: number; netMinor: number; vatMinor: number; totalMinor: number }[];
}
export interface Party { name: string; vat?: string | null; address?: string | null }

export function invoiceHtml(inv: InvoiceDoc, seller: Party, buyer: Party, o: { lang: Lang; minorUnits: number; fonts?: string; qrSvg?: string }): string {
  const t = L(o.lang), m = (n: number) => esc(formatMoney(n, o.minorUnits, o.lang === 'ar' ? 'ar-SA' : 'en-US'));
  const title = ({ sales: t('فاتورة ضريبية', 'Tax invoice'), purchase: t('فاتورة مشتريات', 'Purchase invoice'), sales_return: t('إشعار دائن', 'Credit note'), purchase_return: t('إشعار مدين', 'Debit note') } as Record<string, string>)[inv.kind] ?? inv.kind;
  const party = (h: string, p: Party) => `<div class="box"><b>${esc(h)}</b><div>${esc(p.name)}</div>${p.vat ? `<div class="muted">${t('الرقم الضريبي', 'VAT no.')}: ${esc(p.vat)}</div>` : ''}${p.address ? `<div class="muted">${esc(p.address)}</div>` : ''}</div>`;
  return page(o.lang, o.fonts ?? '', `
<div class="head"><div><h1>${esc(title)}</h1><div>${esc(inv.number)}${inv.status === 'void' ? ` — <b>${t('ملغاة', 'VOID')}</b>` : ''}</div>
<div class="muted">${t('التاريخ', 'Date')}: ${esc(inv.issueDate)}${inv.dueDate ? ` · ${t('الاستحقاق', 'Due')}: ${esc(inv.dueDate)}` : ''}</div></div>
${o.qrSvg ? `<div class="qr">${o.qrSvg}</div>` : ''}</div>
<div class="head">${party(t('البائع', 'Seller'), seller)}${party(t('العميل', 'Customer'), buyer)}</div>
<table><thead><tr><th>#</th><th>${t('البيان', 'Description')}</th><th class="n">${t('الكمية', 'Qty')}</th><th class="n">${t('السعر', 'Price')}</th><th class="n">${t('خصم %', 'Disc %')}</th><th class="n">${t('الصافي', 'Net')}</th><th class="n">${t('ض.ق.م %', 'VAT %')}</th><th class="n">${t('الإجمالي', 'Total')}</th></tr></thead>
<tbody>${inv.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.description)}</td><td class="n">${esc(l.qtyMilli / 1000)}</td><td class="n">${m(l.unitPriceMinor)}</td><td class="n">${esc(l.discountBp / 100)}</td><td class="n">${m(l.netMinor)}</td><td class="n">${esc(l.vatBp / 100)}</td><td class="n">${m(l.totalMinor)}</td></tr>`).join('')}</tbody></table>
<div class="totals"><div><span>${t('الإجمالي قبل الضريبة', 'Subtotal')}</span><span>${m(inv.subtotalMinor)}</span></div><div><span>${t('ضريبة القيمة المضافة', 'VAT')}</span><span>${m(inv.vatMinor)}</span></div>
<div class="grand"><span>${t('الإجمالي', 'Total')} (${esc(inv.currency)})</span><span>${m(inv.totalMinor)}</span></div></div>
${inv.notes ? `<p class="muted">${esc(inv.notes)}</p>` : ''}`);
}

/** Report name → neutral table. Only whitelisted reports can be exported (the channel validates the name too). */
export const REPORTS = ['trialBalance', 'incomeStatement', 'balanceSheet', 'vatReturn', 'agedReceivables', 'agedPayables', 'incomeStatementCompare', 'balanceSheetCompare', 'incomeByCostCenter', 'generalLedger', 'cashFlow'] as const;
export interface ReportArgs { fiscalYearId?: number; asOf?: string; from?: string; to?: string; costCenterId?: number; compare?: 'previous' | 'year' | 'custom'; compareFrom?: string; compareTo?: string; accountId?: number }
export type ReportName = (typeof REPORTS)[number];

export class ExportService {
  constructor(private db: DB, private settings: SettingsService, private invoices: InvoicesService, private reports: ReportsService, private contacts: ContactsService, private appRoot: string) {}

  private minorUnitsOf(code: string): number {
    return (this.db.prepare('SELECT minor_units AS m FROM currencies WHERE code = ?').get(code) as { m: number } | undefined)?.m ?? this.settings.base().minorUnits;
  }
  private async qrSvg(tlvBase64: string | null): Promise<string> {
    if (!tlvBase64) return '';
    try { const QR = await import('qrcode'); return await QR.toString(tlvBase64, { type: 'svg', margin: 0 }); } catch { return ''; }   // no QR lib → PDF still prints, without the image
  }
  async invoiceDocument(id: string, lang: Lang): Promise<{ html: string; fileName: string }> {
    const inv = this.invoices.get(id);
    if (inv.status === 'draft') throw bad('Only issued invoices can be exported as PDF');
    const c = this.contacts.get(inv.contactId);
    const html = invoiceHtml(inv as unknown as InvoiceDoc,
      { name: this.settings.get('company_name') ?? '', vat: this.settings.get('company_vat'), address: this.settings.get('company_address') },
      { name: c.nameAr, vat: c.vatNumber, address: c.address },
      { lang, minorUnits: this.minorUnitsOf(inv.currency), fonts: fontCss(this.appRoot), qrSvg: await this.qrSvg(inv.qrBase64) });
    return { html, fileName: `${inv.number}.pdf` };
  }

  /** One A4 page per payslip (a whole run = one file, page break between employees). Draft runs are stamped as drafts. */
  payslipsDocument(sel: { slipId?: number; runId?: number }, lang: Lang): { html: string; fileName: string } {
    const t = L(lang);
    const rows = this.db.prepare(
      `SELECT p.id, p.basic_minor, p.allowances_minor, p.gross_minor, p.employee_insurance_minor ins, p.loan_deduction_minor loan, p.other_deduction_minor other, p.net_minor,
              r.period, r.status, e.code, e.name_ar, e.name_en, e.hire_date
         FROM payslips p JOIN payroll_runs r ON r.id = p.run_id JOIN employees e ON e.id = p.employee_id
        WHERE ${sel.slipId ? 'p.id = ?' : 'p.run_id = ?'} ORDER BY e.code`
    ).all(sel.slipId ?? sel.runId) as { id: number; basic_minor: number; allowances_minor: number; gross_minor: number; ins: number; loan: number; other: number; net_minor: number; period: string; status: string; code: string; name_ar: string; name_en: string | null; hire_date: string }[];
    if (!rows.length) throw bad('Payslip not found');
    const mu = this.settings.base().minorUnits, cur = this.settings.base().code, loc = lang === 'ar' ? 'ar-SA' : 'en-US';
    const m = (v: number) => esc(formatMoney(v, mu, loc));
    const company = esc(this.settings.get('company_name') ?? '');
    const pages = rows.map((p, i) => {
      const ded = [[t('التأمينات الاجتماعية (حصة الموظف)', 'Social insurance (employee share)'), p.ins], [t('قسط السلفة', 'Loan installment'), p.loan], [t('خصومات أخرى', 'Other deductions'), p.other]].filter((x) => (x[1] as number) > 0);
      return `<section style="${i ? 'page-break-before:always;' : ''}position:relative">
<div class="head"><div><h1>${esc(t('قسيمة راتب', 'Payslip'))}</h1><div class="muted">${company}</div></div>
<div class="box"><div><b>${esc(lang === 'ar' ? p.name_ar : p.name_en || p.name_ar)}</b></div><div class="muted">${esc(t('الرمز', 'Code'))}: ${esc(p.code)} · ${esc(t('تاريخ التعيين', 'Hired'))}: ${esc(p.hire_date)}</div><div class="muted">${esc(t('الشهر', 'Period'))}: ${esc(p.period)}${p.status === 'draft' ? ` · <b>${esc(t('مسودة — غير معتمدة', 'DRAFT — not approved'))}</b>` : ''}</div></div></div>
<table><thead><tr><th>${esc(t('الاستحقاقات', 'Earnings'))}</th><th class="n">${esc(cur)}</th></tr></thead><tbody>
<tr><td>${esc(t('الراتب الأساسي', 'Basic salary'))}</td><td class="n">${m(p.basic_minor)}</td></tr><tr><td>${esc(t('البدلات', 'Allowances'))}</td><td class="n">${m(p.allowances_minor)}</td></tr></tbody>
<tfoot><tr><td>${esc(t('إجمالي الاستحقاقات', 'Gross pay'))}</td><td class="n">${m(p.gross_minor)}</td></tr></tfoot></table>
<table><thead><tr><th>${esc(t('الاستقطاعات', 'Deductions'))}</th><th class="n">${esc(cur)}</th></tr></thead><tbody>
${ded.length ? ded.map((d) => `<tr><td>${esc(d[0])}</td><td class="n">${m(d[1] as number)}</td></tr>`).join('') : `<tr><td class="muted">${esc(t('لا يوجد', 'None'))}</td><td class="n"></td></tr>`}</tbody>
<tfoot><tr><td>${esc(t('إجمالي الاستقطاعات', 'Total deductions'))}</td><td class="n">${m(p.ins + p.loan + p.other)}</td></tr></tfoot></table>
<div class="totals"><div class="grand"><span>${esc(t('صافي الراتب', 'Net pay'))}</span><span>${m(p.net_minor)} ${esc(cur)}</span></div></div>
<p class="muted" style="margin-top:28pt">${esc(t('توقيع الموظف', 'Employee signature'))}: ____________________</p></section>`;
    });
    const first = rows[0]!;
    return { html: page(lang, fontCss(this.appRoot), pages.join('')), fileName: sel.slipId ? `payslip-${first.code}-${first.period}.pdf` : `payslips-${first.period}.pdf` };
  }

  table(report: ReportName, o: ReportArgs, lang: Lang): Table {
    const t = L(lang), mu = this.settings.base().minorUnits, cur = this.settings.base().code;
    const name = (ar: string, en: string | null) => (lang === 'ar' ? ar : en || ar);
    const money = (label: string): Column => ({ label, kind: 'money' });
    const ccName = (id?: number) => { if (id == null) return ''; const c = this.db.prepare('SELECT code, name_ar, name_en FROM cost_centers WHERE id = ?').get(id) as { code: string; name_ar: string; name_en: string | null } | undefined; return c ? ` · ${t('مركز التكلفة', 'Cost center')}: ${c.code} ${name(c.name_ar, c.name_en)}` : ''; };
    const pctCell = (v: number | null) => (v == null ? '' : `${v}%`);
    if (report === 'incomeStatementCompare') {
      const r = this.reports.incomeStatementComparative(o);
      const cols: Column[] = [{ label: t('البند', 'Item'), kind: 'text' }, money(`${r.current.from} → ${r.current.to}`), money(`${r.previous.from} → ${r.previous.to}`), money(t('التغير', 'Change')), { label: '%', kind: 'text' }];
      const line = (x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.currentMinor, x.previousMinor, x.changeMinor, pctCell(x.changePct)];
      const tot = (label: string, g: any) => [label, g.currentMinor, g.previousMinor, g.changeMinor, pctCell(g.changePct)];
      return { title: t('قائمة الدخل المقارنة', 'Comparative income statement'), subtitle: `${r.current.from} → ${r.current.to}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur, columns: cols,
        rows: [[t('الإيرادات', 'Revenue'), '', '', '', ''], ...r.revenue.rows.map(line), tot(t('إجمالي الإيرادات', 'Total revenue'), r.revenue), [t('المصروفات', 'Expenses'), '', '', '', ''], ...r.expenses.rows.map(line), tot(t('إجمالي المصروفات', 'Total expenses'), r.expenses)],
        footer: tot(t('صافي الدخل', 'Net income'), r.net) };
    }
    if (report === 'balanceSheetCompare') {
      if (!o.asOf) throw bad('asOf is required');
      const r = this.reports.balanceSheetComparative({ asOf: o.asOf, compareAsOf: o.compareTo, costCenterId: o.costCenterId });
      const cols: Column[] = [{ label: t('البند', 'Item'), kind: 'text' }, money(r.asOf), money(r.compareAsOf), money(t('التغير', 'Change')), { label: '%', kind: 'text' }];
      const line = (x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.currentMinor, x.previousMinor, x.changeMinor, pctCell(x.changePct)];
      const sec = (h: string, g: any) => [[h, '', '', '', ''], ...g.rows.map(line), [`${t('إجمالي', 'Total')} ${h}`, g.currentMinor, g.previousMinor, g.changeMinor, pctCell(g.changePct)]] as (string | number)[][];
      return { title: t('الميزانية العمومية المقارنة', 'Comparative balance sheet'), subtitle: `${r.asOf} / ${r.compareAsOf}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur, columns: cols,
        rows: [...sec(t('الأصول', 'Assets'), r.assets), ...sec(t('الخصوم', 'Liabilities'), r.liabilities), ...sec(t('حقوق الملكية', 'Equity'), r.equity), [t('أرباح الفترة الحالية', 'Current earnings'), r.earnings.currentMinor, r.earnings.previousMinor, r.earnings.changeMinor, pctCell(r.earnings.changePct)]] };
    }
    if (report === 'incomeByCostCenter') {
      const r = this.reports.incomeByCostCenter(o);
      const cols: Column[] = [{ label: t('البند', 'Item'), kind: 'text' }, ...r.columns.map((c) => money(c.id == null ? name(c.nameAr, c.nameEn) : `${c.code} ${name(c.nameAr, c.nameEn)}`)), money(t('الإجمالي', 'Total'))];
      const row = (x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, ...r.columns.map((c) => x.byCenter[c.key] ?? 0), x.totalMinor];
      const tot = (label: string, g: any) => [label, ...r.columns.map((c) => g.totals[c.key] ?? 0), g.totalMinor];
      return { title: t('الدخل حسب مركز التكلفة', 'Income by cost center'), subtitle: `${r.from} → ${r.to}`, minorUnits: mu, currency: cur, columns: cols,
        rows: [[t('الإيرادات', 'Revenue'), ...r.columns.map(() => ''), ''], ...r.revenue.rows.map(row), tot(t('إجمالي الإيرادات', 'Total revenue'), r.revenue), [t('المصروفات', 'Expenses'), ...r.columns.map(() => ''), ''], ...r.expenses.rows.map(row), tot(t('إجمالي المصروفات', 'Total expenses'), r.expenses)],
        footer: [t('صافي الدخل', 'Net income'), ...r.columns.map((c) => r.netByCenter[c.key] ?? 0), r.netMinor] };
    }
    if (report === 'generalLedger') {
      if (!o.accountId) throw bad('accountId is required');
      const r = this.reports.generalLedger({ accountId: o.accountId, fiscalYearId: o.fiscalYearId, from: o.from, to: o.to, costCenterId: o.costCenterId });
      return { title: `${t('كشف حساب', 'Account ledger')} ${r.account.code} ${name(r.account.nameAr, r.account.nameEn)}`, subtitle: `${r.from} → ${r.to}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur,
        columns: [{ label: t('التاريخ', 'Date'), kind: 'text' }, { label: t('القيد', 'Entry'), kind: 'text' }, { label: t('البيان', 'Description'), kind: 'text' }, money(t('مدين', 'Debit')), money(t('دائن', 'Credit')), money(t('الرصيد', 'Balance'))],
        rows: [['', '', t('رصيد أول المدة', 'Opening balance'), '', '', r.openingMinor], ...r.lines.map((x) => [x.date, x.entryNo, x.description, x.debitMinor, x.creditMinor, x.balanceMinor])],
        footer: ['', '', t('الإجمالي', 'Total'), r.totalDebitMinor, r.totalCreditMinor, r.closingMinor] };
    }
    if (report === 'cashFlow') {
      const r = this.reports.cashFlow(o);
      const names: Record<string, string> = { operating: t('أنشطة تشغيلية', 'Operating'), investing: t('أنشطة استثمارية', 'Investing'), financing: t('أنشطة تمويلية', 'Financing') };
      const rows: (string | number)[][] = [[t('رصيد النقدية أول المدة', 'Opening cash'), r.openingCashMinor], ...r.sections.flatMap((s) => [[names[s.key]!, ''], ...s.rows.map((x) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.amountMinor]), [`${t('صافي', 'Net')} ${names[s.key]}`, s.totalMinor]] as (string | number)[][])];
      return { title: t('التدفقات النقدية', 'Cash flow'), subtitle: `${r.from} → ${r.to}`, minorUnits: mu, currency: cur, columns: [{ label: t('البند', 'Item'), kind: 'text' }, money(t('المبلغ', 'Amount'))], rows, footer: [t('رصيد النقدية آخر المدة', 'Closing cash'), r.closingCashMinor] };
    }
    if (report === 'trialBalance') {
      const r = this.reports.trialBalance(o);
      return { title: t('ميزان المراجعة', 'Trial balance'), subtitle: `${t('حتى', 'As of')} ${r.asOf}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur,
        columns: [{ label: t('الرمز', 'Code'), kind: 'text' }, { label: t('الحساب', 'Account'), kind: 'text' }, money(t('مدين', 'Debit')), money(t('دائن', 'Credit'))],
        rows: r.rows.map((x) => [x.code, name(x.nameAr, x.nameEn), x.debitMinor, x.creditMinor]), footer: ['', t('الإجمالي', 'Total'), r.totalDebitMinor, r.totalCreditMinor] };
    }
    if (report === 'incomeStatement') {
      const r = this.reports.incomeStatement(o);
      const rows: (string | number)[][] = [[t('الإيرادات', 'Revenue'), ''], ...r.revenue.rows.map((x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.amountMinor]), [t('إجمالي الإيرادات', 'Total revenue'), r.revenue.total],
        [t('المصروفات', 'Expenses'), ''], ...r.expenses.rows.map((x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.amountMinor]), [t('إجمالي المصروفات', 'Total expenses'), r.expenses.total]];
      return { title: t('قائمة الدخل', 'Income statement'), subtitle: `${r.from} → ${r.to}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur, columns: [{ label: t('البند', 'Item'), kind: 'text' }, money(t('المبلغ', 'Amount'))], rows, footer: [t('صافي الدخل', 'Net income'), r.netIncomeMinor] };
    }
    if (report === 'balanceSheet') {
      const r = this.reports.balanceSheet(o);
      const sec = (h: string, g: any) => [[h, ''], ...g.rows.map((x: any) => [`  ${x.code} ${name(x.nameAr, x.nameEn)}`, x.amountMinor]), [`${t('إجمالي', 'Total')} ${h}`, g.total]] as (string | number)[][];
      return { title: t('الميزانية العمومية', 'Balance sheet'), subtitle: `${t('حتى', 'As of')} ${r.asOf}${ccName(o.costCenterId)}`, minorUnits: mu, currency: cur, columns: [{ label: t('البند', 'Item'), kind: 'text' }, money(t('المبلغ', 'Amount'))],
        rows: [...sec(t('الأصول', 'Assets'), r.assets), ...sec(t('الخصوم', 'Liabilities'), r.liabilities), ...sec(t('حقوق الملكية', 'Equity'), r.equity), [t('أرباح الفترة الحالية', 'Current earnings'), r.currentEarningsMinor]],
        footer: [t('إجمالي الخصوم وحقوق الملكية', 'Total liabilities & equity'), r.totalLiabilitiesAndEquityMinor] };
    }
    if (report === 'vatReturn') {
      if (!o.from || !o.to) throw bad('from and to are required');
      const r = this.reports.vatReturn({ from: o.from, to: o.to });
      const cat = (c: string, bp: number) => ({ standard: `${t('خاضع بنسبة', 'Standard-rated')} ${bp / 100}%`, zero: t('خاضع بنسبة صفر', 'Zero-rated'), exempt: t('معفى', 'Exempt'), out_of_scope: t('خارج النطاق', 'Out of scope') } as Record<string, string>)[c] ?? c;
      const side = (sd: 'output' | 'input') => r.rows.filter((x) => x.side === sd).map((x) => [`${sd === 'output' ? t('مبيعات', 'Sales') : t('مشتريات', 'Purchases')} — ${cat(x.category, x.vatBp)}`, x.documents, x.taxableMinor, x.vatMinor]);
      return { title: t('إقرار ضريبة القيمة المضافة', 'VAT return'), subtitle: `${r.from} → ${r.to}`, minorUnits: mu, currency: cur,
        columns: [{ label: t('البند', 'Item'), kind: 'text' }, { label: t('المستندات', 'Documents'), kind: 'int' }, money(t('الخاضع للضريبة', 'Taxable')), money(t('الضريبة', 'VAT'))],
        rows: [...side('output'), [t('إجمالي المبيعات (مخرجات)', 'Total sales (output)'), r.output.documents, r.output.taxableMinor, r.output.vatMinor], ...side('input'), [t('إجمالي المشتريات (مدخلات)', 'Total purchases (input)'), r.input.documents, r.input.taxableMinor, r.input.vatMinor]],
        footer: [t('صافي المستحق', 'Net payable'), '', '', r.netPayableMinor] };
    }
    const kind = report === 'agedReceivables' ? 'sales' : 'purchase';
    const r = this.reports.ageing({ kind, asOf: o.asOf });
    return { title: kind === 'sales' ? t('أعمار الذمم المدينة', 'Aged receivables') : t('أعمار الذمم الدائنة', 'Aged payables'), subtitle: `${t('حتى', 'As of')} ${r.asOf}`, minorUnits: mu, currency: cur,
      columns: [{ label: t('الطرف', 'Contact'), kind: 'text' }, money(t('حالي', 'Current')), money('1–30'), money('31–60'), money('61–90'), money('90+'), money(t('الإجمالي', 'Total'))],
      rows: r.rows.map((x) => [x.contactName, x.current, x.d1_30, x.d31_60, x.d61_90, x.d90plus, x.totalMinor]),
      footer: [t('الإجمالي', 'Total'), r.totals.current, r.totals.d1_30, r.totals.d31_60, r.totals.d61_90, r.totals.d90plus, r.totals.totalMinor] };
  }
  reportPdfHtml(report: ReportName, o: Parameters<ExportService['table']>[1], lang: Lang) { const t = this.table(report, o, lang); return { html: tableHtml(t, lang, fontCss(this.appRoot)), fileName: `${report}.pdf` }; }

  /** .xlsx with real numbers (not text), right-to-left sheet for Arabic, frozen header, auto-width. */
  async reportXlsx(report: ReportName, o: Parameters<ExportService['table']>[1], lang: Lang): Promise<{ bytes: Uint8Array; fileName: string }> {
    return { bytes: await tableToXlsx(this.table(report, o, lang), lang), fileName: `${report}.xlsx` };
  }
}

export async function tableToXlsx(t: Table, lang: Lang): Promise<Uint8Array> {
  const ExcelJS = (await import('exceljs')).default ?? (await import('exceljs'));
  const wb = new ExcelJS.Workbook(); wb.creator = 'Arabic Ledger';
  const ws = wb.addWorksheet(t.title.slice(0, 31), { views: [{ rightToLeft: lang === 'ar', state: 'frozen', ySplit: 3 }] });
  ws.addRow([t.title]).font = { bold: true, size: 14 };
  ws.addRow([`${t.subtitle ?? ''}${t.currency ? ` · ${t.currency}` : ''}`]);
  const head = ws.addRow(t.columns.map((c) => c.label)); head.font = { bold: true };
  head.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } }; });
  const div = 10 ** t.minorUnits, fmt = `#,##0${t.minorUnits ? '.' + '0'.repeat(t.minorUnits) : ''}`;
  const put = (vals: (string | number)[]) => {
    const row = ws.addRow(vals.map((v, i) => (t.columns[i]?.kind === 'money' && v !== '' ? Number(v) / div : t.columns[i]?.kind === 'int' && v !== '' ? Number(v) : v)));
    t.columns.forEach((c, i) => { if (c.kind === 'money') row.getCell(i + 1).numFmt = fmt; });
    return row;
  };
  t.rows.forEach(put);
  if (t.footer) put(t.footer).font = { bold: true };
  t.columns.forEach((c, i) => { ws.getColumn(i + 1).width = c.width ?? (c.kind === 'text' ? 38 : 18); });
  return new Uint8Array(await wb.xlsx.writeBuffer());
}
