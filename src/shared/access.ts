import type { WindowKind } from './types';

/**
 * Pages of the main window and what a role needs to open them. The menu a user sees is DERIVED from their permissions (never from a hand-kept
 * list of roles), so a page can be shown only if the channels it loads are allowed — tests prove that for every role (tests/roles.test.ts).
 * `all` = every listed permission; `any` = at least one.
 */
export interface PageDef { key: string; all?: string[]; any?: string[] }
export const PAGES: readonly PageDef[] = [
  { key: 'dashboard', all: ['reports.read'] },
  { key: 'journal', all: ['journal.read'] },
  { key: 'accounts', all: ['accounts.read'] },
  { key: 'reports', all: ['reports.read'] },
  { key: 'pos', all: ['pos.write', 'items.read', 'contacts.read'] },
  { key: 'sales', all: ['sales.read'] },
  { key: 'docs', any: ['sales.read', 'purchasing.read'] },
  { key: 'purchases', all: ['purchasing.read'] },
  { key: 'payments', any: ['sales.read', 'purchasing.read'] },       // receipts belong to the sales side, payments to the purchasing side
  { key: 'contacts', all: ['contacts.read'] },
  { key: 'items', all: ['items.read'] },
  { key: 'pricing', all: ['items.read', 'sales.read'] },
  { key: 'recurringInv', all: ['sales.read'] },
  { key: 'warehouse', all: ['inventory.read'] },
  { key: 'serviceJobs', all: ['sales.read'] },
  { key: 'retainers', all: ['sales.read'] },
  { key: 'assets', all: ['assets.read'] },
  { key: 'payroll', all: ['payroll.read'] },
  { key: 'settings', all: ['settings.read'] }
];

/** A kiosk role works in ONE task screen (no menu): the main window shows that surface instead of the full application. */
export type KioskKind = Exclude<WindowKind, 'main' | 'pole'>;
export type RoleHome = { page: string } | { kiosk: KioskKind };

/** Where each CORE role lands after signing in. Roles added by modules declare theirs in the module manifest (`roleHomes`). */
export const CORE_ROLE_HOMES: Record<string, RoleHome> = {
  admin: { page: 'dashboard' }, accountant: { page: 'dashboard' }, viewer: { page: 'dashboard' },
  sales: { page: 'sales' }, purchasing: { page: 'purchases' }, branch_manager: { page: 'sales' },
  storekeeper: { page: 'items' }, cashier: { kiosk: 'cashier' }
};

/** Core roles that may sign in with a PIN on a shared terminal (modules add theirs through `pinRoles`). */
export const CORE_PIN_ROLES: readonly string[] = ['cashier', 'storekeeper'];

/**
 * Permissions the UI asks about to show or hide buttons and to pick a first tab. The main process evaluates them for the signed-in role and
 * sends the granted ones in `SessionUser.caps`; the renderer never sees permission patterns and never compares role names.
 */
export const UI_CAPS = ['sales.read', 'sales.write', 'purchasing.read', 'purchasing.write', 'journal.write', 'accounts.write', 'assets.write', 'payroll.write', 'import.write', 'windows.open'] as const;
export const hasCap = (user: { caps?: string[] } | null | undefined, cap: string): boolean => !!user?.caps?.includes(cap);
