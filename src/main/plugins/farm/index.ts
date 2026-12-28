import { z } from 'zod';
import type { PluginManifest, PluginHandler } from '../types';
import { CORE_API } from '../types';
import { FarmService } from './farm.service';
import { isoDate, dec } from '../../../shared/schemas';

/** Farm — fields, seasons as cost centers, inputs and costs, harvest into stock. Permissions: farm.read / farm.write (record work) / farm.manage (open, harvest, close, abandon). */
const int = z.number().int().positive(); const text = (n: number) => z.string().max(n); const uid = z.string().min(1).max(40);
const S = {
  field: z.object({ code: text(20).min(1), nameAr: text(80).min(1), nameEn: text(80).optional(), areaHa: dec.optional(), location: text(120).optional(), isActive: z.boolean().optional() }),
  start: z.object({ fieldId: int, name: text(80).min(1), cropItemId: int, startDate: isoDate.optional(), plantedAreaHa: dec.optional(), expectedYield: dec.optional() }),
  input: z.object({ seasonId: uid, itemId: int, qty: dec, date: isoDate.optional(), warehouseId: int.optional(), note: text(200).optional() }),
  cost: z.object({ seasonId: uid, kind: z.enum(['labour', 'water', 'machinery', 'rent', 'other']), amount: dec, creditAccountCode: text(20).min(1), date: isoDate.optional(), description: text(200).optional() }),
  harvest: z.object({ seasonId: uid, qty: dec, date: isoDate.optional(), transferPct: z.number().gt(0).max(100).optional(), warehouseId: int.optional(), lot: z.object({ batchNo: text(40).optional(), expiry: isoDate.optional() }).optional() }),
  abandon: z.object({ seasonId: uid, reason: text(200).min(1), date: isoDate.optional() }), ref: z.object({ seasonId: uid }),
  list: z.object({ status: z.enum(['active', 'harvested', 'closed']).optional() })
};

export const farmPlugin: PluginManifest<{ farm: FarmService }> = {
  id: 'farm', version: '0.22.0', coreApi: CORE_API,
  name: { ar: 'المزرعة', en: 'Farm' }, licenseFeature: 'farm',
  roles: ['farm_manager'],
  permissions: { branch_manager: ['farm.*'], accountant: ['farm.read'], farm_manager: ['farm.*', 'items.read', 'inventory.read', 'contacts.read'] },
  roleHomes: { farm_manager: { page: 'farm' } },
  stockMoveKinds: ['farm_input', 'harvest'], windows: [],
  nav: [{ key: 'farm', group: ['المزرعة', 'Farm'], ar: 'المزرعة', en: 'Farm', roles: ['admin', 'branch_manager', 'accountant', 'farm_manager'], page: 'farm' }],
  enrollResetTables: [],
  createServices: (db) => ({ farm: new FarmService(db) }),
  channels: ({ svc, services }) => {
    const F = () => svc().farm.attach(services());
    const h = (perm: string, fn: PluginHandler['fn'], schema?: z.ZodType): PluginHandler => ({ perm, fn, schema });
    return {
      'farm:fields': h('farm.read', () => F().fields()),
      'farm:saveField': h('farm.manage', (p) => F().saveField(p as never), S.field),
      'farm:seasons': h('farm.read', (p) => F().seasons(p.status), S.list),
      'farm:season': h('farm.read', (p) => F().season(String(p.id))),
      'farm:startSeason': h('farm.manage', (p, u) => F().startSeason(p as never, u.username), S.start),
      'farm:useInput': h('farm.write', (p, u) => F().useInput(p as never, u.username), S.input),
      'farm:addCost': h('farm.write', (p, u) => F().addCost(p as never, u.username), S.cost),
      'farm:harvest': h('farm.manage', (p, u) => F().harvest(p as never, u.username), S.harvest),
      'farm:abandon': h('farm.manage', (p, u) => F().abandon(p as never, u.username), S.abandon),
      'farm:closeSeason': h('farm.manage', (p, u) => F().closeSeason(p.seasonId, u.username), S.ref)
    };
  }
};
