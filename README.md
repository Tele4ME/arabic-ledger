# Arabic Ledger — Electron + React + SQLite

Local-first Arabic/English accounting desktop app. Double-entry ledger with sales, purchasing, inventory, fixed assets,
payroll, multi-currency, period close, reports, roles, and encrypted backups. See **TASKS.md** for exactly what is done,
what is partial and what is not built.

## Run
Requires Node.js ≥ 22.12 (the app itself runs on Electron 45 → Node 24).
```bash
npm install
npm run dev                # Vite + Electron
npm test                   # vitest, plain Node
```
`better-sqlite3-multiple-ciphers` ≥ 13 is a Node-API module with prebuilt binaries, so the same build serves both Electron and the
tests — there is no `electron-rebuild` / `npm rebuild` switching any more. (Electron ≥ 42 downloads its own binary on first run
instead of in a postinstall script.)
First launch shows "create administrator" — there is no default account or password.

## Layout
```
migrations/        schema + triggers (double entry, immutability, over-allocation, stock, depreciation caps…)
src/shared/        types, money & FX math (integer minor units), IPC contract
src/main/db        database open + migration runner
src/main/services  one service per domain (journal, invoices, payments, inventory, payroll, assets, reports, auth, backup…)
src/main/ipc       registry.ts (channel → permission table + dispatch) · index.ts (Electron wiring, sessions)
src/main/main.ts   window, CSP, startup, scheduled backup · restore.ts
src/renderer       React UI (RTL-first, Arabic/English) — pages per module
tests/             vitest suites for every service + IPC permission enforcement
```

## Rules the code enforces (change them only on purpose)
1. Money is an integer in minor units; quantities are integer thousandths; rates are ×1e8; percentages in basis points.
2. Ledger invariants live in SQL triggers; services translate errors. Posted entries/invoices/payments are immutable — correct with reversals, credit notes or voids.
3. The renderer never touches Node or the database. Every call goes through `registry.ts`, which checks the session and the role's permission first.
4. Statutory data (insurance rates, end-of-service rules) is configuration/data to be confirmed locally — nothing is silently assumed.


## Testing

```bash
npm test             # unit + service + IPC tests (Vitest)
npm run test:e2e     # builds, then Electron smoke test (Playwright): boot, first admin, every screen in Arabic and English
npm run phase1       # verify + tests + e2e in one go
```
