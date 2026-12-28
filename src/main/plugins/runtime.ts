import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db';
import { runPluginMigrations } from '../db';
import { CORE_ROLES, type Role, type WindowKind } from '../../shared/types';
import { CORE_PIN_ROLES, CORE_ROLE_HOMES, type RoleHome } from '../../shared/access';
import type { AuditService } from '../services/audit.service';
import type { SettingsService } from '../services/settings.service';
import { can, isDenied, matchPerm } from '../services/auth.service';
import { LedgerError, bad } from '../services/errors';
import { BUILTIN_PLUGINS } from './builtin';
import { CORE_API, type PluginInfo, type PluginManifest } from './types';

const ID = /^[a-z][a-z0-9_]{1,30}$/;

/**
 * Knows which plugins are installed (schema applied) and enabled (switched on for this database), and applies what an enabled plugin declares:
 * roles, role permissions, windows, menu entries, IPC channels. Disabling hides and blocks a plugin; it NEVER deletes its tables or data.
 */
export class PluginRuntime {
  private services = new Map<string, object>();
  constructor(private db: DB, private audit: AuditService, private settings: SettingsService, private migrationsDir: string,
              private opts: { isLicensed?: (feature: string) => boolean; canUse?: (feature: string) => boolean; plugins?: readonly PluginManifest<any>[] } = {}) {
    for (const m of this.manifests()) {
      if (!ID.test(m.id)) throw new Error(`Invalid plugin id "${m.id}"`);
      if (m.coreApi !== CORE_API) throw new Error(`Plugin ${m.id} targets core API ${m.coreApi}, this build provides ${CORE_API}`);
    }
  }

  manifests(): readonly PluginManifest<any>[] { return this.opts.plugins ?? BUILTIN_PLUGINS; }
  manifest(id: string): PluginManifest<any> {
    const m = this.manifests().find((x) => x.id === id);
    if (!m) throw bad(`Unknown module "${id}"`);
    return m;
  }

  enabledIds(): string[] {
    try {
      const v = JSON.parse(this.settings.get('plugins_enabled') ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && this.manifests().some((m) => m.id === x)) : [];
    } catch { return []; }
  }
  isEnabled(id: string): boolean { return this.enabledIds().includes(id); }
  isInstalled(id: string): boolean { return !!this.db.prepare('SELECT 1 FROM plugin_migrations WHERE plugin_id = ? LIMIT 1').get(id); }
  private licensed(m: PluginManifest<any>): boolean { return this.opts.isLicensed ? this.opts.isLicensed(m.licenseFeature) : true; }

  list(): PluginInfo[] {
    const on = new Set(this.enabledIds());
    return this.manifests().map((m) => ({
      id: m.id, version: m.version, name: m.name, licensed: this.licensed(m), installed: this.isInstalled(m.id), enabled: on.has(m.id),
      roles: m.roles, windows: m.windows.map(({ kind, ar, en }) => ({ kind, ar, en })), nav: m.nav
    }));
  }

  /** Roles that may be assigned now: the core roles plus those of enabled plugins. */
  roles(): string[] { return [...CORE_ROLES, ...this.manifests().filter((m) => this.isEnabled(m.id)).flatMap((m) => m.roles)]; }
  /** Roles that may sign in with a PIN: core staff roles + those of enabled modules. */
  pinRoles(): string[] { return [...CORE_PIN_ROLES, ...this.manifests().filter((m) => this.isEnabled(m.id)).flatMap((m) => m.pinRoles ?? [])]; }
  /** Declared landing place of a role (core table or an enabled module's manifest); undefined = "first page the role may open". */
  roleHome(role: Role): RoleHome | undefined {
    return CORE_ROLE_HOMES[role] ?? this.manifests().filter((m) => this.isEnabled(m.id)).map((m) => m.roleHomes?.[role]).find((h) => !!h);
  }
  /** Menu keys of the enabled modules' own pages that this role may see (their landing place can be one of them). */
  pageKeysFor(role: Role): string[] { return this.manifests().filter((m) => this.isEnabled(m.id)).flatMap((m) => m.nav).filter((n) => n.roles === 'all' || n.roles.includes(role)).map((n) => n.key); }
  stockMoveKinds(): string[] { return this.manifests().filter((m) => this.isEnabled(m.id)).flatMap((m) => m.stockMoveKinds); }
  /** Seeded plugin tables that enrollFresh must clear — only those whose plugin is installed (the tables exist). */
  enrollResetTables(): string[] { return this.manifests().filter((m) => this.isInstalled(m.id)).flatMap((m) => m.enrollResetTables); }
  windowOwner(kind: WindowKind): string | null { return this.manifests().find((m) => m.windows.some((w) => w.kind === kind))?.id ?? null; }

  /** Core permission table + what ENABLED plugins grant the role. A plugin never takes anything away, and explicit denials still win. */
  can(role: Role, perm: string): boolean {
    if (isDenied(role, perm)) return false;
    if (can(role, perm)) return true;
    return this.manifests().some((m) => this.isEnabled(m.id) && matchPerm(m.permissions[role] ?? [], perm));
  }

  assertEnabled(id: string): void {
    if (!this.isEnabled(id)) throw new LedgerError('LEDGER_FORBIDDEN', `The "${id}" module is not enabled`);
    const m = this.manifest(id);
    if (this.opts.canUse && !this.opts.canUse(m.licenseFeature)) throw new LedgerError('LEDGER_FORBIDDEN', `The "${id}" module is not included in this license`);
  }
  /** The plugin's own services, created on first use. Throws if the module is disabled. */
  service<S extends object>(id: string): S {
    this.assertEnabled(id);
    let s = this.services.get(id);
    if (!s) { const made: object = this.manifest(id).createServices(this.db); this.services.set(id, made); s = made; }
    return s as S;
  }

  /** Applies any pending schema of one plugin. Safe to repeat. */
  install(id: string): string[] {
    const m = this.manifest(id);
    const dir = path.join(this.migrationsDir, 'plugins', m.id);
    if (!fs.existsSync(dir)) throw new Error(`Module ${id} has no migrations folder (${dir})`);
    return runPluginMigrations(this.db, m.id, dir);
  }

  /** Startup: bring the schema of every enabled plugin up to date (an app update may ship new plugin migrations). */
  init(): void { for (const id of this.enabledIds()) this.install(id); }

  enable(id: string, actor = 'system'): void {
    const m = this.manifest(id);
    if (!this.licensed(m)) throw new LedgerError('LEDGER_FORBIDDEN', `The "${id}" module is not included in this license`);
    if (this.isEnabled(id)) return;
    this.install(id);                                           // may throw: then nothing is switched on
    this.settings.set('plugins_enabled', JSON.stringify([...this.enabledIds(), id]));
    this.audit.append(actor, 'plugin.enable', 'plugin', id, { version: m.version });
  }

  /** Returns how many active users hold a role that only this plugin provides (they keep their account but lose their permissions until it is enabled again). */
  disable(id: string, actor = 'system'): { affectedUsers: number } {
    const m = this.manifest(id);
    if (!this.isEnabled(id)) return { affectedUsers: 0 };
    const ownRoles = m.roles.filter((r) => !this.manifests().some((o) => o.id !== id && this.isEnabled(o.id) && o.roles.includes(r)));
    const affectedUsers = ownRoles.length
      ? (this.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE is_active = 1 AND role IN (${ownRoles.map(() => '?').join(',')})`).get(...ownRoles) as { n: number }).n : 0;
    this.settings.set('plugins_enabled', JSON.stringify(this.enabledIds().filter((x) => x !== id)));
    this.services.delete(id);
    this.audit.append(actor, 'plugin.disable', 'plugin', id, { affectedUsers });   // tables and data stay untouched
    return { affectedUsers };
  }
}
