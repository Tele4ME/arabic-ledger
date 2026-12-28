/** Money = integer minor units. All parsing, rounding, conversion and formatting goes through here. */

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXT_ARABIC_INDIC = '۰۱۲۳۴۵۶۷۸۹';
export const RATE_ONE = 100_000_000; // exchange rates are integers scaled by 1e8

export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXT_ARABIC_INDIC.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/[٬,\s]/g, '');
}

export function parseMoney(input: string, minorUnits = 2): number {
  const s = normalizeDigits(String(input).trim());
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Invalid amount: "${input}"`);
  const whole = m[1] as string;
  const frac = m[2] ?? '';
  if (frac.length > minorUnits) throw new Error(`Too many decimals (max ${minorUnits}): "${input}"`);
  const minor = Number(whole) * 10 ** minorUnits + Number(frac.padEnd(minorUnits, '0') || '0');
  if (!Number.isSafeInteger(minor)) throw new Error(`Amount too large: "${input}"`);
  return minor;
}

export function parseRate(input: string): number {
  const s = normalizeDigits(String(input).trim());
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(s);
  if (!m) throw new Error(`Invalid exchange rate: "${input}"`);
  const rate = Number(m[1]) * RATE_ONE + Number((m[2] ?? '').padEnd(8, '0') || '0');
  if (!Number.isSafeInteger(rate) || rate <= 0) throw new Error(`Invalid exchange rate: "${input}"`);
  return rate;
}

export function toDecimalString(minor: number, minorUnits = 2): string {
  const neg = minor < 0;
  const s = String(Math.abs(minor)).padStart(minorUnits + 1, '0');
  const whole = s.slice(0, s.length - minorUnits);
  const frac = s.slice(s.length - minorUnits);
  return `${neg ? '-' : ''}${whole}${minorUnits ? '.' + frac : ''}`;
}

/** Display only — never feed the result back into arithmetic. */
export function formatMoney(minor: number, minorUnits = 2, locale = 'ar-SA'): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: minorUnits, maximumFractionDigits: minorUnits })
    .format(minor / 10 ** minorUnits);
}

/** Integer division rounding half away from zero (BigInt-safe). */
export function roundDiv(num: bigint, den: bigint): number {
  if (den === 0n) throw new Error('Division by zero');
  let q = num / den;
  const r = num % den;
  const absR = r < 0n ? -r : r;
  const absD = den < 0n ? -den : den;
  if (absR * 2n >= absD) q += (num < 0n) !== (den < 0n) ? -1n : 1n;
  const n = Number(q);
  if (!Number.isSafeInteger(n)) throw new Error('Amount overflow');
  return n;
}

export const mulDivRound = (a: number, b: number, c: number): number => roundDiv(BigInt(a) * BigInt(b), BigInt(c));

/** Converts minor units of one currency into another at rate_e8 (units of target per 1 source, ×1e8). */
export function fxConvert(amount: number, fromMinorUnits: number, toMinorUnits: number, rateE8: number): number {
  const d = toMinorUnits - fromMinorUnits;
  const num = BigInt(amount) * BigInt(rateE8) * (d > 0 ? 10n ** BigInt(d) : 1n);
  const den = BigInt(RATE_ONE) * (d < 0 ? 10n ** BigInt(-d) : 1n);
  return roundDiv(num, den);
}

export interface LineAmounts { gross: number; discount: number; net: number; vat: number; total: number }

/** qty in thousandths, unit price in minor units, discount/vat in basis points. */
export function lineAmounts(qtyMilli: number, unitPriceMinor: number, discountBp: number, vatBp: number): LineAmounts {
  const gross = mulDivRound(qtyMilli, unitPriceMinor, 1000);
  const discount = mulDivRound(gross, discountBp, 10000);
  const net = gross - discount;
  const vat = mulDivRound(net, vatBp, 10000);
  return { gross, discount, net, vat, total: net + vat };
}
