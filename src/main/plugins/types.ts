import type { ZodType } from 'zod';
import type { DB } from '../db';
import type { PluginInfo, PluginNavItem, Role, SessionUser, WindowKind } from '../../shared/types';
import type { RoleHome } from '../../shared/access';
export type { PluginInfo, PluginNavItem };
import type { Services } from '../services';
import type { CallCtx, Env } from '../ipc/registry';

/** Bumped when the core contract a plugin relies on (tables, services, IPC helpers) changes incompatibly. */
export const CORE_API = 1;

/** One IPC channel contributed by a plugin. `perm` is checked against the CORE role table plus the permissions enabled plugins declare for that role. */
export interface PluginHandler {
  perm: string | null;
  fn: (p: Record<string, any>, user: SessionUser, ctx: CallCtx) => unknown;
  schema?: ZodType;
}

/** A secondary window the plugin owns. The window kinds themselves are fixed in src/main/windows.ts; the plugin decides when they may open and what they may call. */
export interface PluginWindow { kind: WindowKind; ar: string; en: string; allow: RegExp }

/**
 * Everything the core needs to know about a business-type plugin. Plugins are BUILT IN (compiled into the app, switched on by business type and
 * license) — never downloaded code. See docs/PLUGINS.md.
 */
export interface PluginManifest<S extends object = object> {
  id: string;                                     // also the folder name under migrations/plugins/
  version: string;
  coreApi: number;                                // must equal CORE_API
  name: { ar: string; en: string };
  licenseFeature: string;                         // checked by the activation layer (step 0.7)
  roles: string[];                                // roles this plugin introduces (lowercase letters and underscores)
  permissions: Record<Role, string[]>;            // role → permission patterns that apply while the plugin is enabled (core roles included)
  roleHomes?: Record<string, RoleHome>;           // where each of this plugin's roles lands after sign-in (default: the first menu page it may open)
  pinRoles?: string[];                            // roles of this plugin that may sign in with a PIN on a shared terminal
  stockMoveKinds: string[];                       // stock_moves.kind values this plugin writes
  windows: PluginWindow[];
  nav: PluginNavItem[];
  enrollResetTables: string[];                    // seeded tables SyncService.enrollFresh must clear (children first); only used while the plugin is installed
  createServices(db: DB): S;                      // built lazily, only after the plugin is enabled (tables exist)
  channels(ctx: { svc: () => S; env: Env; services: () => Services }): Record<string, PluginHandler>;
}
