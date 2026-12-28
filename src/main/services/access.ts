import { PAGES, UI_CAPS, type PageDef } from '../../shared/access';
import type { Role, SessionUser } from '../../shared/types';
import type { PluginRuntime } from '../plugins/runtime';

const allows = (can: (perm: string) => boolean, p: PageDef): boolean => (p.all ?? []).every(can) && (!p.any || p.any.some(can));

/**
 * What a role gets in the main window: the menu pages its permissions open, the page it lands on, and — for kiosk roles (cashier, waiter,
 * kitchen) — the single task surface it works in instead of a menu. Derived from permissions, so a menu entry can never lead to a forbidden screen.
 */
export function accessFor(plugins: PluginRuntime, role: Role): Pick<SessionUser, 'pages' | 'home' | 'kiosk' | 'caps'> {
  const can = (perm: string) => plugins.can(role, perm);
  const home = plugins.roleHome(role);
  const caps = UI_CAPS.filter(can);
  if (home && 'kiosk' in home) return { pages: [], home: home.kiosk, kiosk: home.kiosk, caps };
  const pages = PAGES.filter((p) => allows(can, p)).map((p) => p.key);
  const wanted = home && 'page' in home ? home.page : undefined;
  const own = plugins.pageKeysFor(role);
  return { pages, home: wanted && (pages.includes(wanted) || own.includes(wanted)) ? wanted : pages[0] ?? own[0] ?? 'dashboard', caps };
}
