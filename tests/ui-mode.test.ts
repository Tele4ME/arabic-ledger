import { describe, it, expect } from 'vitest';
import { setup } from './helpers';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { effectiveUiMode } from '../src/main/services/auth.service';
import type { SessionUser } from '../src/shared/types';

/** Step 0.5: the interface mode is a personal preference; administrators and accountants start advanced, everyone else simple. */
describe('simple / advanced interface mode', () => {
  it('starts by role and the choice survives sign-in', () => {
    const t = setup();
    const mk = (role: string, name: string) => t.s.auth.createUser({ username: name, displayName: name, role, password: 'Str0ng-pass-1' }, 'x');
    const [adm, acc, cash, sal, view] = [mk('admin', 'adm1'), mk('accountant', 'acc1'), mk('cashier', 'cash1'), mk('sales', 'sales1'), mk('viewer', 'view1')];
    expect([adm, acc, cash, sal, view].map((u) => u.uiMode)).toEqual(['advanced', 'advanced', 'simple', 'simple', 'simple']);
    t.s.auth.setUiMode(adm.id, 'simple'); t.s.auth.setUiMode(cash.id, 'advanced');
    expect(t.s.auth.login('adm1', 'Str0ng-pass-1').uiMode).toBe('simple');
    expect(t.s.auth.login('cash1', 'Str0ng-pass-1').uiMode).toBe('advanced');
    expect(t.code(() => t.s.auth.setUiMode(adm.id, 'expert' as never))).toBe('LEDGER_INVALID_INPUT');
    expect(effectiveUiMode('waiter', '')).toBe('simple');
    expect(effectiveUiMode('waiter', 'advanced')).toBe('advanced');
  });

  it('ui:setMode changes only the caller\'s own mode, for any role, and validates input', async () => {
    const t = setup();
    const reg = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const cashier = t.s.auth.createUser({ username: 'cash1', displayName: 'C', role: 'cashier', password: 'Str0ng-pass-1' }, 'x');
    const other = t.s.auth.createUser({ username: 'cash2', displayName: 'C2', role: 'cashier', password: 'Str0ng-pass-1' }, 'x');
    const session: SessionUser = { ...cashier, scope: { ...t.scope, companyName: 'c', branchName: 'b' } };
    const r = await dispatch(reg, 'ui:setMode', { mode: 'advanced' }, session);
    expect(r.ok && r.data).toEqual({ uiMode: 'advanced' });
    expect(session.uiMode).toBe('advanced');                                       // the live session reflects it immediately
    expect(t.s.auth.login('cash1', 'Str0ng-pass-1').uiMode).toBe('advanced');
    expect(t.s.auth.login('cash2', 'Str0ng-pass-1').uiMode).toBe(other.uiMode);   // nobody else is affected
    expect((await dispatch(reg, 'ui:setMode', { mode: 'expert' }, session)).ok).toBe(false);
    expect((await dispatch(reg, 'ui:setMode', { mode: 'simple', userId: 1 }, session)).ok).toBe(false);   // strict schema: no way to name another user
  });
});
