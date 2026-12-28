import type { DB } from '../db';
import { currentScope } from '../db/scope';

/**
 * Gap-free per-TERMINAL numbering, allocated inside the caller's transaction:  PREFIX-<terminal>-000123.
 * The terminal code is part of the number, so two tills that are offline at the same moment can never mint the same number
 * (and each terminal keeps its own unbroken counter, which is also what e-invoicing counters (ICV) need).
 */
export function nextNumber(db: DB, name: string, prefix: string, pad = 6): string {
  const s = currentScope();
  const terminalId = s.terminalId ?? '-';
  db.prepare('INSERT OR IGNORE INTO sequences(company_id, terminal_id, name) VALUES (?,?,?)').run(s.companyId, terminalId, name);
  const row = db.prepare(
    'UPDATE sequences SET next_value = next_value + 1 WHERE company_id = ? AND terminal_id = ? AND name = ? RETURNING next_value - 1 AS n'
  ).get(s.companyId, terminalId, name) as { n: number };
  const code = s.terminalId ? (db.prepare('SELECT code FROM terminals WHERE id = ?').get(s.terminalId) as { code: string } | undefined)?.code ?? 'T' : 'T';
  return `${prefix}-${code}-${String(row.n).padStart(pad, '0')}`;
}
