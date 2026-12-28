import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/main/db';
import { createServices } from '../src/main/services';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { withScope, setFallbackScope } from '../src/main/db/scope';
import { ensureFiscalYear } from '../src/main/services/bootstrap';
import { LicenseService, GRACE_DAYS, TRIAL_DAYS } from '../src/main/license/service';
import { splitLicense, verifyLicense, type LicensePayload } from '../src/main/license/format';
import { machineCodeFromSeed, machineSeed, currentMachineCode } from '../src/main/license/machine';
import { DEV_PUBLIC_KEY, VENDOR_PUBLIC_KEY } from '../src/main/license/vendorKey';
import type { SessionUser } from '../src/shared/types';

/**
 * Step 0.7 — offline activation. A license issued for machine A is rejected on machine B; the trial works without a license; expiry (after the grace
 * period), a finished trial and a clock set back switch the program to read-only (view, export, back up); modules need their license feature.
 */
const MACHINE = 'AAAA-BBBB-CCCC-DDDD', OTHER = '1111-2222-3333-4444', DAY = 86_400_000;
const ROOT = path.join(__dirname, '..');

const newKeys = () => { const k = generateKeyPairSync('ed25519'); return { pub: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), priv: k.privateKey }; };
type Keys = ReturnType<typeof newKeys>;
function mkLicense(k: Keys, o: Record<string, unknown> = {}, wrap = 0): string {
  const payload = { v: 1, product: 'arabic-ledger', id: 'LIC-T-1', customer: 'Test Co', machine: MACHINE, features: ['restaurant'], tier: 'standard', issued: '2026-01-01', expires: '2999-12-31', ...o };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign(null, Buffer.from(body, 'ascii'), k.priv).toString('base64url');
  const line = `${body}.${sig}`;
  const shown = wrap ? line.match(new RegExp(`.{1,${wrap}}`, 'g'))!.join('\n') : line;
  return `-----BEGIN ARABIC LEDGER LICENSE-----\n${shown}\n-----END ARABIC LEDGER LICENSE-----\n`;
}
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** A database + services with a controllable clock, an in-memory state file and a throw-away vendor key. */
function lab(start = Date.now()) {
  setFallbackScope(null);
  const db = openDatabase(':memory:', path.join(ROOT, 'migrations'));
  const keys = newKeys();
  const clock = { t: start };
  const file = { data: null as { trialStarted: number; lastSeen: number } | null, read() { return this.data; }, write(v: { trialStarted: number; lastSeen: number }) { this.data = v; } };
  const opts = { now: () => clock.t, machineCode: () => MACHINE, publicKey: keys.pub, stateFile: file };
  const s = createServices(db, { deviceId: 'LIC', license: opts });
  const sc = db.prepare(`SELECT c.id AS companyId, b.id AS branchId, t.id AS terminalId FROM companies c JOIN branches b ON b.company_id = c.id JOIN terminals t ON t.branch_id = b.id LIMIT 1`).get() as { companyId: string; branchId: string; terminalId: string };
  ensureFiscalYear(db, new Date(), sc.companyId);
  const reg = buildRegistry(s, { backupDir: () => os.tmpdir(), restore: async () => undefined });
  const user = (role: string): SessionUser => ({ id: 1, username: role, displayName: role, role, scope: { ...sc, companyName: 'c', branchName: 'b' } });
  const call = (role: string, ch: string, payload: unknown = {}) => dispatch(reg, ch, payload, user(role));
  const advance = (days: number) => { clock.t += days * DAY; s.license.invalidate(); };
  const restart = () => new LicenseService(db, s.audit, opts);
  return { db, s, sc, keys, clock, file, reg, call, advance, restart, as: <T>(fn: () => T) => withScope(sc, fn), opts };
}

describe('machine code', () => {
  it('is 4×4 hex, stable, and depends on the machine', () => {
    expect(machineCodeFromSeed('seed-a')).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(machineCodeFromSeed('seed-a')).toBe(machineCodeFromSeed('seed-a'));
    expect(machineCodeFromSeed('seed-a')).not.toBe(machineCodeFromSeed('seed-b'));
    expect(currentMachineCode()).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/); expect(currentMachineCode()).toBe(currentMachineCode());
  });
  it('uses the operating system id and falls back when it cannot be read', () => {
    expect(machineSeed('linux', { linux: () => 'os-id' })).toBe('os-id');
    expect(machineSeed('win32', { win32: () => 'win-guid' })).toBe('win-guid');
    expect(machineSeed('darwin', { darwin: () => null }, () => 'fallback-seed')).toBe('fallback-seed');
    expect(machineSeed('linux', { linux: () => null }, () => null)).toBe('unknown');
  });
});

describe('license file', () => {
  const k = newKeys();
  it('verifies, with or without the armor and even when an e-mail client wrapped the lines', () => {
    const text = mkLicense(k);
    for (const t of [text, text.split('\n')[1]!, mkLicense(k, {}, 60), '  \n' + text + '\n  ']) {
      const v = verifyLicense(t, k.pub, MACHINE); expect(v.ok).toBe(true);
      if (v.ok) expect(v.payload).toMatchObject({ customer: 'Test Co', machine: MACHINE, features: ['restaurant'] });
    }
    expect(verifyLicense(text, k.pub, MACHINE.toLowerCase()).ok).toBe(true);
    expect(splitLicense('hello')).toBeNull();
  });
  it('rejects a changed file, another vendor\'s key, another machine, another product, a newer format and garbage', () => {
    const text = mkLicense(k); const problem = (t: string, key = k.pub, machine = MACHINE) => { const v = verifyLicense(t, key, machine); return v.ok ? 'OK' : v.problem; };
    const [head, body, tail] = text.split('\n') as [string, string, string]; const [b64, sig] = body.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b64, 'base64url').toString()), customer: 'Thief Ltd', expires: '3000-01-01' })).toString('base64url');
    expect(problem(`${head}\n${forged}.${sig}\n${tail}`)).toBe('LICENSE_SIGNATURE');          // payload edited, signature kept
    expect(problem(text, newKeys().pub)).toBe('LICENSE_SIGNATURE');                           // not signed by the vendor
    expect(problem(text, k.pub, OTHER)).toBe('LICENSE_MACHINE');                              // issued for another computer
    expect(problem(mkLicense(k, { product: 'something-else' }))).toBe('LICENSE_PRODUCT');
    expect(problem(mkLicense(k, { v: 2 }))).toBe('LICENSE_VERSION');
    expect(problem(mkLicense(k, { machine: 'not-a-code' }))).toBe('LICENSE_MALFORMED');
    expect(problem(mkLicense(k, { features: ['Bad Feature!'] }))).toBe('LICENSE_MALFORMED');
    expect(problem(mkLicense(k, { expires: 'tomorrow' }))).toBe('LICENSE_MALFORMED');
    for (const junk of ['', 'garbage', 'a.b', '-----BEGIN ARABIC LEDGER LICENSE-----']) expect(problem(junk)).toBe('LICENSE_MALFORMED');
    const bad = verifyLicense(text, k.pub, OTHER); expect(!bad.ok && bad.detail).toBe(MACHINE);
  });
});

describe('the vendor tool (tools/license-issuer/license-tool.mjs) and the application agree', () => {
  const tool = (...a: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'tools/license-issuer/license-tool.mjs'), ...a], { encoding: 'utf8' });
  it('keygen → issue → the application accepts it; the key pair is never overwritten; bad input is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-tool-'));
    expect(tool('keygen', '--out', path.join(dir, 'keys')).status).toBe(0);
    expect(tool('keygen', '--out', path.join(dir, 'keys')).status).toBe(1);
    const pub = fs.readFileSync(path.join(dir, 'keys/vendor-public.txt'), 'utf8').trim();
    const out = path.join(dir, 'a.lic');
    const r = tool('issue', '--key', path.join(dir, 'keys/vendor-private.pem'), '--machine', MACHINE.toLowerCase(), '--customer', 'Café Ünïcode', '--features', 'restaurant,factory', '--tier', 'pro', '--expires', '2030-06-30', '--out', out);
    expect(r.status, r.stderr).toBe(0);
    const v = verifyLicense(fs.readFileSync(out, 'utf8'), pub, MACHINE);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.payload).toMatchObject({ customer: 'Café Ünïcode', features: ['restaurant', 'factory'], tier: 'pro', expires: '2030-06-30', machine: MACHINE } as Partial<LicensePayload>);
    const per = path.join(dir, 'p.lic');
    expect(tool('issue', '--key', path.join(dir, 'keys/vendor-private.pem'), '--machine', MACHINE, '--customer', 'X', '--perpetual', '--out', per).status).toBe(0);
    const pv = verifyLicense(fs.readFileSync(per, 'utf8'), pub, MACHINE); expect(pv.ok && pv.payload.expires).toBe(null);
    expect(tool('inspect', out, '--pub', path.join(dir, 'keys/vendor-public.txt')).stdout).toContain('signature: VALID');
    for (const bad of [['--machine', 'XYZ'], ['--expires', 'soon'], ['--features', 'Bad Feature']]) {
      const base = ['issue', '--key', path.join(dir, 'keys/vendor-private.pem'), '--machine', MACHINE, '--customer', 'X', '--expires', '2030-01-01', '--out', path.join(dir, 'z.lic')];
      const i = base.indexOf(bad[0]!); const args = i >= 0 ? base.map((x, j) => (j === i + 1 ? bad[1]! : x)) : [...base, ...bad];
      expect(tool(...args).status, bad.join(' ')).toBe(1);
    }
    expect(tool('issue', '--key', path.join(dir, 'keys/vendor-private.pem'), '--machine', MACHINE).status).toBe(1);   // customer missing
  });
  it('the committed DEVELOPMENT key pair is consistent, and is the key the build currently trusts (the release check refuses it)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-dev-')); const out = path.join(dir, 'd.lic');
    expect(tool('issue', '--key', path.join(ROOT, 'tools/license-issuer/dev-keys/dev-private.pem'), '--machine', MACHINE, '--customer', 'Dev', '--perpetual', '--out', out).status).toBe(0);
    expect(verifyLicense(fs.readFileSync(out, 'utf8'), DEV_PUBLIC_KEY, MACHINE).ok).toBe(true);
    expect(fs.readFileSync(path.join(ROOT, 'tools/license-issuer/dev-keys/dev-public.txt'), 'utf8').trim()).toBe(DEV_PUBLIC_KEY);
    expect(VENDOR_PUBLIC_KEY).toBe(DEV_PUBLIC_KEY);
    const guard = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-license-key.mjs')], { encoding: 'utf8' });
    expect(guard.status).toBe(1);
  });
});

describe('what ships', () => {
  it('the installer configuration can never include the license tool, signing keys or issued licenses', () => {
    const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
    const files = yml.slice(yml.indexOf('files:'), yml.indexOf('asarUnpack:'));
    expect(files).toContain('!tools/**'); expect(files).toContain('!**/*.pem'); expect(files).toContain('!**/*.lic');
    expect(files).not.toMatch(/^\s*-\s*"?tools/m);
    expect(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.dist).toContain('check:license-key');   // packaging runs the release-key guard first
  });
});

describe('trial', () => {
  it('starts with the first run: every module, full function, 30 days', () => {
    const t = lab(); const st = t.s.license.status();
    expect(st).toMatchObject({ state: 'trial', readOnly: false, features: 'all', trialDaysLeft: TRIAL_DAYS, machineCode: MACHINE, devKey: false });
    expect(t.s.license.allows('restaurant')).toBe(true);
  });
  it('counts down, then ends read-only — the same after a restart', () => {
    const t = lab();
    t.advance(10); expect(t.s.license.status()).toMatchObject({ state: 'trial', trialDaysLeft: 20 });
    t.advance(19.5); expect(t.s.license.status()).toMatchObject({ state: 'trial', readOnly: false, trialDaysLeft: 1 });
    t.advance(1); const end = t.s.license.status(); expect(end).toMatchObject({ state: 'trial_expired', readOnly: true, trialDaysLeft: 0 });
    expect(t.restart().status().state).toBe('trial_expired');
  });
  it('a fresh or emptied database next to the signed state file does not restart the trial', () => {
    const t = lab(); t.advance(31);
    t.s.license.status();                                                                        // persists the facts
    t.db.prepare('UPDATE license_state SET trial_started = NULL, last_seen = NULL').run();       // "new" database
    const again = t.restart(); expect(again.status().state).toBe('trial_expired');               // the state file remembers
  });
});

describe('importing a license', () => {
  it('a license for THIS machine is accepted: features, customer, expiry; the trial no longer matters', () => {
    const t = lab(); t.advance(40);                                                              // trial over …
    expect(t.s.license.status().readOnly).toBe(true);
    const exp = iso(new Date(t.clock.t + 100 * DAY));
    const st = t.as(() => t.s.license.importLicense(mkLicense(t.keys, { expires: exp }), 'admin'));     // … until the license arrives
    expect(st).toMatchObject({ state: 'licensed', readOnly: false, features: ['restaurant'], customer: 'Test Co', tier: 'standard', licenseId: 'LIC-T-1', expires: exp });
    expect(st.daysLeft!).toBeGreaterThanOrEqual(99); expect(st.daysLeft!).toBeLessThanOrEqual(101);
    expect(t.restart().status().state).toBe('licensed');                                          // stored
    const audit = t.db.prepare(`SELECT payload FROM audit_log WHERE action = 'license.import'`).get() as { payload: string };
    expect(audit.payload).toContain('Test Co'); expect(audit.payload).not.toContain('BEGIN ARABIC');   // who/what, never the file
  });
  it('a license issued for ANOTHER machine is rejected, and nothing is stored', () => {
    const t = lab();
    expect(() => t.s.license.importLicense(mkLicense(t.keys, { machine: OTHER }))).toThrow(new RegExp(`${OTHER}.*${MACHINE}`));
    expect(() => t.s.license.importLicense(mkLicense(newKeys()))).toThrow('signature');
    expect(() => t.s.license.importLicense('nonsense nonsense nonsense nonsense nonsense')).toThrow('not a valid license');
    expect((t.db.prepare('SELECT license_text t FROM license_state').get() as { t: string }).t).toBe('');
    expect(t.s.license.status().state).toBe('trial');
  });
  it('a license that already ran out beyond the grace period is refused; one inside it is accepted; a renewal replaces the old one; remove goes back to the trial', () => {
    const t = lab();
    expect(() => t.s.license.importLicense(mkLicense(t.keys, { expires: iso(new Date(t.clock.t - (GRACE_DAYS + 2) * DAY)) }))).toThrow('expired');
    expect(t.s.license.importLicense(mkLicense(t.keys, { expires: iso(new Date(t.clock.t - 3 * DAY)) })).state).toBe('grace');
    expect(t.s.license.importLicense(mkLicense(t.keys, { id: 'LIC-T-2', features: ['restaurant', 'factory'], expires: '2999-12-31' })).licenseId).toBe('LIC-T-2');
    expect(t.s.license.remove('admin').state).toBe('trial');
  });
  it('a stored license that no longer verifies (different vendor key) behaves like no license and says why', () => {
    const t = lab(); t.s.license.importLicense(mkLicense(t.keys));
    const other = new LicenseService(t.db, t.s.audit, { ...t.opts, publicKey: newKeys().pub });
    expect(other.status()).toMatchObject({ state: 'trial', problem: 'LICENSE_SIGNATURE' });
  });
});

describe('expiry, grace and read-only', () => {
  it('licensed until the end of the last day, then grace (fully working, warned), then read-only', () => {
    const t = lab(Date.UTC(2026, 11, 1, 10)); const lic = mkLicense(t.keys, { expires: '2026-12-31' }); t.s.license.importLicense(lic);
    t.clock.t = Date.UTC(2026, 11, 31, 23, 0); t.s.license.invalidate(); expect(t.s.license.status()).toMatchObject({ state: 'licensed', readOnly: false });   // still the last day
    t.clock.t = Date.UTC(2027, 0, 1, 1, 0); t.s.license.invalidate(); expect(t.s.license.status()).toMatchObject({ state: 'grace', readOnly: false, daysLeft: 0, graceDaysLeft: GRACE_DAYS });
    t.advance(GRACE_DAYS - 1); expect(t.s.license.status()).toMatchObject({ state: 'grace', readOnly: false });
    t.advance(2); expect(t.s.license.status()).toMatchObject({ state: 'expired', readOnly: true, graceDaysLeft: 0 });
    expect(t.s.license.canUse('restaurant')).toBe(true);                                         // data stays viewable
    expect(t.s.license.allows('restaurant')).toBe(false);                                        // but nothing new is switched on
  });
  it('a perpetual license never expires', () => {
    const t = lab(); t.s.license.importLicense(mkLicense(t.keys, { expires: null })); t.advance(3650);
    expect(t.s.license.status()).toMatchObject({ state: 'licensed', readOnly: false, daysLeft: null, expires: null });
  });
});

describe('clock set back', () => {
  it('is detected after the clock moved back by more than a day, and recovers when the clock is right again', () => {
    const t = lab(); t.s.license.status();                                                       // records "now"
    t.clock.t -= 3 * DAY; t.s.license.invalidate();
    expect(t.s.license.status()).toMatchObject({ state: 'clock', readOnly: true });
    t.clock.t += 3 * DAY; t.s.license.invalidate();
    expect(t.s.license.status().state).toBe('trial');
  });
  it('small corrections (time zone, daylight saving, drift) are tolerated', () => {
    const t = lab(); t.s.license.status(); t.clock.t -= 20 * 3600_000; t.s.license.invalidate();
    expect(t.s.license.status().readOnly).toBe(false);
  });
  it('survives a restart, and is still caught if the database copy of the mark is wiped (state file) or both are wiped (newest audit entry)', () => {
    const t = lab(); t.s.license.status(); t.clock.t -= 5 * DAY;
    expect(t.restart().status().state).toBe('clock');                                            // database copy
    t.db.prepare('UPDATE license_state SET last_seen = NULL').run();
    expect(t.restart().status().state).toBe('clock');                                            // state-file copy
    t.file.data = null;
    t.as(() => t.s.audit.append('x', 'probe', 'thing', '1', {}));                                // real work leaves a real timestamp
    expect(t.restart().status().state).toBe('clock');                                            // newest audit-log entry
  });
  it('a clock reset to year 2000 (dead battery) is read-only, not a free trial', () => {
    const t = lab(Date.UTC(2000, 0, 1));
    expect(t.s.license.status()).toMatchObject({ state: 'clock', readOnly: true });
  });
  it('a clock that jumped far ahead by mistake does not lock the machine for good once corrected', () => {
    const t = lab(); t.s.license.status();
    t.advance(900); t.s.license.status();                                                        // wrong date 2½ years ahead (not trusted as the "latest date seen")
    t.advance(-900); expect(t.s.license.status().state).toBe('trial');
  });
});

describe('read-only mode: view, export and back up — nothing is posted', () => {
  const readOnly = () => { const t = lab(); t.advance(TRIAL_DAYS + 1); expect(t.s.license.status().readOnly).toBe(true); return t; };
  it('the guard blocks every write permission except configuration and safety, and lets reads, management and recovery through', () => {
    const t = readOnly(); const g = (ch: string, perm: string | null) => t.s.license.guard(ch, perm);
    for (const [ch, perm] of [['journal:post', 'journal.write'], ['pos:checkout', 'pos.write'], ['payments:record', 'sales.write'], ['payments:record', 'purchasing.write'], ['payroll:post', 'payroll.write'],
      ['assets:depreciate', 'assets.write'], ['periods:close', 'periods.write'], ['fx:revalue', 'fx.write'], ['inventory:adjust', 'inventory.write'], ['accounts:create', 'accounts.write'],
      ['contacts:create', 'contacts.write'], ['items:create', 'items.write'], ['org:createCompany', 'org.write'], ['budgets:set', 'reports.write'], ['sync:importBundle', 'sync.write'],
      ['onboarding:complete', 'settings.write'], ['onboarding:skip', 'settings.write'], ['restaurant:openCheck', 'restaurant.write'], ['kds:setLine', 'kitchen.write']] as [string, string][])
      expect(g(ch, perm), `${ch} (${perm}) must be blocked`).toContain('read-only');
    for (const [ch, perm] of [['journal:list', 'journal.read'], ['reports:trialBalance', 'reports.read'], ['backup:run', 'backup.write'], ['backup:restore', 'system.restore'], ['settings:set', 'settings.write'],
      ['pole:show', 'pole.write'], ['users:create', 'users.manage'], ['plugins:setEnabled', 'plugins.manage'], ['security:status', 'security.manage'], ['license:import', 'license.manage'],
      ['windows:open', 'windows.open'], ['ui:setMode', null], ['org:me', null], ['export:invoicePdf', 'sales.read']] as [string, string | null][])
      expect(g(ch, perm), `${ch} (${perm}) must be allowed`).toBeNull();
  });
  it('every static permission of every real channel is read / write / manage / restore, so the rule above covers all of them', () => {
    const t = readOnly(); const src = fs.readFileSync(path.join(ROOT, 'src/main/ipc/registry.ts'), 'utf8');
    const perms = [...src.matchAll(/^\s+'[a-zA-Z]+:[a-zA-Z]+': h\('([a-z.*]+)'/gm)].map((m) => m[1]!);
    expect(perms.length).toBeGreaterThan(80);
    for (const p of perms) expect(p, p).toMatch(/\.(read|write|manage)$|^(system\.restore|windows\.open)$/);
    void t;
  });
  it('through the real dispatch: reads and recovery work, a write answers LEDGER_READ_ONLY, and the code is distinct from "forbidden"', async () => {
    const t = lab();
    const create = { kind: 'customer', nameAr: 'عميل' };
    expect((await t.call('admin', 'contacts:create', create)).ok).toBe(true);                    // trial: works
    t.advance(TRIAL_DAYS + 1);
    const w = await t.call('admin', 'contacts:create', { ...create, nameAr: 'عميل ٢' });
    expect(w.ok).toBe(false); if (!w.ok) { expect(w.error.code).toBe('LEDGER_READ_ONLY'); expect(w.error.message).toContain('Settings → License'); }
    expect((await t.call('admin', 'contacts:list')).ok).toBe(true);
    expect((await t.call('admin', 'reports:trialBalance')).ok).toBe(true);
    expect((await t.call('admin', 'backup:run')).ok).toBe(true);
    const nobody = await t.call('cashier', 'contacts:create', create); expect(!nobody.ok && nobody.error.code).toBe('LEDGER_FORBIDDEN');   // permission is judged first
  });
  it('module channels are covered too, and a license is the way out', async () => {
    const t = lab(); t.as(() => t.s.plugins.enable('restaurant', 'admin'));
    const send = { channel: 'takeaway' };
    expect((await t.call('waiter', 'restaurant:openCheck', send)).ok).toBe(true);
    t.advance(TRIAL_DAYS + 1);
    const blocked = await t.call('waiter', 'restaurant:openCheck', send); expect(!blocked.ok && blocked.error.code).toBe('LEDGER_READ_ONLY');
    expect((await t.call('kitchen', 'kds:list')).ok).toBe(true);
    const imp = await t.call('admin', 'license:import', { text: mkLicense(t.keys, { expires: '2999-12-31' }) }); expect(imp.ok).toBe(true);
    expect((await t.call('waiter', 'restaurant:openCheck', send)).ok).toBe(true);            // works again at once
  });
});

describe('modules need their license feature', () => {
  it('trial: every module; a license: only the modules it lists; nothing new in read-only mode', () => {
    const t = lab();
    t.as(() => { t.s.plugins.enable('restaurant', 'a'); t.s.plugins.enable('factory', 'a'); });          // trial = everything
    t.as(() => { t.s.plugins.disable('restaurant', 'a'); t.s.plugins.disable('factory', 'a'); });
    t.s.license.importLicense(mkLicense(t.keys, { features: ['restaurant'] }));
    expect(() => t.as(() => t.s.plugins.enable('factory', 'a'))).toThrow('not included in this license');
    t.as(() => t.s.plugins.enable('restaurant', 'a'));
    expect(t.s.plugins.list().map((p) => [p.id, p.licensed])).toEqual([['restaurant', true], ['factory', false], ['clinic', false], ['farm', false], ['exchange', false]]);
  });
  it('a module switched on during the trial stops working when the license that replaces the trial does not include it', async () => {
    const t = lab(); t.as(() => { t.s.plugins.enable('restaurant', 'a'); t.s.plugins.enable('factory', 'a'); });
    expect((await t.call('kitchen', 'kds:list')).ok).toBe(true);
    t.s.license.importLicense(mkLicense(t.keys, { features: ['factory'] }));
    const r = await t.call('kitchen', 'kds:list'); expect(!r.ok && r.error.message).toContain('not included in this license');
    expect(() => t.s.plugins.service('factory')).not.toThrow();
  });
  it('read-only mode: modules that were on stay viewable (if licensed), none can be switched on', async () => {
    const t = lab(); t.as(() => t.s.plugins.enable('restaurant', 'a')); t.advance(TRIAL_DAYS + 1);
    expect((await t.call('kitchen', 'kds:list')).ok).toBe(true);
    expect(() => t.as(() => t.s.plugins.enable('factory', 'a'))).toThrow('not included in this license');
    const via = await t.call('admin', 'plugins:setEnabled', { id: 'factory', enabled: true }); expect(via.ok).toBe(false);
    const off = await t.call('admin', 'plugins:setEnabled', { id: 'restaurant', enabled: false }); expect(off.ok).toBe(true);     // switching off is fine
  });
});

describe('license channels', () => {
  it('anyone signed in sees the status; only an administrator imports or removes; bad input is refused with the reason', async () => {
    const t = lab();
    for (const role of ['cashier', 'accountant', 'admin']) { const r = await t.call(role, 'license:status'); expect(r.ok && (r.data as { state: string }).state).toBe('trial'); }
    for (const role of ['accountant', 'cashier', 'branch_manager']) expect((await t.call(role, 'license:import', { text: mkLicense(t.keys) })).ok, role).toBe(false);
    expect((await t.call('admin', 'license:import', { text: 'short' })).ok).toBe(false);
    const wrong = await t.call('admin', 'license:import', { text: mkLicense(t.keys, { machine: OTHER }) }); expect(!wrong.ok && wrong.error.message).toContain(MACHINE);
    expect((await t.call('admin', 'license:import', { text: mkLicense(t.keys, { customer: 'Acme' }) })).ok).toBe(true);
    const st = await t.call('cashier', 'license:status'); expect(st.ok && (st.data as { customer: string }).customer).toBe('Acme');
    expect((await t.call('accountant', 'license:remove')).ok).toBe(false);
    expect((await t.call('admin', 'license:remove')).ok).toBe(true);
  });
  it('the database has the single license row', () => {
    const t = lab();
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM license_state').get()).toEqual({ n: 1 });
    expect(() => t.db.prepare(`INSERT INTO license_state(id) VALUES (2)`).run()).toThrow();
  });
});
