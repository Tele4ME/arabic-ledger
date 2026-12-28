/** Tolerant value parsing for spreadsheets typed by people: Arabic-Indic digits, Arabic separators, many date styles. */
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩', FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
export function normalizeDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (c) => String(AR_DIGITS.indexOf(c))).replace(/[۰-۹]/g, (c) => String(FA_DIGITS.indexOf(c)))
    .replace(/[\u200e\u200f\u202a-\u202e\u00a0\u2009\u202f]/g, (c) => (c === '\u00a0' || c === '\u2009' || c === '\u202f' ? ' ' : ''));
}
export const clean = (v: unknown): string => (v == null ? '' : normalizeDigits(String(v))).replace(/\s+/g, ' ').trim();

/** Returns a canonical plain decimal string ("-1234.5"), or null when the text is not a number. */
export function parseDecimal(raw: unknown): string | null {
  let s = clean(raw);
  if (!s) return null;
  s = s.replace(/٫/g, '.').replace(/٬/g, ',').replace(/\b(?:SAR|USD|AED|SYP|EUR|KWD)\b|[$€£﷼]|ر\.?س\.?|ل\.?س\.?|د\.?إ\.?|ريال|ليرة|دينار|درهم/g, '').replace(/\s/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (!/^[\d.,']+$/.test(s) || !/\d/.test(s)) return null;
  s = s.replace(/'/g, '');
  let intPart: string, frac = '';
  const dots = s.split('.').length - 1, commas = s.split(',').length - 1;
  const groups = (t: string, sep: string) => { const p = t.split(sep); return /^\d{1,3}$/.test(p[0]!) && p.slice(1).every((g) => /^\d{3}$/.test(g)); };
  if (dots && commas) {
    const dec = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
    const decSep = s[dec]!, thSep = decSep === '.' ? ',' : '.';
    const head = s.slice(0, dec), tail = s.slice(dec + 1);
    if (head.includes(decSep) || !groups(head, thSep)) return null;
    intPart = head.replace(/[.,]/g, ''); frac = tail;
  } else if (commas) {
    if (commas > 1 || /^\d{1,3},\d{3}$/.test(s)) { if (!groups(s, ',')) return null; intPart = s.replace(/,/g, ''); }
    else { [intPart, frac] = s.split(',') as [string, string]; }       // "12,5" = 12.5
  } else if (dots) {
    if (dots > 1) { if (!groups(s, '.')) return null; intPart = s.replace(/\./g, ''); }
    else [intPart, frac] = s.split('.') as [string, string];            // "1.234" is read as 1.234 (decimal)
  } else intPart = s;
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(frac)) return null;
  const out = `${intPart || '0'}${frac ? '.' + frac : ''}`.replace(/^0+(?=\d)/, '');
  return (neg && Number(out) !== 0 ? '-' : '') + out;
}

const iso = (y: number, m: number, d: number): string | null => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2200) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};
/** ISO, Y/M/D, D/M/Y (day first: the regional default), "1 January 2026"-style not supported; Excel serial numbers accepted. */
export function parseDate(raw: unknown): string | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : iso(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
  const s = clean(raw);
  if (!s) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return iso(+m[3]!, +m[2]!, +m[1]!);
  if (/^\d{5}$/.test(s)) { const n = Number(s); if (n > 20000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + n * 86400000).toISOString().slice(0, 10); }
  return null;
}
export function parseBool(raw: unknown): boolean | null {
  const s = clean(raw).toLowerCase();
  if (['1', 'true', 'yes', 'y', 'نعم', 'ن', 'صح', 'فعال'].includes(s)) return true;
  if (['0', 'false', 'no', 'n', 'لا', 'خطأ', 'غير فعال'].includes(s)) return false;
  return null;
}
export const stripMarks = (h: string): string => clean(h).toLowerCase().replace(/[\u064b-\u065f\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
