import type { DB } from '../db';
import type { AuditService } from '../services/audit.service';
import { bad } from '../services/errors';
import type { LicenseState, LicenseStatus } from '../../shared/license';
import { verifyLicense, type LicensePayload, type LicenseProblem } from './format';
import { currentMachineCode } from './machine';
import type { LicenseStateFile } from './stateFile';
import { DEV_PUBLIC_KEY, VENDOR_PUBLIC_KEY } from './vendorKey';

/** Decisions the vendor may change (roadmap step 0.7 left them open): all three are plain constants. */
export const TRIAL_DAYS = 30;               // full features, everything included, counted from the first run of a database
export const GRACE_DAYS = 14;               // after a license's last day: still fully working, with a warning, before read-only
const CLOCK_TOLERANCE_MS = 24 * 3600_000;   // a clock set back by less than a day (time zone, daylight saving, drift) is ignored
const EARLIEST_VALID_CLOCK = Date.UTC(2026, 0, 1);   // a dead clock battery resets to 2000/1970: that is tampering as far as licensing goes
const MAX_TRUSTED_JUMP_MS = 400 * 86_400_000;       // the 'latest date seen' mark does not follow a clock that jumped more than ~13 months ahead (a mistake must stay recoverable)
const DAY = 86_400_000, STATUS_TTL_MS = 30_000, PERSIST_EVERY_MS = 10 * 60_000;

export interface LicenseOptions { now?: () => number; machineCode?: () => string; publicKey?: string; stateFile?: LicenseStateFile }

const PROBLEM_TEXT: Record<LicenseProblem, (d: { detail?: string; machine: string }) => string> = {
  LICENSE_MALFORMED: () => 'This is not a valid license file.',
  LICENSE_SIGNATURE: () => 'The license signature is not valid: the file was changed, damaged, or was not issued by the vendor.',
  LICENSE_MACHINE: (d) => `This license was issued for another computer (${d.detail ?? '?'}). Ask your vendor for a license for this machine code: ${d.machine}`,
  LICENSE_PRODUCT: () => 'This license is for a different product.',
  LICENSE_VERSION: () => 'This license file is from a newer version of the license system; update the application.'
};

const READ_ONLY_TEXT: Record<string, string> = {
  trial_expired: `The ${TRIAL_DAYS}-day trial has ended, so the program is read-only: you can view, export and back up your data. Enter a license in Settings → License to continue working.`,
  expired: 'The license has expired, so the program is read-only: you can view, export and back up your data. Enter a renewed license in Settings → License.',
  clock: 'The computer clock is earlier than the last recorded activity, so the program is read-only. Correct the date and time of this computer.'
};

/** Writes that stay possible in read-only mode (configuration and safety, never accounting data). Anything else that is not a read is blocked. */
const ALLOWED_WRITE_PERMS = new Set(['backup.write', 'pole.write', 'settings.write']);

/**
 * Offline activation: a vendor-signed license bound to this machine, a trial for databases without one, and a read-only mode
 * (view, export, back up — nothing posted) once the trial or the license (plus grace) is over or the clock was set back. See docs/LICENSING.md.
 */
export class LicenseService {
  private cache: { at: number; status: LicenseStatus } | null = null;
  private lastPersist = 0;
  constructor(private db: DB, private audit: AuditService, private opts: LicenseOptions = {}) {}

  private now(): number { return (this.opts.now ?? Date.now)(); }
  private key(): string { return this.opts.publicKey ?? VENDOR_PUBLIC_KEY; }
  machineCode(): string { return (this.opts.machineCode ?? currentMachineCode)(); }
  invalidate(): void { this.cache = null; }

  private row(): { trial_started: string | null; last_seen: string | null; license_text: string } {
    return this.db.prepare('SELECT trial_started, last_seen, license_text FROM license_state WHERE id = 1').get() as { trial_started: string | null; last_seen: string | null; license_text: string };
  }

  status(): LicenseStatus {
    const now = this.now();
    if (this.cache && Math.abs(now - this.cache.at) < STATUS_TTL_MS) return this.cache.status;
    const status = this.compute(now);
    this.cache = { at: now, status };
    return status;
  }

  private compute(now: number): LicenseStatus {
    const row = this.row(), file = this.opts.stateFile?.read() ?? null;
    const ms = (s: string | null | undefined): number => { const t = s ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : NaN; };
    const auditMax = ms((this.db.prepare('SELECT MAX(ts) AS m FROM audit_log').get() as { m: string | null }).m);
    // the latest moment ever seen: this database, the state file next to it, and the newest audit-log entry (work that really happened)
    const highWater = Math.max(0, ...[ms(row.last_seen), file?.lastSeen ?? NaN, auditMax].filter(Number.isFinite));
    const machine = this.machineCode();
    const base = { machineCode: machine, devKey: this.key() === DEV_PUBLIC_KEY, checkedAt: new Date(now).toISOString() };
    if (now < EARLIEST_VALID_CLOCK || (highWater && now < highWater - CLOCK_TOLERANCE_MS)) return { ...base, state: 'clock', readOnly: true, features: 'all' };

    const trialStart = Math.min(...[ms(row.trial_started), file?.trialStarted ?? NaN].filter(Number.isFinite), now);
    this.persist(now, trialStart, row.trial_started, highWater);

    let problem: LicenseStatus['problem'];
    if (row.license_text) {
      const v = verifyLicense(row.license_text, this.key(), machine);
      if (v.ok) return { ...base, ...this.licensed(v.payload, now) };
      problem = v.problem;                                    // stored but not accepted: behave as if there were none (trial rules), and say why
    }
    const trialEnd = trialStart + TRIAL_DAYS * DAY;
    if (now <= trialEnd) return { ...base, state: 'trial', readOnly: false, features: 'all', trialDaysLeft: Math.max(0, Math.ceil((trialEnd - now) / DAY)), problem };
    return { ...base, state: 'trial_expired', readOnly: true, features: 'all', trialDaysLeft: 0, problem };
  }

  private licensed(p: LicensePayload, now: number): Omit<LicenseStatus, 'machineCode' | 'devKey' | 'checkedAt'> {
    const common = { features: p.features, customer: p.customer, tier: p.tier, licenseId: p.id, expires: p.expires };
    if (p.expires === null) return { ...common, state: 'licensed', readOnly: false, daysLeft: null };
    const end = Date.parse(`${p.expires}T23:59:59Z`);
    if (now <= end) return { ...common, state: 'licensed', readOnly: false, daysLeft: Math.ceil((end - now) / DAY) };
    const graceEnd = end + GRACE_DAYS * DAY;
    if (now <= graceEnd) return { ...common, state: 'grace', readOnly: false, daysLeft: 0 - Math.floor((now - end) / DAY), graceDaysLeft: Math.ceil((graceEnd - now) / DAY) };
    return { ...common, state: 'expired', readOnly: true, daysLeft: 0 - Math.floor((now - end) / DAY), graceDaysLeft: 0 };
  }

  /** Remember the trial start and the clock high-water mark (database + state file); throttled, and never fatal. */
  private persist(now: number, trialStart: number, stored: string | null, highWater: number): void {
    const due = !stored || Date.parse(stored) !== trialStart || now - this.lastPersist > PERSIST_EVERY_MS;
    if (!due) return;
    this.lastPersist = now;
    const seen = highWater && now - highWater > MAX_TRUSTED_JUMP_MS ? highWater : Math.max(now, highWater);
    try { this.db.prepare('UPDATE license_state SET trial_started = ?, last_seen = ? WHERE id = 1').run(new Date(trialStart).toISOString(), new Date(seen).toISOString()); } catch { /* never block work because the bookkeeping failed */ }
    this.opts.stateFile?.write({ trialStarted: trialStart, lastSeen: seen });
  }

  /** May a module be switched ON now? (not in read-only mode; trial = every module; a license = the modules it lists) */
  allows(feature: string): boolean {
    const s = this.status();
    return !s.readOnly && (s.features === 'all' || s.features.includes(feature));
  }
  /** May an already-enabled module RUN? (a license that does not list it switches it off even if it was enabled during the trial) */
  canUse(feature: string): boolean {
    const s = this.status();
    return s.features === 'all' || s.features.includes(feature);
  }

  /** Read-only mode: null = allowed, otherwise the message to show. `perm` is the permission the channel needs (null = no permission needed). */
  guard(channel: string, perm: string | null): string | null {
    const s = this.status();
    if (!s.readOnly || !perm) return null;
    if (perm.endsWith('.read') || perm.endsWith('.manage') || perm === 'system.restore' || perm === 'windows.open') return null;   // reads, administration, recovery, opening a screen
    if (ALLOWED_WRITE_PERMS.has(perm) && !channel.startsWith('onboarding:')) return null;
    return READ_ONLY_TEXT[s.state] ?? READ_ONLY_TEXT.expired!;
  }

  importLicense(text: string, actor = 'system'): LicenseStatus {
    const machine = this.machineCode();
    const v = verifyLicense(text, this.key(), machine);
    if (!v.ok) throw bad(PROBLEM_TEXT[v.problem]({ detail: v.detail, machine }));
    const p = v.payload;
    if (p.expires && this.now() > Date.parse(`${p.expires}T23:59:59Z`) + GRACE_DAYS * DAY) throw bad(`This license expired on ${p.expires}. Ask your vendor for a renewed license.`);
    this.db.prepare('UPDATE license_state SET license_text = ? WHERE id = 1').run(String(text).trim());
    this.invalidate();
    this.audit.append(actor, 'license.import', 'license', p.id, { customer: p.customer, tier: p.tier, features: p.features, expires: p.expires });
    return this.status();
  }

  remove(actor = 'system'): LicenseStatus {
    this.db.prepare(`UPDATE license_state SET license_text = '' WHERE id = 1`).run();
    this.invalidate();
    this.audit.append(actor, 'license.remove', 'license', 'current', {});
    return this.status();
  }
}

export type { LicenseState };
