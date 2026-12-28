import type { DB } from '../db';
import { CORE_ROLES, type Role, type SessionUser, type UiMode } from '../../shared/types';
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { AuditService } from './audit.service';
import { currentScope } from '../db/scope';
import { CORE_PIN_ROLES } from '../../shared/access';
import { LedgerError, bad, badState, notFound, inTx } from './errors';

/** Roles that work at one branch only; everyone else may open every branch of the company. */
const BRANCH_BOUND: ReadonlySet<Role> = new Set<Role>(['cashier', 'storekeeper', 'waiter', 'kitchen', 'branch_manager']);   // includes plugin roles by name; harmless when the plugin is off
const MAX_FAILED = 5, LOCK_MS = 15 * 60_000;
const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, n, salt, key] = stored.split('$');
  if (alg !== 'scrypt' || !n || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = scryptSync(pw, Buffer.from(salt, 'base64'), expected.length, { ...SCRYPT, N: Number(n) });
  return timingSafeEqual(actual, expected);
}
const DUMMY = hashPassword('dummy-password-for-timing');

/** Role → permission patterns for the CORE roles. `x.*` = all actions in domain x; `*.read` = every read; `*` = everything.
 *  Roles and permissions that belong to a business type (waiter, kitchen, …) are declared by that plugin's manifest and only apply while it is enabled. */
const ROLE_PERMS: Record<string, string[]> = {
  admin: ['*'],
  accountant: ['accounts.*', 'journal.*', 'reports.*', 'contacts.*', 'items.*', 'sales.*', 'purchasing.*', 'payments.*', 'assets.*', 'payroll.*', 'periods.*', 'fx.*', 'recurring.*', 'documents.*', 'pos.*', 'inventory.*', 'settings.read', 'backup.*', 'import.*'],
  sales: ['contacts.*', 'items.read', 'inventory.read', 'sales.*', 'payments.*', 'documents.*', 'pos.*', 'accounts.read', 'reports.read'],
  purchasing: ['contacts.*', 'items.*', 'inventory.*', 'purchasing.*', 'payments.*', 'documents.*', 'accounts.read', 'reports.read'],
  viewer: ['*.read'],
  // warehouse clerk: stock and items, suppliers/customers for reference — no money screens (goods receipt arrives with the warehouse module, step 0.18)
  storekeeper: ['items.*', 'inventory.*', 'contacts.read'],
  // branch-level roles: they only ever see their own branch (enforced in dispatch(), not by these patterns)
  branch_manager: ['sales.*', 'payments.*', 'pos.*', 'items.read', 'inventory.read', 'contacts.read', 'documents.*', 'windows.open', 'pole.*', 'cashdrawer.*'],
  // cashiers sell, hold/resume and run their own shift; returns (pos.return) and discounts above the limit (pos.discount) need a manager
  cashier: ['pos.read', 'pos.write', 'items.read', 'contacts.read', 'inventory.read', 'cashdrawer.*', 'pole.*']
};
/** Explicit denials win over grants (salary data is not visible to read-only users). */
const DENY: Record<string, string[]> = { viewer: ['payroll.read'], branch_manager: ['payroll.read', 'payroll.write'] };
/** Does any pattern grant `perm`?  (shared with PluginRuntime, which applies the permissions a plugin declares for a role) */
export function matchPerm(patterns: readonly string[], perm: string): boolean {
  return patterns.some((p) => p === '*' || p === perm || (p.endsWith('.*') && perm.startsWith(p.slice(0, -1))) || (p.startsWith('*.') && perm.endsWith(p.slice(1))));
}
/** Core permission check. A role the core does not know (a plugin role) has no core permissions. */
export function can(role: Role, perm: string): boolean {
  if (DENY[role]?.includes(perm)) return false;
  return matchPerm(ROLE_PERMS[role] ?? [], perm);
}
export const isDenied = (role: Role, perm: string): boolean => !!DENY[role]?.includes(perm);

interface UserRow { id: number; username: string; display_name: string; role: Role; ui_mode: string; pin_hash: string; password_hash: string; is_active: number; failed_attempts: number; locked_until: string | null }
/** Roles that work in the advanced interface until they choose otherwise; everybody else starts simple. */
const ADVANCED_BY_DEFAULT: ReadonlySet<Role> = new Set<Role>(['admin', 'accountant']);
export const effectiveUiMode = (role: Role, stored: string): UiMode => (stored === 'simple' || stored === 'advanced' ? stored : ADVANCED_BY_DEFAULT.has(role) ? 'advanced' : 'simple');
const toSession = (u: UserRow): SessionUser => ({ id: u.id, username: u.username, displayName: u.display_name, role: u.role, uiMode: effectiveUiMode(u.role, u.ui_mode) });

export class AuthService {
  /** `roles` = every role that may be assigned right now (core + roles of enabled plugins); PluginRuntime supplies it. */
  constructor(private db: DB, private audit: AuditService, private now: () => number = Date.now, private roles: () => readonly string[] = () => CORE_ROLES,
              /** roles that may sign in with a PIN (core + enabled modules) */ private pinRoles: () => readonly string[] = () => CORE_PIN_ROLES) {}

  needsSetup(): boolean { return !(this.db.prepare('SELECT 1 FROM users LIMIT 1').get()); }

  private checkPassword(pw: string, username: string) {
    if (typeof pw !== 'string' || pw.length < 8) throw bad('Password must be at least 8 characters');
    if (pw.toLowerCase() === username.toLowerCase()) throw bad('Password must differ from the username');
  }

  /** First-run only: creates the initial administrator. There is no default account or password. */
  setupAdmin(i: { username: string; displayName: string; password: string }): SessionUser {
    return inTx(this.db, () => {
      if (!this.needsSetup()) throw badState('Setup has already been completed');
      return this.insert({ ...i, role: 'admin' }, 'setup');
    });
  }
  createUser(i: { username: string; displayName: string; role: Role; password: string }, actor = 'system'): SessionUser {
    return inTx(this.db, () => this.insert(i, actor));
  }
  private insert(i: { username: string; displayName: string; role: Role; password: string }, actor: string): SessionUser {
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(i.username)) throw bad('Username must be 3–32 letters, digits, dot, dash or underscore');
    if (!this.roles().includes(i.role)) throw bad(`Invalid role "${i.role}" (it may belong to a module that is not enabled)`);
    this.checkPassword(i.password, i.username);
    const r = this.db.prepare('INSERT INTO users(username,display_name,role,password_hash) VALUES (?,?,?,?)').run(i.username, i.displayName.trim() || i.username, i.role, hashPassword(i.password));
    this.grantDefaultAccess(Number(r.lastInsertRowid), i.role);
    this.audit.append(actor, 'user.create', 'user', Number(r.lastInsertRowid), { username: i.username, role: i.role });
    return toSession(this.db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid) as UserRow);
  }

  /** The caller's own interface preference (not an administrative action, so it is not audited). */
  setUiMode(userId: number, mode: UiMode): void {
    if (mode !== 'simple' && mode !== 'advanced') throw bad('Mode must be simple or advanced');
    this.db.prepare('UPDATE users SET ui_mode = ? WHERE id = ?').run(mode, userId);
  }

  /**
   * A user with no user_access row can never sign in (the IPC layer binds a company/branch scope at login). Migration 006 only granted
   * access to users that already existed, so every NEW user must get it here: the creator's company (first run: the default company);
   * branch-bound roles only get the creator's branch (first run: none can exist, the first user is the administrator).
   */
  private grantDefaultAccess(userId: number, role: Role): void {
    let scope: { companyId: string; branchId: string } | null = null;
    try { scope = currentScope(); } catch { /* first run: nobody is signed in, so there is no scope yet */ }
    const companyId = scope?.companyId ?? (this.db.prepare('SELECT id FROM companies ORDER BY code LIMIT 1').get() as { id: string } | undefined)?.id;
    if (!companyId) throw badState('No company exists to grant access to');
    const branchId = BRANCH_BOUND.has(role) ? scope?.branchId ?? null : null;
    this.db.prepare('INSERT INTO user_access(user_id, company_id, branch_id) VALUES (?,?,?)').run(userId, companyId, branchId);
  }

  login(username: string, password: string): SessionUser {
    const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(String(username ?? '')) as UserRow | undefined;
    if (!u) { verifyPassword(String(password ?? ''), DUMMY); throw new LedgerError('LEDGER_AUTH_FAILED', 'Invalid username or password'); }
    if (u.locked_until && Date.parse(u.locked_until) > this.now()) throw new LedgerError('LEDGER_LOCKED', 'Account is temporarily locked after too many failed attempts');
    if (!u.is_active || !verifyPassword(String(password ?? ''), u.password_hash)) {
      const attempts = u.failed_attempts + 1;
      if (attempts >= MAX_FAILED) this.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = ? WHERE id = ?').run(new Date(this.now() + LOCK_MS).toISOString(), u.id);
      else this.db.prepare('UPDATE users SET failed_attempts = ? WHERE id = ?').run(attempts, u.id);
      this.audit.append(u.username, 'auth.failed', 'user', u.id, { attempts });
      throw new LedgerError('LEDGER_AUTH_FAILED', 'Invalid username or password');
    }
    this.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(u.id);
    this.audit.append(u.username, 'auth.login', 'user', u.id);
    return toSession(u);
  }

  /** Who appears on the quick-sign-in screen: active staff with a PIN whose role may use one. Names only — never usernames, hashes or roles' permissions. */
  pinUsers(): { id: number; displayName: string; role: Role; locked: boolean }[] {
    const ok = new Set(this.pinRoles());
    return (this.db.prepare(`SELECT id, display_name, role, locked_until FROM users WHERE is_active = 1 AND pin_hash <> '' ORDER BY display_name`).all() as { id: number; display_name: string; role: Role; locked_until: string | null }[])
      .filter((u) => ok.has(u.role))
      .map((u) => ({ id: u.id, displayName: u.display_name, role: u.role, locked: !!u.locked_until && Date.parse(u.locked_until) > this.now() }));
  }

  /** PIN sign-in. Same lockout as the password (5 wrong tries → 15 minutes); the answer never says whether the user, the PIN or the role was wrong. */
  loginPin(userId: number, pin: string): SessionUser {
    const fail = () => new LedgerError('LEDGER_AUTH_FAILED', 'Wrong PIN');
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId)) as UserRow | undefined;
    if (!u || !u.is_active || !u.pin_hash || !this.pinRoles().includes(u.role)) { verifyPassword(String(pin ?? ''), DUMMY); throw fail(); }
    if (u.locked_until && Date.parse(u.locked_until) > this.now()) throw new LedgerError('LEDGER_LOCKED', 'Account is temporarily locked after too many failed attempts');
    if (!/^\d{4,6}$/.test(String(pin ?? '')) || !verifyPassword(String(pin), u.pin_hash)) {
      const attempts = u.failed_attempts + 1;
      if (attempts >= MAX_FAILED) this.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = ? WHERE id = ?').run(new Date(this.now() + LOCK_MS).toISOString(), u.id);
      else this.db.prepare('UPDATE users SET failed_attempts = ? WHERE id = ?').run(attempts, u.id);
      this.audit.append(u.username, 'auth.pin_failed', 'user', u.id, { attempts });
      throw fail();
    }
    this.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(u.id);
    this.audit.append(u.username, 'auth.pin_login', 'user', u.id);
    return toSession(u);
  }

  /** Administrator sets (4–6 digits) or clears ('') a staff member's PIN. Only roles that may use a PIN; obvious PINs are refused. */
  setPin(userId: number, pin: string, actor = 'system'): void {
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    if (!u) throw notFound('User');
    if (pin === '') {
      this.db.prepare(`UPDATE users SET pin_hash = '' WHERE id = ?`).run(userId);
      this.audit.append(actor, 'user.pin_clear', 'user', userId);
      return;
    }
    if (!this.pinRoles().includes(u.role)) throw bad(`The "${u.role}" role signs in with a password; a PIN is only for staff roles on shared terminals`);
    if (!/^\d{4,6}$/.test(pin)) throw bad('PIN must be 4 to 6 digits');
    if (/^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) throw bad('PIN is too easy to guess (no repeated digits or straight runs)');
    this.db.prepare('UPDATE users SET pin_hash = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?').run(hashPassword(pin), userId);
    this.audit.append(actor, 'user.pin_set', 'user', userId);         // the PIN itself is never logged
  }

  changePassword(userId: number, oldPw: string, newPw: string): void {
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    if (!u) throw notFound('User');
    if (!verifyPassword(oldPw, u.password_hash)) throw new LedgerError('LEDGER_AUTH_FAILED', 'Current password is incorrect');
    this.checkPassword(newPw, u.username);
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPw), userId);
    this.audit.append(u.username, 'auth.changePassword', 'user', userId);
  }

  list() {
    return (this.db.prepare(`SELECT id, username, display_name, role, is_active, locked_until, pin_hash <> '' AS has_pin FROM users ORDER BY username`).all() as { id: number; username: string; display_name: string; role: Role; is_active: number; locked_until: string | null; has_pin: number }[])
      .map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, role: u.role, isActive: !!u.is_active, lockedUntil: u.locked_until, hasPin: !!u.has_pin, pinCapable: this.pinRoles().includes(u.role) }));
  }

  /** Admin actions. The last active administrator can never be demoted or deactivated. */
  update(id: number, patch: { displayName?: string; role?: Role; isActive?: boolean; newPassword?: string }, actor = 'system') {
    return inTx(this.db, () => {
      const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
      if (!u) throw notFound('User');
      const role = patch.role ?? u.role, active = patch.isActive ?? !!u.is_active;
      if (patch.role !== undefined && patch.role !== u.role && !this.roles().includes(role)) throw bad(`Invalid role "${role}" (it may belong to a module that is not enabled)`);   // keeping a role whose module is switched off stays allowed
      if (u.role === 'admin' && (role !== 'admin' || !active)) {
        const others = (this.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1 AND id <> ?`).get(id) as { n: number }).n;
        if (!others) throw badState('At least one active administrator is required');
      }
      if (patch.newPassword !== undefined) { this.checkPassword(patch.newPassword, u.username); this.db.prepare('UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?').run(hashPassword(patch.newPassword), id); }
      this.db.prepare('UPDATE users SET display_name = ?, role = ?, is_active = ? WHERE id = ?').run(patch.displayName ?? u.display_name, role, active ? 1 : 0, id);
      if (role !== u.role && !this.pinRoles().includes(role)) this.db.prepare(`UPDATE users SET pin_hash = '' WHERE id = ?`).run(id);   // a PIN never outlives the right to have one
      this.audit.append(actor, 'user.update', 'user', id, { role, active, passwordReset: patch.newPassword !== undefined });
      return this.list().find((x) => x.id === id);
    });
  }
}
