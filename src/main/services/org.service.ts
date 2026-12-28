import type { DB } from '../db';
import type { SessionUser } from '../../shared/types';
import { currentScope } from '../db/scope';
import { bad, badState, inTx } from './errors';
import { idOfRow } from '../db/rowid';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';

/** Companies (legal entities) → branches (operating sites) → terminals (tills / PCs). Cost centers live in AccountsService. */
export class OrgService {
  constructor(private db: DB, private audit: AuditService, private settings: SettingsService) {}

  /** Scopes a user may select at sign-in: user_access rows, branch NULL = every branch of that company. */
  scopesFor(userId: number) {
    return this.db.prepare(`
      SELECT c.id AS companyId, c.legal_name_ar AS companyName, b.id AS branchId, b.name_ar AS branchName
        FROM user_access ua JOIN companies c ON c.id = ua.company_id AND c.is_active = 1
        JOIN branches b ON b.company_id = c.id AND b.is_active = 1 AND (ua.branch_id IS NULL OR ua.branch_id = b.id)
       WHERE ua.user_id = ? ORDER BY c.code, b.code`).all(userId) as { companyId: string; companyName: string; branchId: string; branchName: string }[];
  }
  branchesFor(u: SessionUser) { return this.scopesFor(u.id).filter((s) => s.companyId === currentScope().companyId); }
  terminals() { return this.db.prepare(`SELECT id, branch_id, code, name, kind FROM terminals WHERE company_id=? AND is_active=1 ORDER BY code`).all(currentScope().companyId); }

  createBranch(i: { code: string; nameAr: string; nameEn?: string; kind?: string }, actor: string) {
    if (!/^[A-Z0-9_-]{1,12}$/i.test(i.code ?? '')) throw bad('Branch code: 1–12 letters/digits');
    return inTx(this.db, () => {
      const r = this.db.prepare(`INSERT INTO branches(company_id,code,name_ar,name_en,kind) VALUES (?,?,?,?,?)`).run(currentScope().companyId, i.code.toUpperCase(), i.nameAr.trim(), i.nameEn ?? null, i.kind ?? 'retail');
      const id = idOfRow(this.db, 'branches', r.lastInsertRowid);
      this.audit.append(actor, 'branch.create', 'branch', id, { code: i.code });
      return { id };
    });
  }
  createTerminal(i: { branchId: string; code: string; name: string; kind?: string }, actor: string) {
    if (!/^[A-Z0-9]{2,6}$/i.test(i.code ?? '')) throw bad('Terminal code: 2–6 letters/digits (it is printed inside every document number)');
    return inTx(this.db, () => {
      const r = this.db.prepare(`INSERT INTO terminals(company_id,branch_id,code,name,kind) VALUES (?,?,?,?,?)`).run(currentScope().companyId, i.branchId, i.code.toUpperCase(), i.name, i.kind ?? 'back_office');
      const id = idOfRow(this.db, 'terminals', r.lastInsertRowid);
      this.audit.append(actor, 'terminal.create', 'terminal', id, { code: i.code });
      return { id };
    });
  }
  /** Gate: a 2nd legal entity is refused until every read query is company-filtered (SCOPING_PATCHLIST.md) and the flag is set deliberately. */
  createCompany(i: { code: string; legalNameAr: string; baseCurrency: string }, actor: string) {
    if (this.db.prepare(`SELECT value FROM settings WHERE key='scoped_reads_verified'`).get() === undefined) throw badState('Multi-company is locked until scoped_reads_verified is set (see SCOPING_PATCHLIST.md)');
    return inTx(this.db, () => {
      const r = this.db.prepare(`INSERT INTO companies(code,legal_name_ar,base_currency) VALUES (?,?,?)`).run(i.code.toUpperCase(), i.legalNameAr, i.baseCurrency);
      const id = idOfRow(this.db, 'companies', r.lastInsertRowid);
      this.audit.append(actor, 'company.create', 'company', id, { code: i.code });
      return { id };
    });
  }
  /** Used by main.ts on every start: the device's registered terminal (device-level setting). */
  deviceTerminal() {
    const id = (this.db.prepare(`SELECT value FROM settings WHERE key='terminal_id'`).get() as { value: string } | undefined)?.value;
    return id ? (this.db.prepare(`SELECT id, company_id, branch_id, kind FROM terminals WHERE id=?`).get(id) as { id: string; company_id: string; branch_id: string; kind: string } | undefined) : undefined;
  }
}
