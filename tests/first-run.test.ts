import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import path from 'node:path';
import { openDatabase } from '../src/main/db';
import { createServices } from '../src/main/services';
import { withScope, setFallbackScope } from '../src/main/db/scope';

/** Found by driving the real UI against the real IPC layer (step 0.2): a fresh install created its administrator but could never sign in. */
function fresh() {
  setFallbackScope(null);                                   // production mode: no implicit scope before login
  const db = openDatabase(':memory:', path.join(__dirname, '../migrations'));
  const s = createServices(db, { deviceId: 'FIRSTRUN' });
  const co = db.prepare(`SELECT c.id AS companyId, b.id AS branchId FROM companies c JOIN branches b ON b.company_id = c.id LIMIT 1`).get() as { companyId: string; branchId: string };
  return { db, s, co };
}

describe('first run: access for new users', () => {
  it('the first administrator can open the default company (every branch)', () => {
    const { s, co } = fresh();
    expect(s.auth.needsSetup()).toBe(true);
    const admin = s.auth.setupAdmin({ username: 'owner', displayName: 'Owner', password: 'Str0ng-pass-1' });
    const scopes = s.org.scopesFor(admin.id);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((x) => x.companyId === co.companyId)).toBe(true);
  });

  it('a user created by a signed-in admin gets the admin\'s company; branch-bound roles only the admin\'s branch', () => {
    const { s, co } = fresh();
    s.auth.setupAdmin({ username: 'owner', displayName: 'Owner', password: 'Str0ng-pass-1' });
    const scope = { companyId: co.companyId, branchId: co.branchId, terminalId: null };
    const acct = withScope(scope, () => s.auth.createUser({ username: 'acct', displayName: 'Acct', role: 'accountant', password: 'Str0ng-pass-2' }, 'owner'));
    const cash = withScope(scope, () => s.auth.createUser({ username: 'cash', displayName: 'Cash', role: 'cashier', password: 'Str0ng-pass-3' }, 'owner'));
    expect(s.org.scopesFor(acct.id).length).toBeGreaterThan(0);
    const cs = s.org.scopesFor(cash.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.branchId).toBe(co.branchId);
  });
});
