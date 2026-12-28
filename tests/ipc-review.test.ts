import { describe, it, expect } from 'vitest';
import { setup } from './helpers';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';

/** Step 0.8 — IPC review: EVERY channel that changes something validates its payload with a schema before any permission or service code sees it. */
const reg = () => buildRegistry(setup().s, { backupDir: () => '/tmp', restore: async () => undefined });

/** Channels that change nothing (or whose "action" is a pure read with an id the service itself looks up) and so may go without a schema. */
const READ_LIKE = /^(app:info|org:me|onboarding:status|license:status|plugins:list|plugins:roles|system:pickFolder|audit:verify|pole:state|users:list|security:status|accounts:balance|inventory:(stock|moves|lowStock|abc)|employees:endOfService)$|:(list|get|balance|statement|exportCsv)$/;

describe('IPC review', () => {
  it('every write channel has an input schema', () => {
    const r = reg();
    const missing = Object.entries(r)
      .filter(([name, h]) => !h.schema && !READ_LIKE.test(name))
      .filter(([, h]) => { const p = typeof h.perm === 'function' ? 'fn' : (h.perm ?? h.guardPerm ?? ''); return !String(p).endsWith('.read'); })
      .map(([n]) => n);
    expect(missing).toEqual([]);
  });

  it('rejects malformed payloads for writes before any service runs (spot checks across modules)', async () => {
    const t = setup();
    const r = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const admin = { id: 1, username: 'a', displayName: 'a', role: 'admin' };
    const bad = async (ch: string, pl: unknown) => ((await dispatch(r, ch, pl, admin)) as { ok: boolean; error?: { code: string } });
    for (const [ch, pl] of [
      ['accounts:create', { code: '', nameAr: 'x' }], ['accounts:create', { code: '9', nameAr: 'x'.repeat(201) }], ['accounts:move', { id: 'abc' }],
      ['users:create', { username: 'a b', displayName: 'x', role: 'admin', password: 'longenough1' }], ['users:create', { username: 'bob', displayName: 'x', role: 'admin', password: 'short' }],
      ['fx:setRate', { currency: 'usd', date: '2026-01-01', rate: '1' }], ['periods:create', { name: 'x', startDate: '2026-13-01', endDate: '2026-12-31' }],
      ['inventory:adjust', { itemId: 1, warehouseId: 1, countedQty: '1e9', date: '2026-01-01' }], ['payroll:create', { period: '2026-1' }],
      ['assets:register', { code: 'A', nameAr: 'x', acquisitionDate: '2026-01-01', cost: '-5', lifeMonths: 12 }],
      ['org:createTerminal', { code: 'T', name: 'x' }], ['sync:setMode', { mode: 'public_cloud' }],
      ['security:enablePassphrase', { passphrase: 'short' }], ['backup:restore', { path: '' }], ['windows:open', { kind: '../../etc' }],
      ['kds:setLine', { lineId: 'x', status: 'exploded' }], ['restaurant:openCheck', { tableId: 'x' }],
      ['documents:setStatus', { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', status: 'deleted' }], ['payments:allocate', { id: 'x', invoiceId: 'y', amount: '1' }]
    ] as [string, unknown][]) {
      const res = await bad(ch, pl);
      expect(res.ok, ch).toBe(false);
      expect(res.error?.code, ch).toBe('LEDGER_INVALID_INPUT');
    }
  });

  it('refuses payloads that try to choose their own company / branch / terminal, at any depth', async () => {
    const t = setup();
    const r = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const res = await dispatch(r, 'accounts:create', { code: '9', nameAr: 'x', nested: [{ companyId: 'X' }] }, { id: 1, username: 'a', displayName: 'a', role: 'admin' });
    expect((res as { error: { code: string } }).error.code).toBe('LEDGER_SCOPE_VIOLATION');
  });
});
