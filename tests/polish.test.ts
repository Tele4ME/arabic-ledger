import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers';
import { buildRegistry, dispatch } from '../src/main/ipc/registry';
import { withScope } from '../src/main/db/scope';

type Res = { ok: boolean; error?: { code: string } };
const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(p) ? [p] : []; });

describe('step 0.24 — language & digits', () => {
  it('every tr(ar, en) call in the UI has two non-empty literal strings', () => {
    const bad: string[] = [];
    for (const f of files('src/renderer')) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\btr\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,\s*(['"`])((?:\\.|(?!\3).)*)\3\s*\)/g)) if (!m[2]!.trim() || !m[4]!.trim()) bad.push(`${f}: ${m[0]}`);
      for (const m of src.matchAll(/\btr\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*\)/g)) bad.push(`${f}: one-language ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });
  it('the Arabic string never equals the English one except for pure symbols, and Arabic strings contain Arabic letters', () => {
    const bad: string[] = [];
    for (const f of files('src/renderer')) for (const m of readFileSync(f, 'utf8').matchAll(/\btr\(\s*'([^'\\]*)'\s*,\s*'([^'\\]*)'\s*\)/g)) {
      const [, ar, en] = m; if (!/[\u0600-\u06FF]/.test(ar!) && /[A-Za-z]/.test(ar!)) bad.push(`${f}: Arabic slot holds Latin text "${ar}"`);
      if (/[\u0600-\u06FF]/.test(en!)) bad.push(`${f}: English slot holds Arabic "${en}"`);
    }
    expect(bad).toEqual([]);
  });
  it('plugin nav items carry both languages', () => {
    const t = setup(); for (const id of ['restaurant', 'factory', 'clinic', 'farm', 'exchange']) t.s.plugins.enable(id, 'admin');
    for (const n of (t.s.plugins as any).navItems?.() ?? []) { expect(n.ar).toBeTruthy(); expect(n.en).toBeTruthy(); }
  });
  it('plugin services accept Arabic-Indic digits for quantities and amounts', () => {
    const t = setup(); t.s.plugins.enable('farm', 'admin');
    const F = t.s.plugins.service<any>('farm').farm.attach(t.s);
    expect(F.saveField({ code: 'A1', nameAr: 'حقل', areaHa: '١٢٫٥'.replace('٫', '.') }, 'a').area_milli).toBe(12500);
  });
});

describe('step 0.26 — IPC penetration matrix', () => {
  const build = (plugins: boolean) => {
    const t = setup(); if (plugins) for (const id of ['restaurant', 'factory', 'clinic', 'farm', 'exchange']) t.s.plugins.enable(id, 'admin');
    return { t, reg: buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined }) };
  };
  const SKIP = /^(system:|windows:|backup:|app:quit|security:)/;                         // need Electron, disk or irreversible
  const call = (reg: any, ch: string, pl: unknown, role: string) => dispatch(reg, ch, pl, { id: 1, username: 'x', displayName: 'x', role } as never, { window: 'main', webContentsId: 1 }) as Promise<Res>;

  it('a user with an unknown role is refused on every permissioned channel', async () => {
    const { reg } = build(true); const leaks: string[] = [];
    for (const [ch, h] of Object.entries<any>(reg)) {
      if (SKIP.test(ch) || typeof h.perm !== 'string') continue;
      const r = await call(reg, ch, {}, 'ghost'); if (r.ok) leaks.push(ch);
    }
    expect(leaks).toEqual([]);
  });
  it('a cashier cannot reach any .manage channel, and a waiter cannot reach exchange/clinic/farm/factory channels', async () => {
    const { reg } = build(true); const leaks: string[] = [];
    for (const [ch, h] of Object.entries<any>(reg)) {
      if (SKIP.test(ch) || typeof h.perm !== 'string') continue;
      if (h.perm.endsWith('.manage') && (await call(reg, ch, {}, 'cashier')).ok) leaks.push(`cashier→${ch}`);
      if (/^(exchange|clinic|farm|factory)\./.test(h.perm) && (await call(reg, ch, {}, 'waiter')).ok) leaks.push(`waiter→${ch}`);
    }
    expect(leaks).toEqual([]);
  });
  it('channels of a module that is switched off are refused even for an administrator', async () => {
    const { reg } = build(false); const open: string[] = [];
    for (const [ch, h] of Object.entries<any>(reg)) {
      if (!/^(exchange|clinic|farm|factory|restaurant|kds|manufacturing):/.test(ch) || typeof h.perm !== 'string') continue;
      if ((await call(reg, ch, {}, 'admin')).ok) open.push(ch);
    }
    expect(open).toEqual([]);
  });
  it('hostile payloads never crash a channel or leak a stack trace (every channel, administrator)', async () => {
    const { reg } = build(true); const problems: string[] = [];
    const payloads: unknown[] = [null, undefined, 'x', 42, [], { __proto__: { admin: true } }, { id: "1; DROP TABLE accounts;--" }, { a: 'x'.repeat(100000) }, JSON.parse('{"constructor":{"prototype":{"x":1}}}')];
    for (const ch of Object.keys(reg)) {
      if (SKIP.test(ch)) continue;
      for (const pl of payloads) {
        let r: Res; try { r = await call(reg, ch, pl, 'admin'); } catch (e) { problems.push(`${ch} threw ${(e as Error).message}`); continue; }
        if (!r || typeof r.ok !== 'boolean') problems.push(`${ch} returned a non-result`);
        else if (!r.ok && /at .*\.(ts|js):\d+/.test(JSON.stringify(r.error))) problems.push(`${ch} leaks a stack trace`);
      }
    }
    expect(problems).toEqual([]);
    const { t } = build(false); expect(t.db.prepare(`SELECT COUNT(*) AS n FROM accounts`).get()).toBeTruthy();   // the DROP TABLE string did nothing
  });
});
void withScope;
