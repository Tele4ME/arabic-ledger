import { parseMoney } from '../../shared/money';

/** Pure logic of the keyboard-first journal grid (no React) so it can be unit-tested and reused by other grids (opening balances, payroll). */
export type Col = 'account' | 'debit' | 'credit' | 'currency' | 'memo';
export const COLS: Col[] = ['account', 'debit', 'credit', 'currency', 'memo'];
export interface Line { account: string; debit: string; credit: string; currency: string; memo: string }
export interface Acc { id: number; code: string; nameAr: string; nameEn?: string | null }
export interface Pos { row: number; col: number }

export const blankLine = (): Line => ({ account: '', debit: '', credit: '', currency: '', memo: '' });
export const isBlank = (l: Line) => !l.account && !l.debit && !l.credit && !l.memo;
export const label = (a: Acc) => `${a.code} ${a.nameAr}`;

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩', FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
export const normalizeDigits = (s: string) => s.replace(/[٠-٩۰-۹]/g, (d) => String((AR_DIGITS.indexOf(d) + 1 || FA_DIGITS.indexOf(d) + 1) - 1)).replace(/[٫]/g, '.').replace(/[٬,](?=\d{3}\b)/g, '');

/** "1101", "1101 الصندوق", "١١٠١" or a unique name fragment → account. Ambiguous text resolves to nothing (never guesses). */
export function resolveAccount(text: string, accounts: Acc[]): Acc | undefined {
  const t = normalizeDigits(text).trim(); if (!t) return undefined;
  const byLabel = accounts.find((a) => label(a) === t); if (byLabel) return byLabel;
  const code = t.split(/\s+/)[0]!;
  const byCode = accounts.find((a) => a.code === code); if (byCode) return byCode;
  const q = t.toLowerCase();
  const hits = accounts.filter((a) => a.nameAr.includes(t) || (a.nameEn ?? '').toLowerCase().includes(q));
  return hits.length === 1 ? hits[0] : undefined;
}

const amt = (s: string, mu: number): number => { if (!s.trim()) return 0; try { return parseMoney(normalizeDigits(s), mu); } catch { return NaN; } };
export function totals(lines: Line[], mu: number) {
  let dr = 0, cr = 0, foreign = false;
  for (const l of lines) { if (l.currency) { foreign = true; continue; } dr += amt(l.debit, mu); cr += amt(l.credit, mu); }
  const diff = dr - cr;
  return { dr, cr, diff, foreign, valid: !Number.isNaN(diff), balanced: !foreign && !Number.isNaN(diff) && diff === 0 && dr > 0 };
}

export type Move = 'next' | 'prev' | 'down' | 'up' | 'forward' | 'back';
/** Excel-like navigation. next/prev = Tab order (wraps rows), down/up = same column, forward/back = one cell along the row. */
export function move(p: Pos, m: Move, rows: number, cols: number = COLS.length): Pos {
  const last = cols - 1;
  switch (m) {
    case 'next': return p.col < last ? { row: p.row, col: p.col + 1 } : { row: Math.min(p.row + 1, rows), col: 0 };      // rows (not rows-1): lands on the trailing blank row
    case 'prev': return p.col > 0 ? { row: p.row, col: p.col - 1 } : { row: Math.max(p.row - 1, 0), col: p.row === 0 ? 0 : last };
    case 'down': return { row: Math.min(p.row + 1, rows), col: p.col };
    case 'up': return { row: Math.max(p.row - 1, 0), col: p.col };
    case 'forward': return { row: p.row, col: Math.min(p.col + 1, last) };
    case 'back': return { row: p.row, col: Math.max(p.col - 1, 0) };
  }
}

/** Always keep exactly one blank row at the bottom (and at least two rows) so typing never needs a mouse. */
export function ensureTrailingBlank(lines: Line[]): Line[] {
  const out = [...lines];
  while (out.length > 1 && isBlank(out[out.length - 1]!) && isBlank(out[out.length - 2]!)) out.pop();
  if (!out.length || !isBlank(out[out.length - 1]!)) out.push(blankLine());
  while (out.length < 2) out.push(blankLine());
  return out;
}

/** F4/“=”: put whatever is missing to balance the entry on this row (debit if credits exceed, else credit). */
export function autoBalance(lines: Line[], row: number, mu: number): Line[] {
  const others = lines.filter((_, i) => i !== row), t = totals(others, mu);
  if (!t.valid || t.foreign || t.diff === 0) return lines;
  const need = Math.abs(t.diff), s = (need / 10 ** mu).toFixed(mu);
  return lines.map((l, i) => (i !== row ? l : t.diff < 0 ? { ...l, debit: s, credit: '' } : { ...l, credit: s, debit: '' }));
}

/** Pasting a block copied from Excel/Sheets (TSV): fills cells starting at `pos`, growing rows as needed. */
export function pasteTsv(lines: Line[], pos: Pos, text: string, cols: Col[] = COLS): Line[] {
  const grid = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((r) => r.split('\t'));
  if (grid.length === 1 && grid[0]!.length === 1) return lines;                          // single value: let the input paste normally
  const out = lines.map((l) => ({ ...l }));
  grid.forEach((cells, dr) => {
    const r = pos.row + dr; while (out.length <= r) out.push(blankLine());
    cells.forEach((v, dc) => { const c = cols[pos.col + dc]; if (c) out[r]![c] = v.trim(); });
    if (out[r]!.debit && out[r]!.credit) out[r]!.credit = '';                              // a row can't be both
  });
  return ensureTrailingBlank(out);
}

export const duplicateRow = (lines: Line[], row: number): Line[] => ensureTrailingBlank([...lines.slice(0, row + 1), { ...lines[row]! }, ...lines.slice(row + 1)]);
export const deleteRow = (lines: Line[], row: number): Line[] => ensureTrailingBlank(lines.filter((_, i) => i !== row));

/** One message per non-blank line (null = fine). Messages are keys the UI translates. */
export type LineError = 'account' | 'amount' | 'both' | 'none' | null;
export function lineErrors(lines: Line[], accounts: Acc[], mu: number): LineError[] {
  return lines.map((l) => {
    if (isBlank(l)) return null;
    if (!resolveAccount(l.account, accounts)) return 'account';
    const d = amt(l.debit, mu), c = amt(l.credit, mu);
    if (Number.isNaN(d) || Number.isNaN(c)) return 'amount';
    if (d > 0 && c > 0) return 'both';
    if (d <= 0 && c <= 0 && !l.currency) return 'none';
    return null;
  });
}

export function toPayload(lines: Line[], accounts: Acc[]) {
  return lines.filter((l) => !isBlank(l)).map((l) => {
    const a = resolveAccount(l.account, accounts)!;
    return { accountId: a.id, debit: l.debit ? normalizeDigits(l.debit) : undefined, credit: l.credit ? normalizeDigits(l.credit) : undefined, memo: l.memo || undefined, currency: l.currency || undefined };
  });
}
