import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { call } from './api';
import { AppCtx, fmt, type Lang } from './ui';
import type { PluginInfo, Role, SessionScope, SessionUser, UiMode, WindowKind } from '../shared/types';
import { PLUGIN_PAGES } from './pluginPages';
import { hasCap } from '../shared/access';
import { PasswordDialog } from './pages/PasswordDialog';
import { LicenseBanner } from './pages/LicensePanel';
import { BackupReminder } from './pages/BackupPanel';
import type { LicenseStatus } from '../shared/license';
import { useTheme, themeIcon } from './theme';
import { ScopePicker } from './pages/ScopePicker';
import { OnboardingWizard } from './pages/OnboardingWizard';
import { RestaurantPos } from './windows/RestaurantPos';
import { KitchenDisplay } from './windows/KitchenDisplay';
import { PoleDisplay } from './windows/PoleDisplay';
import { ErrorBoundary } from './ErrorBoundary';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { AccountsPage } from './pages/AccountsPage';
import { JournalPage } from './pages/JournalPage';
import { ReportsPage } from './pages/ReportsPage';
import { ContactsPage } from './pages/ContactsPage';
import { ItemsPage } from './pages/ItemsPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { PaymentsPage } from './pages/PaymentsPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { PosPage } from './pages/PosPage';
import { AssetsPage } from './pages/AssetsPage';
import { PayrollPage } from './pages/PayrollPage';
import { SettingsPage } from './pages/SettingsPage';
import { WarehousePage } from './pages/WarehousePage';
import { ServiceJobsPage, RetainersPage } from './pages/ServicePages';
import { PricingPage, RecurringInvoicesPage } from './pages/SalesToolsPages';

interface NavItem { key: string; ar: string; en: string; /** core pages are offered from the permission-derived `user.pages`; only module pages list roles */ roles?: Role[] | 'all'; plugin?: boolean; page: () => ReactNode; /** advanced items are hidden in simple mode (default: simple) */ level?: UiMode }
const NAV: { group: [string, string]; items: NavItem[] }[] = [
  { group: ['نظرة عامة', 'Overview'], items: [{ key: 'dashboard', ar: 'لوحة المؤشرات', en: 'Dashboard', roles: 'all', page: () => <DashboardPage /> }] },
  { group: ['المحاسبة', 'Accounting'], items: [
    { key: 'journal', level: 'advanced', ar: 'قيود اليومية', en: 'Journal', roles: ['admin', 'accountant', 'viewer'], page: () => <JournalPage /> },
    { key: 'accounts', level: 'advanced', ar: 'دليل الحسابات', en: 'Chart of accounts', roles: ['admin', 'accountant', 'viewer', 'sales', 'purchasing'], page: () => <AccountsPage /> },
    { key: 'reports', ar: 'التقارير', en: 'Reports', roles: 'all', page: () => <ReportsPage /> }] },
  { group: ['المبيعات', 'Sales'], items: [
    { key: 'pos', ar: 'نقطة البيع', en: 'Point of sale', roles: ['admin', 'accountant', 'sales'], page: () => <PosPage /> },
    { key: 'sales', ar: 'فواتير المبيعات', en: 'Sales invoices', roles: ['admin', 'accountant', 'sales', 'viewer'], page: () => <InvoicesPage side="sales" /> },
    { key: 'pricing', level: 'advanced', ar: 'قوائم الأسعار', en: 'Price lists', roles: ['admin', 'accountant', 'sales'], page: () => <PricingPage /> },
    { key: 'recurringInv', level: 'advanced', ar: 'الفواتير المتكررة', en: 'Recurring invoices', roles: ['admin', 'accountant', 'sales'], page: () => <RecurringInvoicesPage /> },
    { key: 'warehouse', level: 'advanced', ar: 'المستودع', en: 'Warehouse', roles: ['admin', 'accountant', 'purchasing', 'storekeeper'], page: () => <WarehousePage /> },
    { key: 'serviceJobs', level: 'advanced', ar: 'الأعمال والخدمات', en: 'Service jobs', roles: ['admin', 'accountant', 'sales'], page: () => <ServiceJobsPage /> },
    { key: 'retainers', level: 'advanced', ar: 'الاشتراكات الشهرية', en: 'Retainers', roles: ['admin', 'accountant', 'sales'], page: () => <RetainersPage /> },
    { key: 'docs', level: 'advanced', ar: 'عروض الأسعار والأوامر', en: 'Quotes & orders', roles: ['admin', 'accountant', 'sales', 'purchasing'], page: () => <DocumentsPage /> }] },
  { group: ['المشتريات', 'Purchasing'], items: [{ key: 'purchases', ar: 'فواتير المشتريات', en: 'Purchase invoices', roles: ['admin', 'accountant', 'purchasing', 'viewer'], page: () => <InvoicesPage side="purchase" /> }] },
  { group: ['الأطراف والمخزون', 'Contacts & stock'], items: [
    { key: 'payments', ar: 'القبض والدفع', en: 'Receipts & payments', roles: ['admin', 'accountant', 'sales', 'purchasing'], page: () => <PaymentsPage /> },
    { key: 'contacts', ar: 'العملاء والموردون', en: 'Customers & suppliers', roles: ['admin', 'accountant', 'sales', 'purchasing', 'viewer'], page: () => <ContactsPage /> },
    { key: 'items', ar: 'الأصناف والمخزون', en: 'Items & stock', roles: ['admin', 'accountant', 'sales', 'purchasing', 'viewer'], page: () => <ItemsPage /> }] },
  { group: ['الأصول والموظفون', 'Assets & HR'], items: [
    { key: 'assets', level: 'advanced', ar: 'الأصول الثابتة', en: 'Fixed assets', roles: ['admin', 'accountant', 'viewer'], page: () => <AssetsPage /> },
    { key: 'payroll', level: 'advanced', ar: 'الرواتب', en: 'Payroll', roles: ['admin', 'accountant'], page: () => <PayrollPage /> }] },
  { group: ['النظام', 'System'], items: [{ key: 'settings', ar: 'الإعدادات', en: 'Settings', roles: 'all', page: () => <SettingsPage /> }] }
];

type Choose = SessionScope[];
const SURFACES: Partial<Record<WindowKind, () => ReactNode>> = { cashier: () => <PosPage />, restaurant: () => <RestaurantPos />, kitchen: () => <KitchenDisplay />, pole: () => <PoleDisplay /> };

/** `kind` selects the surface: 'main' = full app with sidebar; secondary windows share sign-in, scope, language and error handling but render one screen. */
export function App({ kind = 'main' }: { kind?: WindowKind }) {
  const [themeMode, cycleTheme] = useTheme();
  const [choose, setChoose] = useState<Choose | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [lang, setLangState] = useState<Lang>(() => (localStorage.getItem('lang') === 'en' ? 'en' : 'ar'));
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [base, setBase] = useState<{ code: string; minorUnits: number } | null>(null);
  const [page, setPage] = useState('dashboard');
  const [mods, setMods] = useState<PluginInfo[]>([]);
  const [pwOpen, setPwOpen] = useState(false);
  const [lic, setLic] = useState<LicenseStatus | null>(null);
  const [notice, setNotice] = useState<{ msg: string; kind: 'ok' | 'error' } | null>(null);
  const setLang = useCallback((l: Lang) => { setLangState(l); try { localStorage.setItem('lang', l); } catch { /* storage may be unavailable */ } }, []);

  useEffect(() => { document.documentElement.lang = lang; document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr'; }, [lang]);
  useEffect(() => { call<SessionUser | null>('auth:me').then(setUser).catch(() => setUser(null)); }, []);
  useEffect(() => { const lock = () => setUser(null); window.addEventListener('ledger:locked', lock); return () => window.removeEventListener('ledger:locked', lock); }, []);
  useEffect(() => { if (user && kind === 'main' && user.role === 'admin') call<{ needed: boolean }>('onboarding:status').then((s) => setNeedsSetup(s.needed)).catch(() => undefined); }, [user, kind]);
  useEffect(() => { if (user) call<{ base: { code: string; minorUnits: number } }>('app:info').then((i) => setBase(i.base)).catch(() => undefined); }, [user]);
  // business-type modules: reload whenever the user signs in or an administrator switches one on/off (Settings → Modules)
  useEffect(() => {
    if (!user || kind !== 'main') return;
    const load = () => {
      call<PluginInfo[]>('plugins:list').then(setMods).catch(() => undefined);
      // switching a module on/off changes what the role may open: refresh the menu pages, only re-render when something changed
      call<SessionUser | null>('auth:me').then((u) => { if (u) setUser((cur) => (cur && JSON.stringify([cur.pages, cur.caps, cur.home]) === JSON.stringify([u.pages, u.caps, u.home]) ? cur : { ...cur, ...u })); }).catch(() => undefined);
    };
    load(); window.addEventListener('ledger:modules-changed', load);
    return () => window.removeEventListener('ledger:modules-changed', load);
  }, [user, kind]);
  // activation status: trial days, grace, read-only — refreshed every 5 minutes and whenever a license is imported or a write is refused
  useEffect(() => {
    if (!user || kind !== 'main') { setLic(null); return; }
    const load = () => { call<LicenseStatus>('license:status').then(setLic).catch(() => undefined); };
    load(); const t = setInterval(load, 300_000); window.addEventListener('ledger:license-changed', load);
    return () => { clearInterval(t); window.removeEventListener('ledger:license-changed', load); };
  }, [user, kind]);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), notice.kind === 'error' ? 8000 : 3000); return () => clearTimeout(t); }, [notice]);

  const notify = useCallback((msg: string, kind: 'ok' | 'error' = 'ok') => setNotice({ msg, kind }), []);
  // core menu + the pages of ENABLED modules (new groups go just before "System")
  const nav = useMemo(() => {
    const groups = NAV.map((g) => ({ ...g, items: [...g.items] }));
    for (const n of mods.filter((m) => m.enabled).flatMap((m) => m.nav)) {
      const pageFn = PLUGIN_PAGES[n.page]; if (!pageFn) continue;
      let g = groups.find((x) => x.group[1] === n.group[1]);
      if (!g) { g = { group: n.group, items: [] }; groups.splice(groups.length - 1, 0, g); }
      g.items.push({ key: n.key, ar: n.ar, en: n.en, roles: n.roles, plugin: true, page: pageFn, level: n.level });
    }
    return groups;
  }, [mods]);
  const mode: UiMode = user?.uiMode ?? 'advanced';
  const visible = useMemo(() => nav.map((g) => ({ ...g, items: g.items.filter((i) => (!user || (i.plugin ? i.roles === 'all' || !!i.roles?.includes(user.role) : (user.pages ?? []).includes(i.key))) && (mode === 'advanced' || i.level !== 'advanced')) })).filter((g) => g.items.length), [nav, user, mode]);
  const windowButtons = useMemo(() => [{ kind: 'cashier' as WindowKind, ar: 'الكاشير', en: 'Cashier' }, { kind: 'pole' as WindowKind, ar: 'شاشة العميل', en: 'Display' },
    ...mods.filter((m) => m.enabled).flatMap((m) => m.windows)], [mods]);
  const ctx = useMemo(() => (user && base ? { lang, tr: (ar: string, en: string) => (lang === 'ar' ? ar : en), user, base, notify, money: (m: number, mu = base.minorUnits) => fmt(lang)(m, mu) } : null), [lang, user, base, notify]);

  if (user === undefined) return null;
  if (!user && choose) return <ScopePicker lang={lang} options={choose} onCancel={() => setChoose(null)} onPicked={(u) => { setChoose(null); setUser(u); setPage(u.home ?? 'dashboard'); }} />;
  if (!user) return <LoginPage lang={lang} setLang={setLang} onLogin={(u) => { const c = (u as SessionUser & { choose?: Choose }).choose; if (c) setChoose(c); else { setUser(u); setPage(u.home ?? 'dashboard'); } }} />;
  if (!ctx) return <p className="muted" style={{ padding: '2rem' }}>…</p>;
  if (kind !== 'main') return <AppCtx.Provider value={ctx}><ErrorBoundary level="root" label={kind}>{SURFACES[kind]?.()}</ErrorBoundary>{notice && <div role="status" aria-live="polite" className={`toast ${notice.kind}`} onClick={() => setNotice(null)}>{notice.msg}</div>}</AppCtx.Provider>;
  if (user.kiosk && SURFACES[user.kiosk]) {
    const signOut = async () => { await call('auth:logout').catch(() => undefined); setUser(null); setBase(null); };
    return <AppCtx.Provider value={ctx}><div className="kiosk">
      <header className="kiosk-bar" role="banner"><strong>{user.displayName}</strong><small className="muted">{user.role}{user.scope ? ` · ${user.scope.branchName}` : ''}</small><span className="grow" />
        <button className="btn ghost" onClick={cycleTheme} aria-label={ctx.tr('تبديل المظهر', 'Toggle theme')}>{themeIcon(themeMode)}</button>
        <button className="btn ghost" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>{lang === 'ar' ? 'English' : 'العربية'}</button>
        <button className="btn" onClick={() => void signOut()}>{ctx.tr('تبديل المستخدم', 'Switch user')}</button></header>
      <LicenseBanner lic={lic} admin={false} />
      <main><ErrorBoundary level="root" label={user.kiosk}>{SURFACES[user.kiosk]!()}</ErrorBoundary></main>
      {notice && <div role="status" aria-live="polite" className={`toast ${notice.kind}`} onClick={() => setNotice(null)}>{notice.msg}</div>}
    </div></AppCtx.Provider>;
  }
  if (needsSetup) return <AppCtx.Provider value={ctx}><OnboardingWizard onDone={(home) => { setNeedsSetup(false); setPage(home); window.dispatchEvent(new Event('ledger:modules-changed')); }} /></AppCtx.Provider>;
  const first = visible[0]?.items[0];
  if (!first) return <div className="login"><div className="card"><p>{ctx.tr('لا توجد شاشات متاحة لدورك. اطلب من المدير تعديل صلاحياتك.', 'No screens are available for your role. Ask an administrator to change your access.')}</p>
    <button className="btn" onClick={async () => { await call('auth:logout').catch(() => undefined); setUser(null); setBase(null); }}>{ctx.tr('خروج', 'Sign out')}</button></div></div>;
  const current = visible.flatMap((g) => g.items).find((i) => i.key === page) ?? first;
  return <AppCtx.Provider value={ctx}>
    <div className="shell">
      <aside className="sidebar">
        <h1>{ctx.tr('دفتر الأستاذ', 'Arabic Ledger')}</h1>
        {user.scope && <div className="muted small" style={{ paddingInline: '.5rem' }}>{user.scope.companyName} · {user.scope.branchName}</div>}
        {hasCap(user, 'windows.open') && <div className="row" style={{ paddingInline: '.5rem', flexWrap: 'wrap' }}>
          {windowButtons.map((w) => <button key={w.kind} className="btn ghost small" onClick={() => void call('windows:open', { kind: w.kind }).catch((e: Error) => notify(e.message, 'error'))}>{ctx.tr(w.ar, w.en)}</button>)}
        </div>}
        <nav aria-label={ctx.tr('القائمة الرئيسية', 'Main menu')}>
          {visible.map((g) => <div key={g.group[1]} className="navgroup"><span>{ctx.tr(g.group[0], g.group[1])}</span>
            {g.items.map((i) => <button key={i.key} className={i.key === current.key ? 'active' : ''} aria-current={i.key === current.key ? 'page' : undefined} onClick={() => setPage(i.key)}>{ctx.tr(i.ar, i.en)}</button>)}</div>)}
        </nav>
        <div className="me"><span>{user.displayName}<small>{user.role}</small></span>
          <button className="btn ghost" onClick={cycleTheme} title={ctx.tr('المظهر', 'Theme') + ': ' + themeMode} aria-label={ctx.tr('تبديل المظهر', 'Toggle theme')}>{themeIcon(themeMode)}</button>
          <button className="btn ghost" aria-label={`${ctx.tr('وضع الواجهة', 'Interface mode')}: ${mode === 'simple' ? ctx.tr('مبسّط', 'Simple') : ctx.tr('متقدّم', 'Advanced')}`} title={ctx.tr('المبسّط يخفي الشاشات المحاسبية المتقدمة', 'Simple hides the advanced accounting screens')}
            onClick={async () => { const next: UiMode = mode === 'simple' ? 'advanced' : 'simple'; try { await call('ui:setMode', { mode: next }); setUser({ ...user, uiMode: next }); } catch (e) { notify((e as Error).message, 'error'); } }}>{mode === 'simple' ? ctx.tr('مبسّط', 'Simple') : ctx.tr('متقدّم', 'Advanced')}</button>
          <button className="btn ghost" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>{lang === 'ar' ? 'English' : 'العربية'}</button>
          <button className="btn ghost" onClick={() => setPwOpen(true)}>{ctx.tr('كلمة المرور', 'Password')}</button>
          <button className="btn ghost" onClick={async () => { await call('auth:logout').catch(() => undefined); setUser(null); setBase(null); }}>{ctx.tr('خروج', 'Sign out')}</button></div>
      </aside>
      <main key={current.key}><LicenseBanner lic={lic} admin={user.role === 'admin'} /><BackupReminder /><ErrorBoundary key={current.key} label={current.en}>{current.page()}</ErrorBoundary></main>
      {pwOpen && <PasswordDialog onClose={() => setPwOpen(false)} />}
      {notice && <div role="status" aria-live="polite" className={`toast ${notice.kind}`} onClick={() => setNotice(null)}>{notice.msg}</div>}
    </div>
  </AppCtx.Provider>;
}
