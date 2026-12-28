import { accessFor } from '../services/access';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { Services } from '../services';
import type { Result, SessionScope, SessionUser, WindowKind } from '../../shared/types';
import { LedgerError, mapDbError } from '../services/errors';
import { buildRegistry, dispatch, type Env } from './registry';
import { withScope } from '../db/scope';

const IDLE_LOCK_MS = 30 * 60_000;
interface Session { user: SessionUser; lastSeen: number }
/** What main.ts gives us: window kinds/parents are decided by the WindowManager, never by the renderer. */
export interface WindowInfo { kindOf(id: number): WindowKind | null; openerOf(id: number): number | null }
const BRANCH_BOUND = new Set(['cashier', 'storekeeper', 'waiter', 'kitchen', 'branch_manager']);

/** Wires ipcMain to the registry. Sessions (user + company/branch scope) live in the main process, keyed by webContents.id. */
export function registerIpc(services: Services, env: Env, win: WindowInfo, devUrl?: string) {
  const registry = buildRegistry(services, env);
  const sessions = new Map<number, Session>();
  const pending = new Map<number, SessionUser>();     // authenticated, scope not chosen yet (several companies/branches available)
  const trusted = (e: IpcMainInvokeEvent) => {
    const url = e.senderFrame?.url ?? '';
    return devUrl ? url.startsWith(devUrl) : url.startsWith('file://');
  };
  const wrap = <T>(fn: () => T): Result<T> => {
    try { return { ok: true, data: fn() }; }
    catch (e) { const err = e instanceof LedgerError ? e : mapDbError(e); return { ok: false, error: { code: err.code, message: err.message } }; }
  };
  const guard = (e: IpcMainInvokeEvent): Result<never> | null =>
    trusted(e) ? null : { ok: false, error: { code: 'LEDGER_FORBIDDEN', message: 'Untrusted sender' } };

  /** A secondary window opened from an authenticated window inherits that session (user + scope), so a till is not asked to log in twice. */
  const sessionFor = (id: number): Session | undefined => {
    let s = sessions.get(id);
    if (!s) { const parent = win.openerOf(id); const ps = parent !== null ? sessions.get(parent) : undefined; if (ps) { s = { user: ps.user, lastSeen: Date.now() }; sessions.set(id, s); } }
    if (s && Date.now() - s.lastSeen > IDLE_LOCK_MS) { sessions.delete(id); return undefined; }
    return s;
  };

  /** Resolves and VALIDATES the scope against user_access + the device's registered terminal. Never trusts renderer-supplied ids beyond the choice itself. */
  function bindScope(user: SessionUser, choice?: { companyId?: string; branchId?: string }): { user: SessionUser } | { choose: SessionScope[] } {
    const allowed = services.org.scopesFor(user.id);
    if (!allowed.length) throw new LedgerError('LEDGER_FORBIDDEN', 'This user has no company/branch access');
    const term = services.org.deviceTerminal();
    let cands = allowed;
    if (term && term.kind !== 'back_office') cands = cands.filter((s) => s.companyId === term.company_id && s.branchId === term.branch_id);   // a till only serves its own branch
    if (BRANCH_BOUND.has(user.role) && !cands.length) throw new LedgerError('LEDGER_FORBIDDEN', 'No branch available for this role on this terminal');
    const picked = choice?.branchId ? cands.find((s) => s.branchId === choice.branchId && (!choice.companyId || s.companyId === choice.companyId)) : cands.length === 1 ? cands[0] : undefined;
    if (choice?.branchId && !picked) throw new LedgerError('LEDGER_FORBIDDEN', 'You do not have access to that branch on this terminal');
    if (!picked) return { choose: cands.map((c) => ({ ...c, terminalId: term?.id ?? null })) };
    // terminal must belong to the chosen company; back-office PCs may serve any branch they are allowed into
    const terminalId = term && term.company_id === picked.companyId ? term.id : null;
    return { user: { ...user, ...accessFor(services.plugins, user.role), scope: { ...picked, terminalId } } };   // menu pages / home / kiosk come from the role's permissions
  }

  ipcMain.handle('ledger:auth:needsSetup', (e) => guard(e) ?? wrap(() => services.auth.needsSetup()));
  ipcMain.handle('ledger:auth:setup', (e, p) => guard(e) ?? wrap(() => {
    const u = services.auth.setupAdmin(p);
    const b = bindScope(u);
    if ('user' in b) { sessions.set(e.sender.id, { user: b.user, lastSeen: Date.now() }); return b.user; }
    pending.set(e.sender.id, u); return { ...u, choose: b.choose };
  }));
  ipcMain.handle('ledger:auth:login', (e, p) => guard(e) ?? wrap(() => {
    const u = services.auth.login(p?.username, p?.password);
    const b = bindScope(u);
    if ('user' in b) { sessions.set(e.sender.id, { user: b.user, lastSeen: Date.now() }); return b.user; }
    pending.set(e.sender.id, u); return { ...u, choose: b.choose };
  }));
  // quick sign-in on shared terminals: names of staff who have a PIN (no usernames), then user id + PIN
  ipcMain.handle('ledger:auth:pinUsers', (e) => guard(e) ?? wrap(() => services.auth.pinUsers()));
  ipcMain.handle('ledger:auth:pinLogin', (e, p) => guard(e) ?? wrap(() => {
    const u = services.auth.loginPin(p?.userId, p?.pin);
    const b = bindScope(u);
    if ('user' in b) { sessions.set(e.sender.id, { user: b.user, lastSeen: Date.now() }); return b.user; }
    pending.set(e.sender.id, u); return { ...u, choose: b.choose };
  }));
  ipcMain.handle('ledger:auth:selectScope', (e, p) => guard(e) ?? wrap(() => {
    const u = pending.get(e.sender.id) ?? sessions.get(e.sender.id)?.user;    // re-selecting a branch while signed in is allowed
    if (!u) throw new LedgerError('LEDGER_UNAUTHENTICATED', 'Please sign in');
    const b = bindScope({ ...u, scope: undefined }, { companyId: p?.companyId, branchId: p?.branchId });
    if (!('user' in b)) throw new LedgerError('LEDGER_INVALID_INPUT', 'Choose a branch');
    pending.delete(e.sender.id); sessions.set(e.sender.id, { user: b.user, lastSeen: Date.now() });
    return b.user;
  }));
  ipcMain.handle('ledger:auth:logout', (e) => { sessions.delete(e.sender.id); pending.delete(e.sender.id); return { ok: true, data: true } as Result<boolean>; });
  ipcMain.handle('ledger:auth:me', (e) => {
    const s = sessionFor(e.sender.id);
    if (s) Object.assign(s.user, accessFor(services.plugins, s.user.role));          // in place: other windows of this session hold the same object
    return { ok: true, data: s ? s.user : null } as Result<SessionUser | null>;
  });
  ipcMain.handle('ledger:auth:changePassword', (e, p) => guard(e) ?? wrap(() => {
    const s = sessionFor(e.sender.id);
    if (!s) throw new LedgerError('LEDGER_UNAUTHENTICATED', 'Please sign in');
    services.auth.changePassword(s.user.id, p?.oldPassword, p?.newPassword);
    return true;
  }));

  for (const name of Object.keys(registry)) {
    ipcMain.handle(`ledger:${name}`, async (e, payload) => {
      const denied = guard(e); if (denied) return denied;
      const kind = win.kindOf(e.sender.id);
      if (!kind) return { ok: false, error: { code: 'LEDGER_FORBIDDEN', message: 'Unknown window' } } as Result<never>;   // window not created by WindowManager
      const s = sessionFor(e.sender.id);
      if (s) s.lastSeen = Date.now();
      const r = await dispatch(registry, name, payload, s?.user ?? null, { window: kind, webContentsId: e.sender.id });
      if (r.ok && /^(journal|invoices|payments|inventory|pos|documents|accounts|contacts|items|assets|payroll|fx|periods):/.test(name) && !/:(list|get|balance|stock|moves|lowStock|abc|statement|exportCsv)/.test(name)) {
        setImmediate(() => { try { if (s?.user.scope) withScope({ ...s.user.scope }, () => services.sync.materialize()); } catch { /* never block UI */ } });   // serialise captured rows promptly
      }
      return r;
    });
  }

  /** Windows of one company+branch only — used for KDS/pole pushes. */
  return {
    sameScope: (scope: { companyId: string; branchId: string }) => (id: number) => {
      const u = sessions.get(id)?.user ?? (win.openerOf(id) !== null ? sessions.get(win.openerOf(id)!)?.user : undefined);
      return !!u?.scope && u.scope.companyId === scope.companyId && u.scope.branchId === scope.branchId;
    },
    lockAll: () => sessions.clear()
  };
}
