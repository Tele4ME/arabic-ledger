import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup } from './helpers';
import { AuthService, can } from '../src/main/services/auth.service';
import { BackupService, decryptFile, encryptFile } from '../src/main/services/backup.service';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';

let t: ReturnType<typeof setup>;
let tmp: string;
beforeEach(() => { t = setup(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-')); });

describe('auth', () => {
  it('has no default account: first run creates the admin, once', () => {
    expect(t.s.auth.needsSetup()).toBe(true);
    expect(t.code(() => t.s.auth.setupAdmin({ username: 'admin', displayName: 'مدير', password: 'short' }))).toBe('LEDGER_INVALID_INPUT');
    const admin = t.s.auth.setupAdmin({ username: 'admin', displayName: 'مدير', password: 'correct horse' });
    expect(admin.role).toBe('admin');
    expect(t.s.auth.needsSetup()).toBe(false);
    expect(t.code(() => t.s.auth.setupAdmin({ username: 'x1x', displayName: 'x', password: 'another long one' }))).toBe('LEDGER_BAD_STATE');
    expect(t.s.auth.login('ADMIN', 'correct horse').username).toBe('admin');
    const h = (t.db.prepare('SELECT password_hash AS h FROM users').get() as { h: string }).h;
    expect(h.startsWith('scrypt$')).toBe(true); expect(h).not.toContain('correct horse');
  });

  it('locks the account after repeated failures and unlocks after the window', () => {
    let clock = Date.parse('2026-03-01T10:00:00Z');
    const auth = new AuthService(t.db, t.s.audit, () => clock);
    auth.createUser({ username: 'sara', displayName: 'سارة', role: 'accountant', password: 'password-123' });
    for (let i = 0; i < 5; i++) expect(t.code(() => auth.login('sara', 'wrong-password'))).toBe('LEDGER_AUTH_FAILED');
    expect(t.code(() => auth.login('sara', 'password-123'))).toBe('LEDGER_LOCKED');
    clock += 16 * 60_000;
    expect(auth.login('sara', 'password-123').role).toBe('accountant');
    expect(t.code(() => auth.login('nobody', 'password-123'))).toBe('LEDGER_AUTH_FAILED');
  });

  it('protects the last administrator and applies role permissions', () => {
    const admin = t.s.auth.setupAdmin({ username: 'admin', displayName: 'a', password: 'correct horse' });
    expect(t.code(() => t.s.auth.update(admin.id, { role: 'viewer' }))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.s.auth.update(admin.id, { isActive: false }))).toBe('LEDGER_BAD_STATE');
    expect(can('admin', 'users.manage')).toBe(true);
    expect(can('accountant', 'journal.write')).toBe(true); expect(can('accountant', 'users.manage')).toBe(false); expect(can('accountant', 'settings.write')).toBe(false);
    expect(can('sales', 'sales.write')).toBe(true); expect(can('sales', 'purchasing.write')).toBe(false); expect(can('sales', 'journal.write')).toBe(false);
    expect(can('viewer', 'payroll.read')).toBe(false); expect(can('accountant', 'payroll.write')).toBe(true); expect(can('viewer', 'reports.read')).toBe(true); expect(can('viewer', 'journal.write')).toBe(false);
    t.s.auth.changePassword(admin.id, 'correct horse', 'a brand new one');
    expect(t.s.auth.login('admin', 'a brand new one').id).toBe(admin.id);
    expect(t.code(() => t.s.auth.changePassword(admin.id, 'wrong', 'whatever long'))).toBe('LEDGER_AUTH_FAILED');
  });
});

describe('backup', () => {
  it('creates a verified snapshot, rejects bad files and future versions', () => {
    t.s.journal.postNow({ date: '2026-03-01', description: 'x', lines: [{ accountId: t.acct('1101'), debitMinor: 100, creditMinor: 0 }, { accountId: t.acct('4101'), debitMinor: 0, creditMinor: 100 }] });
    const dest = path.join(tmp, 'b.db');
    const r = t.s.backup.create(dest);
    expect(r.sizeBytes).toBeGreaterThan(0); expect(r.sha256).toHaveLength(64);
    const v = BackupService.validate(dest, ['001_core.sql', '002_seed_coa.sql', '003_security_settings.sql', '004_commercial.sql', '005_assets_payroll.sql', '006_multi_entity_uuid.sql', '007_plugins.sql', '008_employees_branch_defaults.sql', '009_ui_mode.sql', '010_pin_login.sql', '011_license.sql', '012_reports_vat_pricing.sql', '013_store.sql', '014_services.sql', '015_warehouse.sql']);
    expect(v.ok).toBe(true);
    expect(BackupService.validate(dest, ['001_core.sql']).ok).toBe(false);           // made by a newer version
    fs.writeFileSync(path.join(tmp, 'junk.db'), 'not a database');
    expect(BackupService.validate(path.join(tmp, 'junk.db')).ok).toBe(false);
    expect(t.code(() => t.s.backup.create(dest))).toBe('LEDGER_INVALID_INPUT');       // never overwrites
  });

  it('encrypts with AES-GCM: round trip, wrong password and tampering fail', async () => {
    const plain = path.join(tmp, 'p.db'); fs.writeFileSync(plain, Buffer.alloc(300_000, 7));
    const enc = path.join(tmp, 'p.db.enc');
    await encryptFile(plain, enc, 'long password 1');
    expect(fs.statSync(enc).size).toBe(300_000 + 32 + 16);
    expect(fs.readFileSync(enc).includes(Buffer.alloc(64, 7))).toBe(false);          // really encrypted
    const out = path.join(tmp, 'out.db');
    await decryptFile(enc, out, 'long password 1');
    expect(fs.readFileSync(out).equals(fs.readFileSync(plain))).toBe(true);
    await expect(decryptFile(enc, path.join(tmp, 'bad.db'), 'wrong password')).rejects.toThrow();
    const tampered = Buffer.from(fs.readFileSync(enc)); tampered[1000] = (tampered[1000] ?? 0) ^ 1;
    fs.writeFileSync(path.join(tmp, 't.enc'), tampered);
    await expect(decryptFile(path.join(tmp, 't.enc'), path.join(tmp, 'bad2.db'), 'long password 1')).rejects.toThrow();
    expect(fs.existsSync(path.join(tmp, 'bad2.db'))).toBe(false);
    await expect(encryptFile(plain, path.join(tmp, 'x.enc'), 'short')).rejects.toThrow();
  });

  it('runs a scheduled backup and prunes to the newest N', async () => {
    const dir = path.join(tmp, 'sched');
    fs.mkdirSync(dir);
    for (const n of ['20250101-000000', '20250102-000000', '20250103-000000']) fs.writeFileSync(path.join(dir, `ledger-${n}.db`), 'old');
    const r = await t.s.backup.runScheduled(dir, 2, 'long password 1');
    expect(r.path.endsWith('.db.enc')).toBe(true);
    expect(t.s.backup.list(dir).length).toBe(2);
    expect(r.pruned.length).toBe(2);
  });
});

describe('ipc dispatch', () => {
  it('requires a session, enforces role permissions per document kind, and maps errors', async () => {
    const reg = buildRegistry(t.s, { backupDir: () => tmp, restore: async () => undefined });
    const mk = (role: 'sales' | 'accountant' | 'viewer' | 'admin') => ({ id: 1, username: role, displayName: role, role });
    const lines = [{ accountId: t.acct('1101'), debit: '5.00' }, { accountId: t.acct('4101'), credit: '5.00' }];

    expect((await dispatch(reg, 'journal:list', {}, null)).ok).toBe(false);
    expect((await dispatch(reg, 'nope:x', {}, mk('admin')) as { error: { code: string } }).error.code).toBe('LEDGER_NOT_FOUND');
    expect((await dispatch(reg, 'constructor', {}, mk('admin')) as { error: { code: string } }).error.code).toBe('LEDGER_NOT_FOUND');
    expect((await dispatch(reg, 'journal:createDraft', { date: '2026-03-01', description: 'x', lines }, mk('sales')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    expect((await dispatch(reg, 'journal:createDraft', { date: '2026-03-01', description: 'x', lines }, mk('viewer')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    const ok = await dispatch(reg, 'journal:createDraft', { date: '2026-03-01', description: 'x', lines }, mk('accountant'));
    expect(ok.ok).toBe(true);
    const bad = await dispatch(reg, 'journal:post', { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }, mk('accountant')) as { ok: boolean; error: { code: string } };
    expect(bad.error.code).toBe('LEDGER_NOT_FOUND');
    // schema contract: malformed ids / dates / amounts / extra smuggled fields never reach the services
    const code = async (ch: string, pl: unknown) => ((await dispatch(reg, ch, pl, mk('accountant'))) as { error?: { code: string } }).error?.code;
    expect(await code('journal:post', { id: 999 })).toBe('LEDGER_INVALID_INPUT');
    expect(await code('journal:createDraft', { date: '01/03/2026', description: 'x', lines })).toBe('LEDGER_INVALID_INPUT');
    expect(await code('journal:createDraft', { date: '2026-03-01', description: 'x', lines: [{ accountId: 1, debit: '1e9' }] })).toBe('LEDGER_INVALID_INPUT');
    const spoof = await dispatch(reg, 'journal:createDraft', { date: '2026-03-01', description: 'x', lines, sourceType: 'sales_invoice', sourceId: 'X' }, mk('accountant')) as { ok: boolean; data: { sourceType: string | null } };
    expect(spoof.ok).toBe(true); expect(spoof.data.sourceType).toBe('manual');           // sourceType is stripped: manual entries cannot impersonate system postings
    expect((await dispatch(reg, 'journal:list', [] as never, mk('admin')) as { error: { code: string } }).error.code).toBe('LEDGER_INVALID_INPUT');

    // purchasing documents need purchasing rights, sales documents need sales rights
    const supp = t.s.contacts.create({ kind: 'supplier', nameAr: 'مورد' }).id;
    const po = { kind: 'purchase', contactId: supp, issueDate: '2026-03-01', lines: [{ description: 'x', qty: '1', unitPrice: '10.00' }] };
    expect((await dispatch(reg, 'invoices:createDraft', po, mk('sales')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    const draft = await dispatch(reg, 'invoices:createDraft', po, mk('accountant'));
    expect(draft.ok).toBe(true);
    expect((await dispatch(reg, 'invoices:issue', { id: (draft as { data: { id: string } }).data.id }, mk('sales')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    expect((await dispatch(reg, 'backup:restore', { path: 'x' }, mk('accountant')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    expect((await dispatch(reg, 'users:list', {}, mk('accountant')) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    expect((await dispatch(reg, 'users:list', {}, mk('admin'))).ok).toBe(true);
  });
});
