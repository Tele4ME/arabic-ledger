import { BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import type { KeyStore } from './db/keystore';
import { LedgerError } from './services/errors';
import { AttemptThrottle } from './db/throttle';

/**
 * Pre-login screen that returns the database key. Runs BEFORE the database (and therefore the normal IPC registry) exists,
 * so it registers its own two handlers and removes them again. Failed attempts are throttled (1 s, 2 s, 4 s … max 30 s).
 */
export function runUnlock(o: { ks: KeyStore; mode: 'create' | 'unlock'; preload: string; rendererDir: string; devUrl?: string }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const throttle = new AttemptThrottle();
    let pending: Buffer | null = null, finished = false;
    const win = new BrowserWindow({
      width: 460, height: 560, resizable: false, minimizable: false, show: false, title: 'Arabic Ledger',
      webPreferences: { preload: o.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, additionalArguments: ['--al-window=unlock'] }
    });
    const trusted = (url: string) => (o.devUrl ? url.startsWith(o.devUrl) : url.startsWith('file://'));
    const cleanup = () => { ipcMain.removeHandler('ledger:unlock:info'); ipcMain.removeHandler('ledger:unlock:submit'); ipcMain.removeHandler('ledger:unlock:done'); };
    const finish = (dek: Buffer) => { finished = true; cleanup(); win.destroy(); resolve(dek); };

    ipcMain.handle('ledger:unlock:info', (e) => !trusted(e.senderFrame?.url ?? '') ? null : { mode: o.mode, osAvailable: o.ks.canUseOsKeychain() });
    ipcMain.handle('ledger:unlock:submit', async (e, p: { passphrase?: string; recoveryCode?: string; useOs?: boolean }) => {
      if (!trusted(e.senderFrame?.url ?? '')) return { ok: false, error: 'Untrusted sender' };
      if (throttle.locked) return { ok: false, error: 'Too many wrong attempts. Close the program and open it again.' };
      try {
        if (o.mode === 'create') {
          const dek = p.useOs ? o.ks.create() : o.ks.create({ passphrase: String(p.passphrase ?? '') });
          if (p.useOs) { finish(dek); return { ok: true, done: true }; }
          pending = dek;                                              // passphrase mode: show the recovery code first, finish on `done`
          return { ok: true, done: false, recoveryCode: o.ks.createRecoveryCode(dek) };
        }
        const dek = o.ks.unlock({ passphrase: p.passphrase, recoveryCode: p.recoveryCode });
        throttle.success(); finish(dek); return { ok: true, done: true };
      } catch (err) {
        const wait = o.mode === 'unlock' ? throttle.fail() : 0;
        if (wait) await new Promise((r) => setTimeout(r, wait));
        return { ok: false, error: err instanceof LedgerError ? err.message : 'Failed' };
      }
    });
    ipcMain.handle('ledger:unlock:done', (e) => { if (trusted(e.senderFrame?.url ?? '') && pending) finish(pending); return true; });

    win.once('ready-to-show', () => win.show());
    win.on('closed', () => { if (!finished) { cleanup(); reject(new Error('Unlock cancelled')); } });
    if (o.devUrl) void win.loadURL(`${o.devUrl}#win-unlock`);
    else void win.loadFile(path.join(o.rendererDir, 'index.html'), { hash: 'win-unlock' });
  });
}
