import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup } from './helpers';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { compareVersions, planUpdate, readManifest, UPDATE_DOMAIN } from '../src/main/update/package';
import { UpdateService } from '../src/main/services/update.service';
import { DEV_PUBLIC_KEY } from '../src/main/license/vendorKey';

/** Step 0.11 — installer configuration and offline update. */
const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools/license-issuer/license-tool.mjs');
const DEV_PRIV = path.join(ROOT, 'tools/license-issuer/dev-keys/dev-private.pem');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-upd-'));

function pack(dir: string, o: { version?: string; platform?: string; min?: string; bytes?: Buffer; name?: string } = {}) {
  const installer = path.join(dir, o.name ?? 'ArabicLedger-Setup-9.9.9.exe');
  fs.writeFileSync(installer, o.bytes ?? Buffer.from('MZ-fake-installer-'.repeat(500)));
  const out = path.join(dir, 'u.alupdate');
  const r = spawnSync(process.execPath, [TOOL, 'sign-update', '--key', DEV_PRIV, '--installer', installer, '--version', o.version ?? '9.9.9', '--platform', o.platform ?? 'win32', ...(o.min ? ['--min-version', o.min] : []), '--notes-ar', 'ميزات جديدة', '--notes-en', 'New things', '--out', out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return { installer, manifest: out };
}
const plan = (m: string, current = '0.12.0', platform: NodeJS.Platform = 'win32') => planUpdate(m, { current, platform, publicKey: DEV_PUBLIC_KEY });

describe('versions', () => {
  it('orders semver including pre-releases', () => {
    expect(compareVersions('0.12.0', '0.8.0')).toBe(1); expect(compareVersions('0.9.0', '0.12.0')).toBe(-1); expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.12.0-rc.1', '0.12.0')).toBe(-1); expect(compareVersions('0.12.0-rc.2', '0.12.0-rc.10')).toBe(-1); expect(compareVersions('0.12.0-beta', '0.12.0-alpha')).toBe(1);
    expect(() => compareVersions('x', '1.0.0')).toThrow();
  });
});

describe('signed update package (tool ⇄ application)', () => {
  it('a package signed by the vendor tool verifies, and shows version, notes and checksum', async () => {
    const d = tmp(); const { manifest, installer } = pack(d, { min: '0.8.0' });
    const p = await plan(manifest);
    expect(p.payload).toMatchObject({ version: '9.9.9', platform: 'win32', file: 'ArabicLedger-Setup-9.9.9.exe', minVersion: '0.8.0', notes: { ar: 'ميزات جديدة', en: 'New things' } });
    expect(p.installerPath).toBe(installer);
  });
  it('refuses: wrong signature key, tampered manifest, license replayed as an update, other platform, same/older version, too old to jump', async () => {
    const d = tmp(); const { manifest } = pack(d, { min: '0.10.0' });
    await expect(planUpdate(manifest, { current: '0.12.0', platform: 'win32', publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })).rejects.toThrow(/not signed by the vendor/);
    const t = fs.readFileSync(manifest, 'utf8'); const [body, sig] = t.split('\n')[1]!.split('.');
    const tampered = JSON.parse(Buffer.from(body!, 'base64url').toString()); tampered.sha256 = 'a'.repeat(64);
    fs.writeFileSync(manifest, `-----BEGIN ARABIC LEDGER UPDATE-----\n${Buffer.from(JSON.stringify(tampered)).toString('base64url')}.${sig}\n-----END ARABIC LEDGER UPDATE-----\n`);
    await expect(plan(manifest)).rejects.toThrow(/not signed by the vendor/);
    // a LICENSE signature (no domain prefix) over the same body must not be accepted as an update
    const { priv } = { priv: (await import('node:crypto')).createPrivateKey(fs.readFileSync(DEV_PRIV)) };
    const b = Buffer.from(JSON.stringify(JSON.parse(Buffer.from(body!, 'base64url').toString()))).toString('base64url');
    fs.writeFileSync(manifest, `${b}.${sign(null, Buffer.from(b, 'ascii'), priv).toString('base64url')}`);
    await expect(plan(manifest)).rejects.toThrow(/not signed/);
    fs.writeFileSync(manifest, `${b}.${sign(null, Buffer.from(UPDATE_DOMAIN + b, 'ascii'), priv).toString('base64url')}`);    // sanity: the proper domain works
    expect((await plan(manifest, '0.12.0')).payload.version).toBe('9.9.9');
    await expect(plan(manifest, '9.9.9')).rejects.toThrow(/already installed/);
    await expect(plan(manifest, '10.0.0')).rejects.toThrow(/older than the installed/);
    await expect(plan(manifest, '0.9.0')).rejects.toThrow(/Install version 0.10.0/);
    await expect(plan(manifest, '0.12.0', 'darwin')).rejects.toThrow(/for win32/);
    await expect(plan('/nope.alupdate')).rejects.toThrow(/not found/);
  });
  it('refuses a swapped, truncated or missing installer, a path-traversing file name, and garbage', async () => {
    const d = tmp(); const { manifest, installer } = pack(d);
    fs.writeFileSync(installer, Buffer.from('MZ-fake-installer-'.repeat(500)).fill(0x58, 100, 110));      // same size, different content
    await expect(plan(manifest)).rejects.toThrow(/does not match its signature/);
    fs.writeFileSync(installer, 'short'); await expect(plan(manifest)).rejects.toThrow(/incomplete or different/);
    fs.rmSync(installer); await expect(plan(manifest)).rejects.toThrow(/same folder/);
    const g = path.join(d, 'g.alupdate'); fs.writeFileSync(g, 'hello'); await expect(plan(g)).rejects.toThrow(/not an Arabic Ledger update/);
    // a signed manifest that names ../evil.exe is refused by the reader even though the signature is genuine
    const priv = (await import('node:crypto')).createPrivateKey(fs.readFileSync(DEV_PRIV));
    const body = Buffer.from(JSON.stringify({ v: 1, product: 'arabic-ledger', version: '9.9.9', platform: 'win32', file: '../evil.exe', sha256: 'a'.repeat(64), size: 5, released: '2026-01-01' })).toString('base64url');
    expect(() => readManifest(`${body}.${sign(null, Buffer.from(UPDATE_DOMAIN + body, 'ascii'), priv).toString('base64url')}`, DEV_PUBLIC_KEY)).toThrow(/outside its own folder/);
  });
});

describe('UpdateService + channels', () => {
  const admin = { id: 1, username: 'admin', displayName: 'A', role: 'admin' };
  const cashier = { id: 2, username: 'c', displayName: 'C', role: 'cashier' };
  function world(version = '0.12.0') {
    const t = setup();
    const svc = new UpdateService(t.s.settings, t.s.backup, t.s.audit, { version, publicKey: DEV_PUBLIC_KEY, platform: 'win32' });
    return { t, svc, backupDir: tmp() };
  }
  it('prepare = verify → safety backup → pending note + audit; onStart records the outcome once', async () => {
    const { t, svc, backupDir } = world(); const { manifest } = pack(tmp());
    const r = await svc.prepare(manifest, backupDir, 5, 'admin');
    expect(fs.existsSync(r.backupPath)).toBe(true); expect(r.plan.payload.version).toBe('9.9.9');
    expect(JSON.parse(t.s.settings.get('update_pending')!)).toMatchObject({ from: '0.12.0', to: '9.9.9' });
    expect(svc.onStart()).toMatchObject({ ok: false, from: '0.12.0', to: '9.9.9' });          // still the old version = installer cancelled
    expect(svc.onStart()).toBeNull();
    await svc.prepare(manifest, backupDir, 5, 'admin');
    const after = new UpdateService(t.s.settings, t.s.backup, t.s.audit, { version: '9.9.9', publicKey: DEV_PUBLIC_KEY });
    expect(after.onStart()).toMatchObject({ ok: true });
    expect(t.s.audit.verifyChain().valid).toBe(true);
  });
  it('a failing safety backup stops the update before the installer is ever started', async () => {
    const { svc } = world(); const { manifest } = pack(tmp());
    const blocker = path.join(tmp(), 'file'); fs.writeFileSync(blocker, 'x');
    await expect(svc.prepare(manifest, path.join(blocker, 'sub'), 5, 'admin')).rejects.toThrow(/NOT started because the safety backup failed/);
  });
  it('apply is administrator-only, starts the installer only after backup, and never from a cashier window', async () => {
    const { t, backupDir } = world();
    (t.s as unknown as { updates: UpdateService }).updates = new UpdateService(t.s.settings, t.s.backup, t.s.audit, { version: '0.12.0', publicKey: DEV_PUBLIC_KEY, platform: 'win32' });
    const launched: string[] = [];
    const reg = buildRegistry(t.s, { backupDir: () => backupDir, restore: async () => undefined, update: { pick: async () => null, launch: async (f) => { launched.push(f); return { started: true, revealed: false }; } } } as never);
    const { manifest, installer } = pack(tmp());
    expect(((await dispatch(reg, 'update:apply', { path: manifest }, cashier)) as { error: { code: string } }).error.code).toBe('LEDGER_FORBIDDEN');
    expect(launched).toEqual([]);
    const ok = await dispatch(reg, 'update:apply', { path: manifest }, admin) as { ok: boolean; data: { version: string; started: boolean } };
    expect(ok.ok).toBe(true); expect(ok.data).toMatchObject({ version: '9.9.9', started: true }); expect(launched).toEqual([installer]);
    expect(fs.readdirSync(backupDir).some((f) => f.startsWith('ledger-'))).toBe(true);
    const insp = await dispatch(reg, 'update:inspect', { path: manifest }, admin) as { data: { version: string; notes: { ar: string } } };
    expect(insp.data.notes.ar).toBe('ميزات جديدة');
  });
});

describe('installer configuration (electron-builder.yml)', () => {
  const yml = createRequire(import.meta.url)('js-yaml') as { load(s: string): any };
  const cfg = yml.load(fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8'));
  it('never deletes company data, lets the owner choose the folder, signs when a certificate is supplied', () => {
    expect(cfg.nsis.deleteAppDataOnUninstall).toBe(false);
    expect(cfg.nsis.oneClick).toBe(false); expect(cfg.nsis.allowToChangeInstallationDirectory).toBe(true);
    expect(cfg.win.signAndEditExecutable).toBe(true);
    expect(cfg.win.target[0].target).toBe('nsis');
    expect(cfg.artifactName).toMatch(/ArabicLedger-Setup-\$\{version\}/);
  });
  it('keeps secrets, tools, tests and key files out of the package; the native module stays outside the asar', () => {
    for (const x of ['!tools/**', '!**/*.pem', '!**/*.lic', '!**/ledger.key*', '!tests/**']) expect(cfg.files).toContain(x);
    expect(cfg.files).toEqual(expect.arrayContaining(['dist/**/*', 'migrations/**/*']));
    expect(cfg.asarUnpack.join()).toContain('better-sqlite3');
  });
  it('the package script refuses to ship the development license key', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-license-key.mjs')], { encoding: 'utf8' });
    expect(r.status).not.toBe(0);                       // dev key is still in the tree: `npm run dist` must stop
  });
});
