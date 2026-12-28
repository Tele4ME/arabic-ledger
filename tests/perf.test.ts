import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { setup } from './helpers';

/**
 * Step 0.25 — performance. Default run: 20,000 two-line entries (fast, in the normal suite) and the query-plan checks.
 * Full benchmark:  BENCH_LINES=1000000 NODE_OPTIONS= npx vitest run tests/perf.test.ts   (writes docs/PERFORMANCE.md figures to BENCH_OUT if set)
 */
const LINES = Number(process.env.BENCH_LINES ?? 10000), ENTRIES = Math.floor(LINES / 2);
const ms = (f: () => unknown) => { const a = performance.now(); f(); return Math.round(performance.now() - a); };

describe('ledger at scale', () => {
  it(`posts ${ENTRIES} entries (${LINES} lines) and keeps the reports fast`, () => {
    const t = setup(); t.db.pragma('journal_mode = WAL'); t.db.pragma('synchronous = OFF'); const cash = t.s.settings.accountId('acc_cash'), eq = (t.db.prepare(`SELECT id FROM accounts WHERE type='revenue' AND is_postable=1 LIMIT 1`).get() as { id: number }).id;
    const t0 = performance.now();
    for (let i = 0; i < ENTRIES; i++) {
      const d = `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
      t.s.journal.postNow({ date: d, description: `bench ${i}`, sourceType: 'manual', sourceId: String(i), lines: [{ accountId: cash, debitMinor: 100 + (i % 900), creditMinor: 0 }, { accountId: eq, debitMinor: 0, creditMinor: 100 + (i % 900) }] }, 'bench');
    }
    const post = Math.round(performance.now() - t0);
    const r = t.s.reports as any;
    const fig = { lines: LINES, postMs: post, postPerSec: Math.round(ENTRIES / (post / 1000)), trialBalanceMs: ms(() => r.trialBalance()), generalLedgerMs: ms(() => r.generalLedger({ accountId: cash })), generalLedgerMonthMs: ms(() => r.generalLedger({ accountId: cash, from: '2026-03-01', to: '2026-03-31' })),
      incomeStatementMs: ms(() => r.incomeStatement()), balanceSheetMs: ms(() => r.balanceSheet({ asOf: '2026-12-31' })), accountBalanceMs: ms(() => t.s.accounts.balance?.(cash)), dashboardMs: ms(() => r.dashboard()) };
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(fig, null, 2));
    const tb = r.trialBalance(); expect(tb.balanced).toBe(true); expect(tb.totalDebitMinor).toBeGreaterThan(0);
    // generous ceilings so a regression to a full scan-per-row fails, but a slow CI box does not
    const scale = LINES / 10000;
    expect(fig.trialBalanceMs).toBeLessThan(3000 * Math.max(1, scale)); expect(fig.balanceSheetMs).toBeLessThan(3000 * Math.max(1, scale));
  }, 600000);
});

describe('query plans', () => {
  const plan = (db: any, sql: string, ...a: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a) as { detail: string }[]).map((r) => r.detail).join(' | ');
  it('the hot ledger queries use an index, never a full scan of journal_lines or journal_entries', () => {
    const t = setup(); const out: Record<string, string> = {
      byAccount: plan(t.db, `SELECT * FROM journal_lines WHERE account_id = ?`, 1),
      entriesByDate: plan(t.db, `SELECT id FROM journal_entries WHERE company_id = ? AND entry_date BETWEEN ? AND ?`, 'c', '2026-01-01', '2026-12-31'),
      linesOfEntry: plan(t.db, `SELECT * FROM journal_lines WHERE entry_id = ?`, 1)
    };
    for (const [k, v] of Object.entries(out)) expect(v, k).not.toMatch(/SCAN (journal_lines|journal_entries)(?! USING)/);
  });
});
