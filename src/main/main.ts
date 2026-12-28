import { app, BrowserWindow, dialog, net, safeStorage, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, getClock, flushClock } from './db';
import { KeyStore, type Wrapper } from './db/keystore';
import { runUnlock } from './unlock';
import { renderPdf } from './pdf';
import { devices } from './hardware/devices';
import { spawn } from 'node:child_process';
import { setStrictScope } from './db/scope';
import { createServices } from './services';
import { currentMachineCode } from './license/machine';
import { fileStateStore } from './license/stateFile';
import { ensureFiscalYear } from './services/bootstrap';
import { registerIpc } from './ipc';
import { restoreBackup } from './restore';
import { openCandidate, PORTABLE_KEYFILE } from './backup/restore-core';
import { WindowManager, isWindowKind } from './windows';
import type { WindowKind } from '../shared/types';

const DEV_URL = process.env.VITE_DEV_SERVER_URL;

/** 100 % offline: the renderer may load ONLY its own bundle. Fonts, scripts, styles are all local; any http(s)/ws(s) request is cancelled. */
function lockDownNetwork(): void {
  const ses = session.defaultSession;
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] }, (d, cb) => {
    const dev = !!DEV_URL && d.url.startsWith(DEV_URL.replace(/^http/, d.url.startsWith('ws') ? 'ws' : 'http'));
    cb({ cancel: !dev });                       // cloud/LAN sync runs in the MAIN process (Node), never through the renderer
  });
  if (!DEV_URL) {                                // Vite HMR needs inline scripts + websockets in dev only
    ses.webRequest.onHeadersReceived((details, cb) => {
      cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"] } });
    });
  }
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));   // camera, geolocation, notifications… none needed
  ses.setPermissionCheckHandler(() => false);
}

const argKind = (argv: string[]): WindowKind => {
  const v = argv.find((a) => a.startsWith('--window='))?.slice(9);
  return isWindowKind(v) ? v : 'main';
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    lockDownNetwork();                              // before ANY window exists (the unlock screen too)
    const userData = app.getPath('userData');
    const dbFile = path.join(userData, 'ledger.db');
    const migrationsDir = path.join(app.getAppPath(), 'migrations');
    const preloadPath = path.join(__dirname, 'preload.js'), rendererDir = path.join(__dirname, '../renderer');

    // ── database key: OS keychain by default (silent), passphrase on request / when the OS has no keychain
    const osWrap: Wrapper = {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (v) => safeStorage.encryptString(v).toString('base64'),
      decrypt: (b) => safeStorage.decryptString(Buffer.from(b, 'base64'))
    };
    const ks = new KeyStore(path.join(userData, 'ledger.key.json'), osWrap);
    let dek: Buffer;
    try {
      if (!ks.exists()) dek = ks.canUseOsKeychain() ? ks.create() : await runUnlock({ ks, mode: 'create', preload: preloadPath, rendererDir, devUrl: DEV_URL });
      else if (ks.mode() === 'os') dek = ks.unlock();
      else dek = await runUnlock({ ks, mode: 'unlock', preload: preloadPath, rendererDir, devUrl: DEV_URL });
    } catch (e) { dialog.showErrorBox('Arabic Ledger', `Cannot unlock the data: ${(e as Error).message}`); app.quit(); return; }

    let db;
    try { db = openDatabase(dbFile, migrationsDir, { key: dek, preMigrationDir: path.join(userData, 'pre-migration-backups') }); }     // encrypts a legacy plaintext database in place on first run
    catch (e) { dialog.showErrorBox('Arabic Ledger', `Cannot open the database: ${(e as Error).message}`); app.quit(); return; }
    const deviceId = (db.prepare(`SELECT value FROM sync_state WHERE key='device_id'`).get() as { value: string }).value;

    // peer pairing secrets are encrypted with the OS keychain (safeStorage) and never leave the main process
    const secretFor = (peer: string): string | null => {
      const r = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(`peer_secret:${peer}`) as { value: string } | undefined;
      if (!r || !safeStorage.isEncryptionAvailable()) return null;
      try { return safeStorage.decryptString(Buffer.from(r.value, 'base64')); } catch { return null; }
    };
    const services = createServices(db, { appRoot: app.getAppPath(), appVersion: app.getVersion(), dek, deviceId, isOnline: () => net.isOnline(), peerSecret: secretFor,
      license: { stateFile: fileStateStore(path.join(userData, 'ledger.license-state'), currentMachineCode()) } });

    // first-run bootstrap runs inside the default company's scope (before anyone is signed in)
    const co = db.prepare(`SELECT c.id AS companyId, b.id AS branchId FROM companies c JOIN branches b ON b.company_id = c.id ORDER BY c.code, b.code LIMIT 1`).get() as { companyId: string; branchId: string };
    ensureFiscalYear(db, new Date(), co.companyId);
    setStrictScope(true);                         // from here on a write without company/branch scope is a bug and throws

    const known = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
    const backupDir = () => services.settings.get('backup_dir') || path.join(app.getPath('documents'), 'ArabicLedgerBackups');
    const poleState = new Map<string, unknown>();

    const wm: WindowManager = new WindowManager(DEV_URL, rendererDir, preloadPath, () => undefined);
    const ipc = registerIpc(services, {
      backupDir,
      // restoring a backup must NOT clone this machine's identity: restore.ts also clears settings.terminal_id + sync_state(device_id,hlc_last)
      hardware: devices, appRoot: app.getAppPath(),
      update: {
        pick: async () => { const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Arabic Ledger update', extensions: ['alupdate'] }] }); return r.canceled ? null : (r.filePaths[0] ?? null); },
        // Windows: run the (already verified) installer and quit so it can replace the files. Elsewhere: show the file, the person installs it.
        launch: async (installer) => {
          if (process.platform === 'win32') { spawn(installer, [], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => app.quit(), 800); return { started: true, revealed: false }; }
          shell.showItemInFolder(installer); return { started: false, revealed: true };
        }
      },
      restore: (p, o) => restoreBackup(db, dbFile, known, p, o, dek),
      inspect: async (p, o) => { const c = await openCandidate(p, { ...o, dek, knownMigrations: known }); if (c.temp) fs.rmSync(c.temp, { force: true }); return c.info; },
      pickBackupFile: async () => { const r = await dialog.showOpenDialog({ properties: ['openFile'], defaultPath: backupDir(), filters: [{ name: 'Arabic Ledger backup', extensions: ['db', 'enc'] }] }); return r.canceled ? null : (r.filePaths[0] ?? null); },
      afterBackup: (dir) => { try { ks.exportPortable(path.join(dir, PORTABLE_KEYFILE)); } catch { /* the backup itself succeeded */ } },
      pickFolder: async () => { const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? null : (r.filePaths[0] ?? null); },
      importPick: async () => { const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'CSV / Excel', extensions: ['csv', 'txt', 'tsv', 'xlsx'] }] }); return r.canceled ? null : (r.filePaths[0] ?? null); },
      pickFile: async () => { const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Arabic Ledger sync bundle', extensions: ['alsync'] }] }); return r.canceled ? null : (r.filePaths[0] ?? null); },
      openWindow: (kind, opener) => { wm.open(kind, opener); },
      publish: (channel, payload, kinds, scope) => wm.broadcast(channel, payload, kinds, ipc.sameScope(scope)),
      poleState,
      security: {
        status: () => ({ encrypted: true, mode: ks.mode(), hasRecovery: ks.hasRecovery(), osAvailable: ks.canUseOsKeychain() }),
        enablePassphrase: (pw) => { ks.enablePassphrase(dek, pw); return ks.hasRecovery() ? null : ks.createRecoveryCode(dek); }, changePassphrase: (a, b) => ks.changePassphrase(a, b), disablePassphrase: () => ks.disablePassphrase(dek), recoveryCode: () => ks.createRecoveryCode(dek)
      },
      savePdf: async (html, name) => {
        const r = await dialog.showSaveDialog({ defaultPath: name, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
        if (r.canceled || !r.filePath) return null;
        fs.writeFileSync(r.filePath, await renderPdf(html)); return r.filePath;
      },
      saveFile: async (bytes, name, filterName, ext) => {
        const r = await dialog.showSaveDialog({ defaultPath: name, filters: [{ name: filterName, extensions: [ext] }] });
        if (r.canceled || !r.filePath) return null;
        fs.writeFileSync(r.filePath, bytes); return r.filePath;
      }
    }, { kindOf: (id) => wm.kindOf(id), openerOf: (id) => wm.openerOf(id) }, DEV_URL);

    // automatic backup: shortly after start and then every 6 hours, only when the last one is older than a day (setting backup_auto = 0 turns it off).
    // A missing USB drive is reported by the reminder banner, never by a crash.
    const autoBackup = () => {
      try {
        const st = services.backup.status(backupDir());
        if (!st.auto || (st.lastBackupAt && Date.now() - Date.parse(st.lastBackupAt) < 24 * 3600_000)) return;
        void services.backup.runChecked(backupDir(), st.keep).then((r) => { if (r.ok) try { ks.exportPortable(path.join(backupDir(), PORTABLE_KEYFILE)); } catch { /* ignore */ } });
      } catch { /* background failures never crash the app */ }
    };
    setTimeout(autoBackup, 30_000); setInterval(autoBackup, 6 * 3600_000).unref();

    const updated = services.updates.onStart();    // one-time record of an update that was started before the last quit
    try { services.recurringInvoices.runDue(new Date().toISOString().slice(0, 10), 'system'); } catch (e) { console.error('recurring invoices failed', e); }
    if (updated) console.log(`[update] ${updated.ok ? 'updated' : 'NOT installed'}: ${updated.from} → ${updated.to}; safety backup ${updated.backup}`);
    services.sync.start();                         // no-op in offline_only (default)
    void getClock;
    wm.open(argKind(process.argv));

    // a 2nd launch with --window=pole|kitchen|cashier|restaurant opens that surface in the running app (multi-monitor)
    app.on('second-instance', (_e, argv) => { wm.open(argKind(argv)); });
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) wm.open('main'); });
    app.on('before-quit', () => { services.sync.stop(); flushClock(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
