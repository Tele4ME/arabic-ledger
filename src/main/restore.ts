import { app, dialog } from 'electron';
import type { DB } from './db';
import { applyRestore, openCandidate } from './backup/restore-core';
import { LedgerError } from './services/errors';

/** Electron side of a restore: describe → native confirmation → swap → relaunch. The logic lives in backup/restore-core.ts (tested without Electron). */
export async function restoreBackup(db: DB, dbFile: string, known: string[], src: string, o: { password?: string; recoveryCode?: string; passphrase?: string }, dek?: Buffer): Promise<void> {
  const cand = await openCandidate(src, { ...o, dek, knownMigrations: known });
  try {
    const i = cand.info;
    const answer = await dialog.showMessageBox({ type: 'warning', buttons: ['Restore', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'Replace the current company data with this backup?',
      detail: `${i.company || '(no name)'} · last activity ${i.lastActivityAt?.slice(0, 10) ?? '—'} · ${i.entries} journal entries.\nA safety copy of the current data is kept next to the database file.` });
    if (answer.response !== 0) throw new LedgerError('LEDGER_BAD_STATE', 'Restore cancelled');
    applyRestore(db, dbFile, cand, dek);
  } finally { if (cand.temp) (await import('node:fs')).rmSync(cand.temp, { force: true }); }
  app.relaunch(); app.exit(0);
}
