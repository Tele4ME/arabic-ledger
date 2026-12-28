import { describe, it, expect } from 'vitest';
import { resolveAccount, totals, move, ensureTrailingBlank, autoBalance, pasteTsv, lineErrors, toPayload, blankLine, duplicateRow, deleteRow, normalizeDigits, type Acc, type Line } from '../src/renderer/grid/gridModel';

const accs: Acc[] = [{ id: 1, code: '1101', nameAr: 'الصندوق', nameEn: 'Cash on hand' }, { id: 2, code: '1102', nameAr: 'البنوك', nameEn: 'Bank accounts' }, { id: 3, code: '4101', nameAr: 'إيرادات المبيعات', nameEn: 'Sales revenue' }, { id: 4, code: '5101', nameAr: 'إيرادات أخرى', nameEn: 'Other income' }];
const L = (o: Partial<Line>): Line => ({ ...blankLine(), ...o });

describe('journal grid model', () => {
  it('resolves accounts by code, Arabic-digit code, label or a unique name fragment — never by an ambiguous one', () => {
    expect(resolveAccount('1101', accs)?.id).toBe(1);
    expect(resolveAccount('١١٠١', accs)?.id).toBe(1);
    expect(resolveAccount('1101 الصندوق', accs)?.id).toBe(1);
    expect(resolveAccount('cash', accs)?.id).toBe(1);
    expect(resolveAccount('إيرادات', accs)).toBe(undefined);               // matches two accounts → refuse to guess
    expect(resolveAccount('zzz', accs)).toBe(undefined);
    expect(normalizeDigits('١٢٬٥٠٠٫٥٠')).toBe('12500.50');
  });
  it('totals / balance, tolerant of bad numbers', () => {
    const t = totals([L({ debit: '100.50' }), L({ credit: '100.50' })], 2); expect(t.diff).toBe(0); expect(t.balanced).toBe(true);
    expect(totals([L({ debit: '1' }), L({ credit: '2' })], 2).diff).toBe(-100);
    expect(totals([L({ debit: 'abc' })], 2).valid).toBe(false);
    expect(totals([L({ debit: '5', currency: 'USD' })], 2).foreign).toBe(true);
  });
  it('Tab / Shift+Tab / Enter / arrows move like a spreadsheet and land on the trailing blank row', () => {
    expect(move({ row: 0, col: 4 }, 'next', 2)).toEqual({ row: 1, col: 0 });
    expect(move({ row: 2, col: 4 }, 'next', 2)).toEqual({ row: 2, col: 0 });
    expect(move({ row: 1, col: 0 }, 'prev', 3)).toEqual({ row: 0, col: 4 });
    expect(move({ row: 0, col: 0 }, 'prev', 3)).toEqual({ row: 0, col: 0 });
    expect(move({ row: 1, col: 2 }, 'down', 2)).toEqual({ row: 2, col: 2 });
    expect(move({ row: 0, col: 2 }, 'up', 2)).toEqual({ row: 0, col: 2 });
    expect(move({ row: 0, col: 4 }, 'forward', 2)).toEqual({ row: 0, col: 4 });
    expect(move({ row: 0, col: 3 }, 'next', 2, 4)).toEqual({ row: 1, col: 0 });          // 4 visible columns (currency hidden)
  });
  it('keeps exactly one blank row at the bottom (min 2)', () => {
    expect(ensureTrailingBlank([]).length).toBe(2);
    expect(ensureTrailingBlank([L({ account: '1101' })]).length).toBe(2);
    expect(ensureTrailingBlank([L({ account: '1101' }), L({ account: '4101' })]).length).toBe(3);
    expect(ensureTrailingBlank([L({ account: 'a' }), blankLine(), blankLine(), blankLine()]).length).toBe(2);
  });
  it('auto-balance fills the missing side on the chosen row', () => {
    const r = autoBalance([L({ account: '1101', debit: '250.00' }), L({ account: '4101', credit: '100.00' }), blankLine()], 2, 2);
    expect(r[2]!.credit).toBe('150.00'); expect(totals(r, 2).balanced).toBe(true);
    const r2 = autoBalance([L({ credit: '40.00' }), blankLine()], 1, 2); expect(r2[1]!.debit).toBe('40.00');
  });
  it('pastes an Excel block (TSV) from the cursor, growing rows', () => {
    const r = pasteTsv([blankLine(), blankLine()], { row: 0, col: 0 }, '1101\t500.00\t\tUSD-less\n4101\t\t500.00\tsale\n');
    expect(r[0]!.account).toBe('1101'); expect(r[0]!.debit).toBe('500.00'); expect(r[1]!.credit).toBe('500.00'); expect(r.length).toBe(3);
    const same = [L({ account: 'x' }), blankLine()]; expect(pasteTsv(same, { row: 0, col: 0 }, '12.5')).toEqual(same);   // single cell → native paste
  });
  it('duplicates and deletes rows', () => {
    const a = [L({ account: '1101', debit: '1' }), L({ account: '4101', credit: '1' }), blankLine()];
    expect(duplicateRow(a, 0)[1]).toEqual(a[0]); expect(deleteRow(a, 0)[0]!.account).toBe('4101');
  });
  it('flags bad lines and builds the payload from resolved ids', () => {
    const lines = [L({ account: '1101', debit: '10' }), L({ account: 'nope', credit: '10' }), L({ account: '4101', debit: '1', credit: '1' }), L({ account: '4101' }), L({ account: '4101', debit: '1x' }), blankLine()];
    expect(lineErrors(lines, accs, 2)).toEqual([null, 'account', 'both', 'none', 'amount', null]);
    expect(toPayload([L({ account: '١١٠١', debit: '١٠.٥٠' }), L({ account: '4101', credit: '10.50', memo: 'm' }), blankLine()], accs))
      .toEqual([{ accountId: 1, debit: '10.50', credit: undefined, memo: undefined, currency: undefined }, { accountId: 3, debit: undefined, credit: '10.50', memo: 'm', currency: undefined }]);
  });
});
