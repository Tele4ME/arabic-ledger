import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';

/**
 * A second copy of the two facts that must survive deleting or replacing the database: when the trial began and the latest date ever seen.
 * It lives next to the database and is signed with a key derived from the machine code, so casual edits are detected (an invalid file counts as
 * absent). It cannot stop someone who deletes the data folder AND the database — nothing offline can — but a fresh empty database no longer restarts the trial.
 */
export interface LicenseStateFile {
  read(): { trialStarted: number; lastSeen: number } | null;
  write(s: { trialStarted: number; lastSeen: number }): void;
}

export function fileStateStore(file: string, machineCode: string): LicenseStateFile {
  const key = createHash('sha256').update(`arabic-ledger/state/v1|${machineCode}`).digest();
  const mac = (t: number, s: number) => createHmac('sha256', key).update(`${t}.${s}`).digest();
  return {
    read() {
      try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { t?: unknown; s?: unknown; m?: unknown };
        if (typeof j.t !== 'number' || typeof j.s !== 'number' || typeof j.m !== 'string') return null;
        const want = mac(j.t, j.s), got = Buffer.from(j.m, 'hex');
        return got.length === want.length && timingSafeEqual(got, want) ? { trialStarted: j.t, lastSeen: j.s } : null;
      } catch { return null; }
    },
    write(s) { try { fs.writeFileSync(file, JSON.stringify({ t: s.trialStarted, s: s.lastSeen, m: mac(s.trialStarted, s.lastSeen).toString('hex') })); } catch { /* read-only folder: the database copy still works */ } }
  };
}
