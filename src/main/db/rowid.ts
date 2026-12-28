import type { DB } from './index';
/** INSERT … then look up the generated ULID: better-sqlite3 only reports the integer rowid. */
export const idOfRow = (db: DB, table: string, rowid: number | bigint): string =>
  (db.prepare(`SELECT id FROM ${table} WHERE rowid = ?`).get(rowid) as { id: string }).id;
