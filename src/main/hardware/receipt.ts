import { formatMoney } from '../../shared/money';
import type { HardwareConfig } from '../../shared/hardware';
import { esc } from '../services/export.service';

export interface ReceiptData {
  company: { name: string; vat?: string | null; address?: string | null; phone?: string | null };
  number: string; date: string; cashier: string; customer?: string | null;
  lines: { name: string; qtyMilli: number; unitPriceMinor: number; totalMinor: number }[];
  subtotalMinor: number; vatMinor: number; totalMinor: number;
  payments: { method: string; amountMinor: number }[];
  changeMinor: number; currency: string; minorUnits: number;
  qrBase64?: string | null; reprint?: boolean; test?: boolean;
}

const METHOD = { cash: ['نقداً', 'Cash'], card: ['بطاقة', 'Card'], bank: ['تحويل', 'Bank'], cheque: ['شيك', 'Cheque'] } as Record<string, [string, string]>;
/** Printable width: the head of a 58 mm roll prints ~48 mm, an 80 mm roll ~72 mm. */
export const printableMm = (paper: 58 | 80) => (paper === 58 ? 48 : 72);
export const mmToMicrons = (mm: number) => Math.round(mm * 1000);

export function receiptHtml(d: ReceiptData, cfg: HardwareConfig['printer'], o: { fonts?: string; qrSvg?: string } = {}): string {
  const ar = cfg.lang === 'ar', t = (a: string, e: string) => (ar ? a : e);
  const loc = `${ar ? 'ar-SA' : 'en-US'}-u-nu-${cfg.digits}`;
  const m = (n: number) => esc(formatMoney(n, d.minorUnits, loc));
  const qty = (q: number) => esc(new Intl.NumberFormat(loc, { maximumFractionDigits: 3 }).format(q / 1000));
  const w = printableMm(cfg.paperMm), small = cfg.paperMm === 58;
  const css = `*{box-sizing:border-box;margin:0;padding:0} @page{size:${cfg.paperMm}mm auto;margin:0}
html,body{background:#fff;color:#000} body{width:${w}mm;margin:0 auto;padding:2mm 0 8mm;font-family:'Cairo','Segoe UI',Tahoma,sans-serif;font-size:${small ? 8.5 : 9.5}pt;line-height:1.35}
.c{text-align:center} .b{font-weight:700} .big{font-size:${small ? 11 : 13}pt} .sep{border-top:1px dashed #000;margin:2mm 0}
.row{display:flex;justify-content:space-between;gap:2mm} .row span:last-child{white-space:nowrap;font-variant-numeric:tabular-nums}
.item{margin:1mm 0} .item .sub{display:flex;justify-content:space-between;color:#000;font-size:${small ? 8 : 9}pt}
.qr{width:${small ? 26 : 32}mm;height:${small ? 26 : 32}mm;margin:2mm auto} .qr svg{width:100%;height:100%} .tag{border:1px solid #000;display:inline-block;padding:0 2mm;margin:1mm 0}`;
  const body = `
<div class="c b big">${esc(d.company.name)}</div>
${d.company.address ? `<div class="c">${esc(d.company.address)}</div>` : ''}${d.company.phone ? `<div class="c" dir="ltr">${esc(d.company.phone)}</div>` : ''}
${d.company.vat ? `<div class="c">${t('الرقم الضريبي', 'VAT no.')}: <span dir="ltr">${esc(d.company.vat)}</span></div>` : ''}
<div class="c b">${t('فاتورة ضريبية مبسّطة', 'Simplified tax invoice')}</div>
${d.test ? `<div class="c"><span class="tag">${t('صفحة اختبار', 'TEST PAGE')}</span></div>` : ''}${d.reprint ? `<div class="c"><span class="tag">${t('نسخة مكررة', 'DUPLICATE')}</span></div>` : ''}
<div class="sep"></div>
<div class="row"><span>${t('الرقم', 'No.')}</span><span dir="ltr">${esc(d.number)}</span></div>
<div class="row"><span>${t('التاريخ', 'Date')}</span><span dir="ltr">${esc(d.date)}</span></div>
<div class="row"><span>${t('الكاشير', 'Cashier')}</span><span>${esc(d.cashier)}</span></div>
${d.customer ? `<div class="row"><span>${t('العميل', 'Customer')}</span><span>${esc(d.customer)}</span></div>` : ''}
<div class="sep"></div>
${d.lines.map((l) => `<div class="item"><div>${esc(l.name)}</div><div class="sub"><span>${qty(l.qtyMilli)} × ${m(l.unitPriceMinor)}</span><span class="b">${m(l.totalMinor)}</span></div></div>`).join('')}
<div class="sep"></div>
<div class="row"><span>${t('المجموع قبل الضريبة', 'Subtotal')}</span><span>${m(d.subtotalMinor)}</span></div>
<div class="row"><span>${t('ضريبة القيمة المضافة', 'VAT')}</span><span>${m(d.vatMinor)}</span></div>
<div class="row b big"><span>${t('الإجمالي', 'Total')} ${esc(d.currency)}</span><span>${m(d.totalMinor)}</span></div>
<div class="sep"></div>
${d.payments.map((p) => `<div class="row"><span>${esc((METHOD[p.method] ?? [p.method, p.method])[ar ? 0 : 1])}</span><span>${m(p.amountMinor)}</span></div>`).join('')}
${d.changeMinor > 0 ? `<div class="row b"><span>${t('الباقي', 'Change')}</span><span>${m(d.changeMinor)}</span></div>` : ''}
${cfg.showQr && o.qrSvg ? `<div class="qr">${o.qrSvg}</div>` : ''}
${cfg.footer ? `<div class="sep"></div><div class="c">${esc(cfg.footer)}</div>` : ''}`;
  return `<!doctype html><html lang="${cfg.lang}" dir="${ar ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:"><style>${o.fonts ?? ''}${css}</style></head><body>${body}</body></html>`;
}

export const sampleReceipt = (company: ReceiptData['company'], currency: string, minorUnits: number): ReceiptData => ({
  company, number: 'TEST-0001', date: new Date().toISOString().slice(0, 16).replace('T', ' '), cashier: 'Test', test: true, currency, minorUnits,
  lines: [{ name: 'قهوة عربية / Arabic coffee', qtyMilli: 2000, unitPriceMinor: 1500 * 10 ** (minorUnits - 2), totalMinor: 3450 * 10 ** (minorUnits - 2) }],
  subtotalMinor: 3000 * 10 ** (minorUnits - 2), vatMinor: 450 * 10 ** (minorUnits - 2), totalMinor: 3450 * 10 ** (minorUnits - 2),
  payments: [{ method: 'cash', amountMinor: 4000 * 10 ** (minorUnits - 2) }], changeMinor: 550 * 10 ** (minorUnits - 2)
});
