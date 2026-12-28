import { z } from 'zod';
import type { PluginManifest, PluginHandler } from '../types';
import { CORE_API } from '../types';
import { FactoryService } from './factory.service';
import { isoDate, dec } from '../../../shared/schemas';

/**
 * Factory / manufacturing. Schema: migrations/plugins/factory/. Behaviour: factory.service.ts (BOMs, work centers, production orders, WIP, variances).
 * Permissions: factory.read (see), factory.write (issue, log hours, finish), factory.manage (BOMs, work centers, standard cost, cancel, release).
 */
const int = z.number().int().positive();
const text = (n: number) => z.string().max(n);
const id = z.string().min(1).max(40);
const S = {
  workCenter: z.object({ code: text(20).min(1), nameAr: text(80).min(1), nameEn: text(80).optional(), labourRate: dec.optional(), overheadRate: dec.optional(), isActive: z.boolean().optional() }),
  bom: z.object({ code: text(30).min(1), itemId: int, nameAr: text(120).min(1), outputQty: dec.optional(), notes: text(500).optional(),
    components: z.array(z.object({ itemId: int, qty: dec, scrapPct: z.number().min(0).max(100).optional() })).min(1).max(200),
    operations: z.array(z.object({ name: text(80).min(1), workCenterId: int, hours: dec })).max(50).optional() }),
  bomRef: z.object({ bomId: int }),
  order: z.object({ bomId: int, qty: dec, orderDate: isoDate.optional(), dueDate: isoDate.optional(), warehouseId: int.optional(), materialsWarehouseId: int.optional(), costing: z.enum(['actual', 'standard']).optional(), notes: text(300).optional() }),
  orderRef: z.object({ orderId: id }),
  issue: z.object({ orderId: id, date: isoDate.optional(), lines: z.array(z.object({ itemId: int, qty: dec })).max(200).optional() }),
  ret: z.object({ orderId: id, itemId: int, qty: dec, date: isoDate.optional() }),
  labour: z.object({ orderId: id, operationId: int.optional(), workCenterId: int.optional(), hours: dec, date: isoDate.optional() }),
  complete: z.object({ orderId: id, producedQty: dec, scrapQty: dec.optional(), date: isoDate.optional(), backflush: z.boolean().optional(), lot: z.object({ batchNo: text(40).optional(), expiry: isoDate.optional() }).optional() }),
  cancel: z.object({ orderId: id, reason: text(200).optional() }),
  idOnly: z.object({ id }), none: z.object({}).passthrough(), status: z.object({ status: z.enum(['draft', 'released', 'completed', 'cancelled']).optional() }), range: z.object({ from: isoDate, to: isoDate })
};

export const factoryPlugin: PluginManifest<{ factory: FactoryService }> = {
  id: 'factory', version: '0.20.0', coreApi: CORE_API,
  name: { ar: 'التصنيع', en: 'Manufacturing' },
  licenseFeature: 'factory',
  roles: ['production'],
  permissions: {
    branch_manager: ['factory.*'],
    accountant: ['factory.read'],
    storekeeper: ['factory.read'],
    production: ['factory.read', 'factory.write', 'items.read', 'inventory.read']
  },
  roleHomes: { production: { page: 'manufacturing' } },
  stockMoveKinds: ['production_issue', 'production_receipt', 'production_return'],
  windows: [],
  nav: [{ key: 'manufacturing', group: ['التصنيع', 'Manufacturing'], ar: 'التصنيع', en: 'Manufacturing', roles: ['admin', 'branch_manager', 'accountant', 'storekeeper', 'production'], page: 'manufacturing' }],
  enrollResetTables: [],
  createServices: (db) => ({ factory: new FactoryService(db) }),
  channels: ({ svc, services }) => {
    const F = () => svc().factory.attach(services());
    const h = (perm: string, fn: PluginHandler['fn'], schema?: z.ZodType): PluginHandler => ({ perm, fn, schema });
    return {
      'factory:workCenters': h('factory.read', () => F().workCenters()),
      'factory:saveWorkCenter': h('factory.manage', (p) => F().saveWorkCenter(p as never), S.workCenter),
      'factory:boms': h('factory.read', () => F().boms()),
      'factory:bom': h('factory.read', (p) => F().bom(Number(p.id))),
      'factory:createBom': h('factory.manage', (p) => F().createBom(p as never), S.bom),
      'factory:setStandardCost': h('factory.manage', (p, u) => F().setStandardCostFromBom(p.bomId, u.username), S.bomRef),
      'factory:orders': h('factory.read', (p) => F().orders(p.status), S.status),
      'factory:order': h('factory.read', (p) => F().order(String(p.id))),
      'factory:createOrder': h('factory.write', (p, u) => F().createOrder(p as never, u.username), S.order),
      'factory:release': h('factory.manage', (p, u) => F().release(p.orderId, u.username), S.orderRef),
      'factory:issue': h('factory.write', (p, u) => F().issueMaterials(p as never, u.username), S.issue),
      'factory:returnMaterial': h('factory.write', (p, u) => F().returnMaterials(p as never, u.username), S.ret),
      'factory:logLabour': h('factory.write', (p, u) => F().logLabour(p as never, u.username), S.labour),
      'factory:complete': h('factory.write', (p, u) => F().complete(p as never, u.username), S.complete),
      'factory:cancel': h('factory.manage', (p, u) => F().cancel(p as never, u.username), S.cancel),
      'factory:wip': h('factory.read', () => F().wipReport()),
      'factory:varianceReport': h('factory.read', (p) => F().varianceReport(String(p.from), String(p.to)), S.range)
    };
  }
};
