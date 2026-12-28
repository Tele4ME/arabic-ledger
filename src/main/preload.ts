// Sandboxed preload: may only require 'electron' (no local imports), so the allowlists live here AND are re-enforced in main.
import { contextBridge, ipcRenderer } from 'electron';

const EVENTS = new Set(['ledger:event:kds', 'ledger:event:pole', 'ledger:event:sync', 'ledger:event:locked']);
const arg = process.argv.find((a) => a.startsWith('--al-window='))?.slice('--al-window='.length) ?? 'main';

contextBridge.exposeInMainWorld('ledger', {
  /** Cosmetic hint for the UI. Authorisation uses the window kind main.ts recorded when it created the window. */
  windowKind: ['main', 'cashier', 'restaurant', 'kitchen', 'pole', 'unlock'].includes(arg) ? arg : 'main',
  invoke: (channel: string, payload?: unknown) => {
    if (typeof channel !== 'string' || !channel.startsWith('ledger:')) return Promise.reject(new Error('Blocked IPC channel'));
    if (channel.startsWith('ledger:event:')) return Promise.reject(new Error('Events are receive-only'));
    return ipcRenderer.invoke(channel, payload);
  },
  /** Subscribe to main→renderer pushes (kitchen tickets, customer display frames). Returns an unsubscribe fn. */
  on: (channel: string, cb: (payload: unknown) => void) => {
    if (!EVENTS.has(channel)) throw new Error('Blocked event channel');
    const h = (_e: unknown, p: unknown) => cb(p);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  }
});
