import { LedgerError } from './errors';
import type { AuditService } from './audit.service';
import type { BackupService } from './backup.service';
import type { SettingsService } from './settings.service';
import { compareVersions, planUpdate, type UpdatePlan } from '../update/package';

export interface UpdateInfo { version: string; current: string; file: string; size: number; released: string; notes: { ar?: string; en?: string }; platform: string }
const info = (p: UpdatePlan): UpdateInfo => ({ version: p.payload.version, current: p.current, file: p.payload.file, size: p.payload.size, released: p.payload.released, notes: p.payload.notes ?? {}, platform: p.payload.platform });

/**
 * Offline update: verify the signed package → safety backup (the update is refused if the backup cannot be made) → remember what is pending →
 * the caller starts the installer and quits. At the next start the new version migrates the database (with its own automatic pre-migration copy)
 * and `onStart` records the outcome.
 */
export class UpdateService {
  constructor(private settings: SettingsService, private backup: BackupService, private audit: AuditService, private o: { version: string; publicKey: string; platform?: NodeJS.Platform }) {}

  get version(): string { return this.o.version; }
  inspect(manifest: string): Promise<UpdateInfo> { return planUpdate(manifest, { current: this.o.version, platform: this.o.platform, publicKey: this.o.publicKey }).then(info); }

  async prepare(manifest: string, backupDir: string, keep: number, actor: string): Promise<{ plan: UpdatePlan; backupPath: string }> {
    const plan = await planUpdate(manifest, { current: this.o.version, platform: this.o.platform, publicKey: this.o.publicKey });
    const b = await this.backup.runChecked(backupDir, keep, undefined, actor);
    if (!b.ok) throw new LedgerError('LEDGER_BAD_STATE', `The update was NOT started because the safety backup failed: ${b.message}`);
    this.settings.set('update_pending', JSON.stringify({ from: this.o.version, to: plan.payload.version, backup: b.path, at: new Date().toISOString() }));
    this.audit.append(actor, 'update.prepare', 'update', plan.payload.version, { from: this.o.version, file: plan.payload.file, sha256: plan.payload.sha256, backup: b.path });
    return { plan, backupPath: b.path };
  }

  /** Called once at start-up. Returns a message for the one-time "updated" notice, or null. */
  onStart(): { from: string; to: string; backup: string; ok: boolean } | null {
    const raw = this.settings.get('update_pending'); if (!raw) return null;
    let p: { from: string; to: string; backup: string }; try { p = JSON.parse(raw); } catch { this.settings.set('update_pending', ''); return null; }
    this.settings.set('update_pending', '');
    const ok = compareVersions(this.o.version, p.to) >= 0;                 // false = the installer was cancelled / failed: still the old version
    this.audit.append('system', ok ? 'update.done' : 'update.not-installed', 'update', p.to, { from: p.from, running: this.o.version, backup: p.backup });
    return { ...p, ok };
  }
}
