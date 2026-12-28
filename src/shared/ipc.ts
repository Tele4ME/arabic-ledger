import type { Result } from './types';

/**
 * Renderer ⇄ main contract. Every channel is `ledger:<domain>:<action>` and is registered in
 * src/main/ipc/registry.ts together with the permission it requires — that table is the allowlist.
 */
export interface LedgerApi {
  invoke<T = unknown>(channel: string, payload?: unknown): Promise<Result<T>>;
  /** Receive-only pushes from main (kitchen tickets, customer-display frames). */
  on(channel: 'ledger:event:kds' | 'ledger:event:pole' | 'ledger:event:sync' | 'ledger:event:locked', cb: (payload: unknown) => void): () => void;
  readonly windowKind: 'main' | 'cashier' | 'restaurant' | 'kitchen' | 'pole' | 'unlock';
}
