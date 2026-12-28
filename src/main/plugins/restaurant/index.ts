import { z } from 'zod';
import type { PluginManifest, PluginHandler } from '../types';
import { CORE_API } from '../types';
import { RestaurantService } from './restaurant.service';
import { isoDate, dec } from '../../../shared/schemas';

/**
 * Restaurant & café. Schema: migrations/plugins/restaurant/ (floor, menu + modifiers, recipes, shifts, checks, payments, tips, waste);
 * behaviour: restaurant.service.ts. Permissions: restaurant.read/write = taking orders and payments, restaurant.manage = approvals and set-up,
 * kitchen.read/write = the kitchen display.
 */
const id = z.string().min(1).max(40);
const int = z.number().int().positive();
const text = (n: number) => z.string().max(n);
const S = {
  section: z.object({ code: text(20).min(1), nameAr: text(80).min(1), nameEn: text(80).optional() }),
  table: z.object({ sectionId: int, number: text(20).min(1), seats: z.number().int().min(1).max(100).optional() }),
  category: z.object({ code: text(20).min(1), nameAr: text(80).min(1), nameEn: text(80).optional(), station: z.enum(['kitchen', 'bar', 'cold', 'dessert', 'none']).optional(), revenueAccountCode: text(20).optional() }),
  menuItem: z.object({ itemId: int, isMenuItem: z.boolean(), categoryId: int.nullable().optional() }),
  modifier: z.object({ itemId: int, nameAr: text(80).min(1), price: dec.optional(), ingredientItemId: int.optional(), ingredientQty: dec.optional() }),
  recipe: z.object({ itemId: int, yieldQty: dec.optional(), notes: text(500).optional(), lines: z.array(z.object({ ingredientItemId: int, qty: dec, wastePct: z.number().min(0).max(90).optional() })).min(1).max(60) }),
  openShift: z.object({ float: dec.optional() }),
  closeShift: z.object({ countedCash: dec, allowOpenChecks: z.boolean().optional(), notes: text(300).optional() }),
  cashMove: z.object({ kind: z.enum(['paid_out', 'drop']), amount: dec, reason: text(200).optional(), accountCode: text(20).optional() }),
  openCheck: z.object({ tableId: int.optional(), channel: text(20).optional(), covers: z.number().int().min(0).max(200).optional(), customerName: text(80).optional() }),
  addLine: z.object({ checkId: id, itemId: int, qty: z.number().positive().max(999).optional(), note: text(200).optional(), modifierIds: z.array(int).max(20).optional() }),
  voidLine: z.object({ lineId: int, reason: text(200).optional(), waste: z.boolean().optional() }),
  none: z.object({}).passthrough(), range: z.object({ from: isoDate.optional(), to: isoDate.optional() }), range2: z.object({ from: isoDate, to: isoDate }), shiftRef: z.object({ shiftId: id }),
  checkId: z.object({ checkId: id }),
  discount: z.object({ checkId: id, lineId: int.optional(), pct: z.number().min(0).max(100), kind: z.enum(['discount', 'comp', 'staff']).optional(), reason: text(200).optional() }),
  service: z.object({ checkId: id, pct: z.number().min(0).max(100) }),
  pay: z.object({ checkId: id, method: z.enum(['cash', 'card', 'delivery', 'prepaid']), amount: dec.optional(), tendered: dec.optional(), tip: dec.optional(), reference: text(80).optional(), prepaidCode: text(40).optional() }),
  voidCheck: z.object({ checkId: id, reason: text(200).min(1), waste: z.boolean().optional() }),
  prepaid: z.object({ kind: z.enum(['gift_card', 'deposit']), code: text(40).optional(), amount: dec, method: z.enum(['cash', 'card']), customerName: text(80).optional(), eventDate: isoDate.optional(), expires: isoDate.optional() }),
  waste: z.object({ itemId: int, qty: dec, reason: z.enum(['spoilage', 'prep_trim', 'breakage', 'expired', 'theft', 'other']), note: text(200).optional(), date: isoDate.optional() }),
  tips: z.object({ shiftId: id, shares: z.array(z.object({ employeeId: int, points: z.number().int().positive().max(1000) })).min(1).max(100) }),
  payTips: z.object({ shiftId: id, method: z.enum(['cash', 'bank']) }),
  line: z.object({ lineId: int, status: z.enum(['ready', 'served']) }),
  bump: z.object({ checkId: id, station: text(20).optional(), status: z.enum(['ready', 'served']) })
};

export const restaurantPlugin: PluginManifest<{ rest: RestaurantService }> = {
  id: 'restaurant', version: '0.19.0', coreApi: CORE_API,
  name: { ar: 'المطعم والمقهى', en: 'Restaurant & café' },
  licenseFeature: 'restaurant',
  roles: ['waiter', 'kitchen', 'restaurant_manager'],
  permissions: {
    branch_manager: ['restaurant.*', 'kitchen.*'],
    restaurant_manager: ['restaurant.*', 'kitchen.*', 'pos.*', 'items.read', 'inventory.read', 'contacts.read', 'windows.open', 'pole.*', 'cashdrawer.*'],
    waiter: ['restaurant.read', 'restaurant.write', 'items.read', 'pole.*'],
    kitchen: ['kitchen.*']
  },
  roleHomes: { waiter: { kiosk: 'restaurant' }, kitchen: { kiosk: 'kitchen' }, restaurant_manager: { page: 'restaurantMgmt' } },
  pinRoles: ['waiter', 'kitchen'],
  stockMoveKinds: ['restaurant_usage', 'waste'],
  windows: [
    { kind: 'restaurant', ar: 'المطعم', en: 'Restaurant', allow: /^(app:info|org:me|restaurant:|pole:|windows:open)/ },
    { kind: 'kitchen', ar: 'المطبخ', en: 'Kitchen', allow: /^(app:info|org:me|kds:)/ }
  ],
  nav: [{ key: 'restaurantMgmt', group: ['المطعم', 'Restaurant'], ar: 'إدارة المطعم', en: 'Restaurant', roles: ['admin', 'branch_manager', 'restaurant_manager', 'accountant'], page: 'restaurantMgmt' }],
  enrollResetTables: ['menu_categories', 'rest_channels'],
  createServices: (db) => ({ rest: new RestaurantService(db) }),
  channels: ({ svc, env, services }) => {
    const R = () => svc().rest.attach(services());
    const ev = (u: { scope?: unknown }, type: string, targets: ('kitchen' | 'restaurant')[], data: unknown) => { env.publish?.('ledger:event:kds', { type, data }, targets, u.scope as never); };
    const rw = (perm: string, fn: PluginHandler['fn'], schema?: z.ZodType): PluginHandler => ({ perm, fn, schema });
    return {
      'restaurant:floor': rw('restaurant.read', () => R().floor()),
      'restaurant:menu': rw('restaurant.read', () => R().menu()),
      'restaurant:categories': rw('restaurant.read', () => R().categories()),
      'restaurant:createSection': rw('restaurant.manage', (p) => R().createSection(p as never), S.section),
      'restaurant:createTable': rw('restaurant.manage', (p) => R().createTable(p as never), S.table),
      'restaurant:createCategory': rw('restaurant.manage', (p) => R().createCategory(p as never), S.category),
      'restaurant:setMenuItem': rw('restaurant.manage', (p) => R().setMenuItem(p as never), S.menuItem),
      'restaurant:createModifier': rw('restaurant.manage', (p) => R().createModifier(p as never), S.modifier),
      'restaurant:setRecipe': rw('restaurant.manage', (p) => R().setRecipe(p as never), S.recipe),
      'restaurant:recipe': rw('restaurant.read', (p) => R().recipe(Number(p.itemId))),
      'restaurant:openShift': rw('restaurant.write', (p, u) => R().openShift(p as never, u.username), S.openShift),
      'restaurant:currentShift': rw('restaurant.read', (_p, u) => R().currentShift(u.username)),
      'restaurant:shifts': rw('restaurant.manage', () => R().listShifts(), S.none),
      'restaurant:closeShift': rw('restaurant.write', (p, u) => R().closeShift(p as never, u.username), S.closeShift),
      'restaurant:zReport': rw('restaurant.read', (p) => R().zReport(String(p.shiftId))),
      'restaurant:zReportHtml': rw('restaurant.read', (p) => R().zReportHtml(String(p.shiftId))),
      'restaurant:cashMovement': rw('restaurant.write', (p, u) => R().cashMovement(p as never, u.username), S.cashMove),
      'restaurant:openCheck': rw('restaurant.write', (p, u) => R().openCheck(p as never, u.username), S.openCheck),
      'restaurant:checks': rw('restaurant.read', () => R().openChecks()),
      'restaurant:check': rw('restaurant.read', (p) => R().check(String(p.checkId))),
      'restaurant:addLine': rw('restaurant.write', (p) => R().addLine(p as never), S.addLine),
      'restaurant:voidLine': rw('restaurant.write', (p, u) => R().voidLine(p as never, u.username, u.role), S.voidLine),
      'restaurant:send': rw('restaurant.write', (p, u) => { const r = R().send(p.checkId, u.username); ev(u, 'ticket', ['kitchen'], r); return r; }, S.checkId),
      'restaurant:discount': rw('restaurant.write', (p, u) => R().discount(p as never, u.username, u.role), S.discount),
      'restaurant:serviceCharge': rw('restaurant.manage', (p, u) => R().setServiceCharge(p as never, u.username), S.service),
      'restaurant:pay': rw('restaurant.write', (p, u) => R().pay(p as never, u.username), S.pay),
      'restaurant:closeCheck': rw('restaurant.write', (p, u) => R().closeCheck(p.checkId, u.username), S.checkId),
      'restaurant:voidCheck': rw('restaurant.manage', (p, u) => R().voidCheck(p as never, u.username), S.voidCheck),
      'restaurant:sellPrepaid': rw('restaurant.write', (p, u) => R().sellPrepaid(p as never, u.username), S.prepaid),
      'restaurant:prepaid': rw('restaurant.read', (p) => R().prepaid(String(p.code))),
      'restaurant:waste': rw('restaurant.write', (p, u) => R().recordWaste(p as never, u.username), S.waste),
      'restaurant:wasteLog': rw('restaurant.manage', (p) => R().wasteLog(p.from, p.to), S.range),
      'restaurant:distributeTips': rw('restaurant.manage', (p, u) => R().distributeTips(p as never, u.username), S.tips),
      'restaurant:tips': rw('restaurant.manage', (p) => R().tips(String(p.shiftId)), S.shiftRef),
      'restaurant:payTips': rw('restaurant.manage', (p, u) => R().payTips(p as never, u.username), S.payTips),
      'restaurant:salesReport': rw('restaurant.manage', (p) => R().salesReport(String(p.from), String(p.to)), S.range2),
      'kds:list': rw('kitchen.read', (p) => R().kds(p.station)),
      'kds:setLine': rw('kitchen.write', (p, u) => { const r = R().setLineStatus(p as never); ev(u, 'status', ['kitchen', 'restaurant'], r); return r; }, S.line),
      'kds:bump': rw('kitchen.write', (p, u) => { const r = R().bump(p as never); ev(u, 'status', ['kitchen', 'restaurant'], r); return r; }, S.bump)
    };
  }
};
