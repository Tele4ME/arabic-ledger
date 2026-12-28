import { useEffect, useRef, type KeyboardEvent, type ClipboardEvent } from 'react';
import { COLS, autoBalance, deleteRow, duplicateRow, ensureTrailingBlank, label, lineErrors, move, pasteTsv, resolveAccount, type Acc, type Col, type Line, type Move, type Pos } from './gridModel';
import { useApp } from '../ui';

interface Props { accounts: Acc[]; lines: Line[]; onChange: (l: Line[]) => void; minorUnits: number; showCurrency?: boolean; baseCode?: string }

/**
 * Spreadsheet-style entry grid. Keys: Enter ↓ · Tab/Shift+Tab → ← · ↑/↓ · F4 or "=" balance this row · Ctrl+D duplicate row ·
 * Ctrl+Backspace delete row · paste a block copied from Excel. A blank row is always waiting at the bottom, so a whole entry can be typed without the mouse.
 */
export function JournalGrid({ accounts, lines, onChange, minorUnits, showCurrency = true, baseCode }: Props) {
  const { tr } = useApp();
  const cols: Col[] = COLS.filter((c) => showCurrency || c !== 'currency');
  const refs = useRef(new Map<string, HTMLInputElement>());
  const pending = useRef<Pos | null>(null);
  const errs = lineErrors(lines, accounts, minorUnits);
  const msg = { account: tr('حساب غير معروف أو غير محدد', 'Unknown or ambiguous account'), amount: tr('مبلغ غير صالح', 'Invalid amount'), both: tr('مدين ودائن معًا', 'Both debit and credit'), none: tr('أدخل مبلغًا', 'Enter an amount') };

  useEffect(() => {
    if (!pending.current) return;
    const el = refs.current.get(`${pending.current.row}:${pending.current.col}`); el?.focus(); el?.select(); pending.current = null;
  });

  const commit = (next: Line[], focus?: Pos) => { pending.current = focus ?? null; onChange(ensureTrailingBlank(next)); };
  const setCell = (r: number, c: Col, v: string) => commit(lines.map((l, i) => (i !== r ? l : { ...l, [c]: v, ...(c === 'debit' && v ? { credit: '' } : c === 'credit' && v ? { debit: '' } : {}) })));
  /** Typing "1101" and leaving the cell turns it into "1101 الصندوق", so what is shown is exactly what will be saved. */
  const normalised = (r: number): Line[] => lines.map((l, i) => { if (i !== r) return l; const a = resolveAccount(l.account, accounts); return a ? { ...l, account: label(a) } : l; });

  const keyDown = (e: KeyboardEvent<HTMLInputElement>, r: number, c: number) => {
    const rtl = document.documentElement.dir === 'rtl', el = e.currentTarget, col = cols[c]!;
    let m: Move | null = null;
    if (e.key === 'Enter') m = 'down';
    else if (e.key === 'Tab') m = e.shiftKey ? 'prev' : 'next';
    else if (e.key === 'ArrowDown') m = 'down';
    else if (e.key === 'ArrowUp') m = 'up';
    else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.shiftKey) {            // only leave the cell when the caret is already at that edge
      const forward = rtl ? e.key === 'ArrowLeft' : e.key === 'ArrowRight';
      if (forward ? el.selectionEnd === el.value.length : el.selectionStart === 0) m = forward ? 'forward' : 'back';
    }
    if ((e.key === 'F4' || (e.key === '=' && (col === 'debit' || col === 'credit') && !el.value)) ) { e.preventDefault(); commit(autoBalance(lines, r, minorUnits), { row: r, col: c }); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') { e.preventDefault(); commit(duplicateRow(normalised(r), r), { row: r + 1, col: c }); return; }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'Backspace' || e.key === 'Delete')) { e.preventDefault(); commit(deleteRow(lines, r), { row: Math.min(r, lines.length - 2), col: c }); return; }
    if (!m) return;
    e.preventDefault();
    const next = move({ row: r, col: c }, m, lines.length - 1, cols.length);
    commit(normalised(r), next);
  };

  const paste = (e: ClipboardEvent<HTMLInputElement>, r: number, c: number) => {
    const text = e.clipboardData.getData('text');
    if (!text.includes('\t') && !text.includes('\n')) return;                              // plain text → normal paste
    e.preventDefault(); commit(pasteTsv(lines, { row: r, col: c }, text, cols));
  };

  return (
    <div className="tablewrap" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) onChange(lines.map((l) => { const a = resolveAccount(l.account, accounts); return a ? { ...l, account: label(a) } : l; })); }}>
      <datalist id="acc-list">{accounts.map((a) => <option key={a.id} value={label(a)} />)}</datalist>
      <table className="lines grid-entry" role="grid" aria-label={tr('جدول القيد', 'Entry lines')}>
        <thead><tr><th className="rn">#</th><th>{tr('الحساب', 'Account')}</th><th>{tr('مدين', 'Debit')}</th><th>{tr('دائن', 'Credit')}</th>{showCurrency && <th>{tr('عملة', 'Ccy')}</th>}<th>{tr('ملاحظة', 'Memo')}</th></tr></thead>
        <tbody>
          {lines.map((l, r) => <tr key={r} className={errs[r] ? 'rowerr' : ''} title={errs[r] ? msg[errs[r]!] : undefined}>
            <td className="rn muted small">{r + 1}</td>
            {cols.map((c, ci) => <td key={c}>
              <input ref={(el) => { if (el) refs.current.set(`${r}:${ci}`, el); else refs.current.delete(`${r}:${ci}`); }}
                list={c === 'account' ? 'acc-list' : undefined} value={l[c]} dir={c === 'account' || c === 'memo' ? undefined : 'ltr'} inputMode={c === 'debit' || c === 'credit' ? 'decimal' : undefined}
                size={c === 'currency' ? 4 : undefined} placeholder={c === 'currency' ? baseCode : undefined} aria-label={`${c} ${r + 1}`}
                aria-invalid={(c === 'account' && errs[r] === 'account') || (c !== 'account' && errs[r] === 'amount') ? true : undefined}
                className={c === 'account' && l.account && errs[r] === 'account' ? 'invalid' : ''}
                onChange={(e) => setCell(r, c, c === 'currency' ? e.target.value.toUpperCase() : e.target.value)}
                onKeyDown={(e) => keyDown(e, r, ci)} onPaste={(e) => paste(e, r, ci)} />
            </td>)}
          </tr>)}
        </tbody>
      </table>
      <p className="muted small">{tr('Enter ↓ · Tab → · F4 أو = لموازنة السطر · Ctrl+D تكرار · Ctrl+⌫ حذف · الصق من Excel', 'Enter ↓ · Tab → · F4 or = balances the row · Ctrl+D duplicate · Ctrl+⌫ delete · paste from Excel')}</p>
    </div>
  );
}
