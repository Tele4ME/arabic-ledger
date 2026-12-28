import type { LedgerErrorCode } from '../../shared/types';

export class LedgerError extends Error {
  constructor(public code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** Maps SQLite trigger/constraint errors to typed LedgerErrors. */
export function mapDbError(e: unknown): LedgerError {
  if (e instanceof LedgerError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const m = /(LEDGER_[A-Z_]+):\s*(.*)$/.exec(msg);
  if (m) return new LedgerError(m[1] as LedgerErrorCode, m[2] ?? msg);
  if (/^(Invalid amount|Too many decimals|Amount too large|Invalid exchange rate|Amount overflow)/.test(msg)) return new LedgerError('LEDGER_INVALID_INPUT', msg);
  if (/CHECK constraint failed: .*qty_milli/.test(msg)) return new LedgerError('LEDGER_INSUFFICIENT_STOCK', 'Insufficient stock quantity');
  if (/UNIQUE constraint failed/.test(msg)) return new LedgerError('LEDGER_DUPLICATE', 'A record with the same unique value already exists');
  if (/FOREIGN KEY constraint failed/.test(msg)) return new LedgerError('LEDGER_INVALID_INPUT', 'A referenced record does not exist or is still in use');
  if (/CHECK constraint failed/.test(msg)) return new LedgerError('LEDGER_INVALID_INPUT', msg.replace(/^.*CHECK constraint failed:\s*/, 'Invalid value: '));
  return new LedgerError('LEDGER_UNKNOWN', msg);
}

export const bad = (msg: string) => new LedgerError('LEDGER_INVALID_INPUT', msg);
export const notFound = (what: string) => new LedgerError('LEDGER_NOT_FOUND', `${what} not found`);
export const badState = (msg: string) => new LedgerError('LEDGER_BAD_STATE', msg);

/** Runs fn in a (nested-safe) transaction and translates database errors. */
export function inTx<T>(db: { transaction: <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A) => R }, fn: () => T): T {
  try { return db.transaction(fn)(); } catch (e) { throw mapDbError(e); }
}
