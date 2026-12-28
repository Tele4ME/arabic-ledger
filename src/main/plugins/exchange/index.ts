import { z } from 'zod';
import type { PluginManifest, PluginHandler } from '../types';
import { CORE_API } from '../types';
import { ExchangeService } from './exchange.service';
import { isoDate, dec } from '../../../shared/schemas';

/** Money exchange. Permissions: exchange.read / exchange.write (deals) / exchange.manage (rates, voids, till counts, ID report). */
const text = (n: number) => z.string().max(n); const cur = z.string().regex(/^[A-Z]{3}$/);
const S = {
  rate: z.object({ currency: cur, buy: dec, sell: dec, mid: dec.optional(), confirm: z.boolean().optional() }),
  quote: z.object({ kind: z.enum(['buy', 'sell']), currency: cur, amount: dec }),
  deal: z.object({ kind: z.enum(['buy', 'sell']), currency: cur, amount: dec, customerName: text(120).optional(), idType: z.enum(['national_id', 'passport', 'residence']).optional(), idNumber: text(40).optional(), nationality: text(40).optional(), phone: text(30).optional(), date: isoDate.optional() }),
  void: z.object({ id: z.string().min(1).max(40), reason: text(200).min(1) }),
  count: z.object({ currency: cur, counted: dec, date: isoDate.optional() }),
  date: z.object({ date: isoDate }), range: z.object({ from: isoDate, to: isoDate }), hist: z.object({ currency: cur })
};
export const exchangePlugin: PluginManifest<{ exchange: ExchangeService }> = {
  id: 'exchange', version: '0.23.0', coreApi: CORE_API,
  name: { ar: 'الصرافة', en: 'Money exchange' }, licenseFeature: 'exchange',
  roles: ['exchange_clerk'],
  permissions: { branch_manager: ['exchange.*'], accountant: ['exchange.read'], exchange_clerk: ['exchange.read', 'exchange.write', 'contacts.read'] },
  roleHomes: { exchange_clerk: { page: 'exchange' } }, pinRoles: ['exchange_clerk'],
  stockMoveKinds: [], windows: [],
  nav: [{ key: 'exchange', group: ['الصرافة', 'Exchange'], ar: 'الصرافة', en: 'Money exchange', roles: ['admin', 'branch_manager', 'accountant', 'exchange_clerk'], page: 'exchange' }],
  enrollResetTables: [],
  createServices: (db) => ({ exchange: new ExchangeService(db) }),
  channels: ({ svc, services }) => {
    const X = () => svc().exchange.attach(services());
    const h = (perm: string, fn: PluginHandler['fn'], schema?: z.ZodType): PluginHandler => ({ perm, fn, schema });
    return {
      'exchange:rates': h('exchange.read', () => X().rates()),
      'exchange:rateHistory': h('exchange.read', (p) => X().rateHistory(p.currency), S.hist),
      'exchange:setRate': h('exchange.manage', (p, u) => X().setRate(p as never, u.username), S.rate),
      'exchange:quote': h('exchange.read', (p) => X().quote(p as never), S.quote),
      'exchange:deal': h('exchange.write', (p, u) => X().deal(p as never, u.username), S.deal),
      'exchange:transactions': h('exchange.read', (p) => X().transactions(p.date), S.date),
      'exchange:voidDeal': h('exchange.manage', (p, u) => X().voidDeal(p as never, u.username), S.void),
      'exchange:tills': h('exchange.read', () => X().tills()),
      'exchange:countTill': h('exchange.manage', (p, u) => X().countTill(p as never, u.username), S.count),
      'exchange:position': h('exchange.read', (p) => X().position(p.date), S.date),
      'exchange:idReport': h('exchange.manage', (p) => X().idReport(p.from, p.to), S.range)
    };
  }
};
