import type { DB } from '../db';
import { withScope } from '../db/scope';

/** First-run setup: make sure a fiscal year exists for the current calendar year (per company). */
export function ensureFiscalYear(db: DB, now = new Date(), companyId?: string): void {
  const year = now.getUTCFullYear();
  const cid = companyId ?? (db.prepare('SELECT id FROM companies ORDER BY code LIMIT 1').get() as { id: string }).id;
  const exists = db.prepare('SELECT 1 FROM fiscal_years WHERE company_id = ? AND name = ?').get(cid, String(year));
  if (!exists) {
    const branch = (db.prepare('SELECT id FROM branches WHERE company_id = ? ORDER BY code LIMIT 1').get(cid) as { id: string }).id;
    withScope({ companyId: cid, branchId: branch, terminalId: null }, () =>
      db.prepare('INSERT INTO fiscal_years(company_id,name,start_date,end_date) VALUES (?,?,?,?)').run(cid, String(year), `${year}-01-01`, `${year}-12-31`));
  }
}
