import { AsyncLocalStorage } from 'node:async_hooks';

/** Who is acting and where. Set by the IPC layer from the MAIN-process session — never from renderer input. */
export interface Scope { companyId: string; branchId: string; terminalId: string | null }

const store = new AsyncLocalStorage<Scope>();
let fallback: Scope | null = null;   // single-company legacy mode (tests, background jobs before first login)
let strict = false;                  // production: a write without scope is a bug, not a default

export const withScope = <T>(scope: Scope, fn: () => T): T => store.run(scope, fn);
export const setFallbackScope = (s: Scope | null) => { fallback = s; };
export const setStrictScope = (v: boolean) => { strict = v; };

export function currentScope(): Scope {
  const s = store.getStore() ?? (strict ? null : fallback);
  if (!s) throw new Error('LEDGER_SCOPE_VIOLATION: no company/branch scope for this operation');
  return s;
}
