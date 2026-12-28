import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Step 0.2 — the app starts for real (Electron + encrypted SQLite + preload + renderer), a fresh install can create its first
 * administrator, completes the setup wizard (UAE, Store + Restaurant), lands on the right home screen, every screen in the admin menu opens in Arabic (RTL)
 * and English (LTR) without a crash or a console error, a module can be switched off and on from Settings → Modules, Simple/Advanced mode works, and a
 * cashier with a PIN signs in on the shared terminal into a single kiosk screen, and the trial banner and machine code show under Settings → License.
 * Needs `npm run build` first (the `test:e2e` script does it).
 */
const ROOT = path.resolve(__dirname, '..');
const PASSPHRASE = 'e2e-passphrase-123';              // only used where the OS has no keychain (headless Linux CI) → the unlock window appears
const ADMIN = { username: 'admin', displayName: 'E2E Admin', password: 'E2e-Passw0rd!' };

/** Every window's page errors and console errors land here; a clean run produces none (this also catches CSP and offline-lockdown violations). */
function watch(app: ElectronApplication, sink: string[]): void {
  const attach = (p: Page): void => {
    p.on('pageerror', (e) => sink.push(`pageerror: ${e.message}`));
    p.on('console', (m) => { if (m.type() === 'error') sink.push(`console.error: ${m.text()}`); });
    p.on('dialog', (d) => { void d.accept(); });      // the setup wizard's "Skip setup?" uses confirm()
  };
  app.windows().forEach(attach);
  app.on('window', attach);
}

async function windowWhere(app: ElectronApplication, pred: (url: string) => boolean, ms = 30_000): Promise<Page> {
  const t0 = Date.now();
  for (;;) {
    for (const p of app.windows()) if (!p.isClosed() && pred(p.url())) return p;
    if (Date.now() - t0 > ms) throw new Error(`no matching window; open windows: ${app.windows().map((w) => w.url()).join(', ') || '(none)'}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Where the OS has no keychain the first window is the "Protect your data" passphrase screen; create one and continue. */
async function passUnlockIfShown(app: ElectronApplication): Promise<void> {
  const first = await app.firstWindow();
  await first.waitForLoadState('domcontentloaded');
  if (!first.url().includes('win-unlock')) return;
  const pw = first.locator('input[type="password"]');
  await pw.nth(0).fill(PASSPHRASE);
  await pw.nth(1).fill(PASSPHRASE);
  await first.getByRole('button', { name: /^(Create|إنشاء)$/ }).click();
  await first.getByRole('checkbox').check();                       // "I have saved the recovery code"
  await first.getByRole('button', { name: /^(Continue|متابعة)$/ }).click();
}

async function visitEveryScreen(win: Page, label: string): Promise<void> {
  const items = win.locator('nav button');
  const n = await items.count();
  expect(n, `${label}: the admin menu should list every module`).toBeGreaterThanOrEqual(10);
  for (let i = 0; i < n; i++) {
    const name = (await items.nth(i).innerText()).trim();
    await items.nth(i).click();
    await expect(win.locator('main')).toBeVisible();
    await expect(win.locator('.crash'), `${label}: "${name}" crashed on open`).toHaveCount(0);
    await win.waitForTimeout(400);                                  // let the page's first queries settle
    await expect(win.locator('.crash'), `${label}: "${name}" crashed after loading`).toHaveCount(0);
  }
}

test('boots, creates the first administrator and opens every screen in Arabic and English', async () => {
  test.setTimeout(180_000);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'arabic-ledger-e2e-'));
  const problems: string[] = [];
  const app = await electron.launch({
    cwd: ROOT,
    args: ['.', `--user-data-dir=${userData}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])]   // CI containers lack the setuid sandbox helper
  });
  watch(app, problems);
  try {
    await passUnlockIfShown(app);
    const win = await windowWhere(app, (u) => u.startsWith('file:') && !u.includes('win-unlock'));
    await win.waitForLoadState('domcontentloaded');

    // security baseline of the renderer: only the narrow `ledger` bridge exists
    const bridge = await win.evaluate(() => ({
      invoke: typeof (window as unknown as { ledger?: { invoke?: unknown } }).ledger?.invoke,
      require: typeof (window as unknown as { require?: unknown }).require,
      process: typeof (window as unknown as { process?: unknown }).process
    }));
    expect(bridge).toEqual({ invoke: 'function', require: 'undefined', process: 'undefined' });
    await expect(win.locator('html')).toHaveAttribute('dir', 'rtl');          // Arabic is the default language

    // first run: no default account — create the administrator
    await win.getByLabel(/^(Username|اسم المستخدم)$/).fill(ADMIN.username);
    await win.getByLabel(/^(Display name|الاسم الظاهر)$/).fill(ADMIN.displayName);
    await win.getByLabel(/^(Password|كلمة المرور)$/).fill(ADMIN.password);
    await win.getByLabel(/^(Confirm password|تأكيد كلمة المرور)$/).fill(ADMIN.password);
    await win.getByRole('button', { name: /^(Create & start|إنشاء وبدء)$/ }).click();

    // an admin on a fresh database lands on the setup wizard (Arabic UI): company → UAE, Store + Restaurant → defaults → opening balances → review → finish
    await win.getByLabel('اسم الشركة (عربي)').fill('شركة الاختبار');
    const next = win.getByRole('button', { name: 'التالي' });
    await next.click();
    await win.locator('label', { hasText: 'الدولة' }).locator('select').selectOption({ label: 'الإمارات العربية المتحدة' });
    await win.getByRole('button', { name: /^متجر/ }).click();
    await win.getByRole('button', { name: /^مطعم ومقهى/ }).click();
    await next.click();                                                          // → currency & VAT (pre-filled from the country)
    expect(await win.locator('label', { hasText: 'العملة الأساسية' }).locator('select').inputValue()).toBe('AED');
    await next.click();                                                          // → opening balances (none)
    await next.click();                                                          // → review
    await win.getByRole('button', { name: 'إنهاء الإعداد' }).click();
    const nav = win.getByRole('navigation');
    await expect(nav).toBeVisible({ timeout: 30_000 });
    await expect(win.locator('nav button[aria-current="page"]')).toHaveText('نقطة البيع');   // first business type = Store → opens on the point of sale

    await visitEveryScreen(win, 'Arabic');

    await win.getByRole('button', { name: 'English' }).click();
    await expect(win.locator('html')).toHaveAttribute('lang', 'en');
    await expect(win.locator('html')).toHaveAttribute('dir', 'ltr');
    await visitEveryScreen(win, 'English');

    // business-type modules: the wizard switched Restaurant on → switch it off and on again from Settings → Modules (its data is never deleted)
    const windowButtons = async (): Promise<string[]> => (await win.locator('aside .row button').allTextContents()).map((t) => t.trim());
    await win.locator('nav button', { hasText: 'Settings' }).click();
    await expect.poll(windowButtons).toContain('Kitchen');
    await win.getByRole('tab', { name: 'Modules' }).click();
    const restaurant = win.locator('tr', { hasText: 'Restaurant & café' });
    await restaurant.getByRole('button', { name: 'Switch off' }).click();
    await expect.poll(windowButtons).not.toContain('Kitchen');
    await restaurant.getByRole('button', { name: 'Enable' }).click();
    await expect.poll(windowButtons).toContain('Kitchen');

    // simple / advanced: an administrator starts advanced; Simple hides the advanced accounting screens
    const navTexts = async (): Promise<string[]> => (await win.locator('nav button').allTextContents()).map((t) => t.trim());
    expect(await navTexts()).toContain('Journal');
    await win.getByRole('button', { name: /^Interface mode: Advanced$/ }).click();
    await expect.poll(navTexts).not.toContain('Journal');
    expect(await navTexts()).toContain('Point of sale');
    await win.getByRole('button', { name: /^Interface mode: Simple$/ }).click();
    await expect.poll(navTexts).toContain('Journal');

    // activation: the trial is counted in the banner and Settings → License shows this computer's machine code
    await expect(win.locator('.license-banner')).toContainText('Trial: 30 day(s) left');
    await win.locator('nav button', { hasText: 'Settings' }).click();
    await win.getByRole('tab', { name: 'License' }).click();
    await expect(win.getByTestId('machine-code')).toHaveText(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);

    // staff: a cashier with a PIN signs in on the shared terminal and gets one screen, no menu
    await win.locator('nav button', { hasText: 'Settings' }).click();
    await win.getByRole('tab', { name: 'Users' }).click();
    await win.getByRole('button', { name: /User/ }).first().click();
    const dlg = win.locator('[role=dialog]');
    await dlg.getByLabel(/^Username$/).fill('cash1'); await dlg.getByLabel(/^Name$/).fill('Sara Cashier');
    await dlg.locator('select').selectOption('cashier'); await dlg.getByLabel(/^Password$/).fill('Str0ng-pass-1');
    await dlg.getByRole('button', { name: 'Save' }).click();
    await win.locator('tr', { hasText: 'cash1' }).getByRole('button', { name: 'PIN', exact: true }).click();
    await win.locator('[role=dialog]').getByLabel('PIN').fill('4821');
    await win.locator('[role=dialog]').getByRole('button', { name: 'Save' }).click();
    await win.getByRole('button', { name: 'Sign out' }).click();
    await win.getByRole('button', { name: /^Sara Cashier/ }).click();
    for (const d of '4821') await win.getByRole('button', { name: d, exact: true }).click();
    await win.getByRole('button', { name: 'Sign in', exact: true }).last().click();
    await expect(win.locator('.kiosk-bar')).toBeVisible();
    await expect(win.locator('nav')).toHaveCount(0);
    await win.getByRole('button', { name: 'Switch user' }).click();
    await expect(win.getByRole('button', { name: /^Sara Cashier/ })).toBeVisible();

    expect(problems, `console/page errors:\n${problems.join('\n')}`).toEqual([]);
  } finally {
    await app.close();
  }

  // encryption at rest, checked on the real file written by the real app
  const header = fs.readFileSync(path.join(userData, 'ledger.db')).subarray(0, 15).toString('latin1');
  expect(header, 'ledger.db must not be a plaintext SQLite file').not.toBe('SQLite format 3');
  fs.rmSync(userData, { recursive: true, force: true });
});
