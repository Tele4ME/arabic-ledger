import { normalizeDigits } from '../../../shared/money';
import type { DB } from '../../db';
import { currentScope } from '../../db/scope';
import { mulDivRound } from '../../../shared/money';
import { bad, badState, notFound, inTx } from '../../services/errors';
import { today, isIsoDate } from '../../util/dates';
import type { Services } from '../../services';

type Row = Record<string, any>;
const KINDS = ['labour', 'water', 'machinery', 'rent', 'other'] as const;
const qty3 = (v: string | number, what = 'Quantity'): number => {
  const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(normalizeDigits(String(v)));
  if (!m) throw bad(`${what} is invalid: "${v}"`);
  const q = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0') || '0');
  if (q <= 0) throw bad(`${what} must be positive`);
  return q;
};

/**
 * Farm: every season of a field is a COST CENTER. Seed, fertiliser, labour, water and other costs are capitalised into "growing crops" (1116)
 * tagged with that cost center; a harvest moves the capitalised cost into stock (the crop item) at that cost; crops are then sold through
 * ordinary sales invoices tagged with the same cost center, so the season's margin is read straight from the ledger.
 */
export class FarmService {
  private core!: Services;
  constructor(private db: DB) {}
  attach(core: Services): this { this.core = core; return this; }
  private sc() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private mu() { return this.core.settings.base().minorUnits; }
  private accId(code: string): number {
    const a = this.db.prepare('SELECT id FROM accounts WHERE company_id = ? AND code = ?').get(this.sc().companyId, code) as { id: number } | undefined;
    if (!a) throw bad(`Account ${code} does not exist — add it to the chart of accounts`);
    return a.id;
  }
  private date(d?: string): string { const v = d ?? today(); if (!isIsoDate(v)) throw bad('Date must be yyyy-mm-dd'); return v; }
  private amount(v: string | number, what: string): number {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(normalizeDigits(String(v))), mu = this.mu();
    if (!m || (m[2] ?? '').length > mu) throw bad(`${what} is invalid: "${v}"`);
    return Number(m[1]) * 10 ** mu + Number((m[2] ?? '').padEnd(mu, '0') || '0');
  }

  // ───────────── fields ─────────────
  saveField(i: { code: string; nameAr: string; nameEn?: string; areaHa?: string; location?: string; isActive?: boolean }) {
    if (!i.code?.trim() || !i.nameAr?.trim()) throw bad('Code and name are required');
    const c = this.sc().companyId, area = i.areaHa ? qty3(i.areaHa, 'Area') : 0;
    this.db.prepare(`INSERT INTO farm_fields(company_id,code,name_ar,name_en,area_milli,location,is_active) VALUES (?,?,?,?,?,?,?) ON CONFLICT(company_id,code) DO UPDATE SET name_ar=excluded.name_ar, name_en=excluded.name_en, area_milli=excluded.area_milli, location=excluded.location, is_active=excluded.is_active`)
      .run(c, i.code.trim(), i.nameAr.trim(), i.nameEn ?? null, area, i.location ?? '', i.isActive === false ? 0 : 1);
    return this.db.prepare('SELECT * FROM farm_fields WHERE company_id = ? AND code = ?').get(c, i.code.trim()) as Row;
  }
  fields() { return this.db.prepare('SELECT * FROM farm_fields WHERE company_id = ? ORDER BY code').all(this.sc().companyId) as Row[]; }

  // ───────────── seasons ─────────────
  startSeason(i: { fieldId: number; name: string; cropItemId: number; startDate?: string; plantedAreaHa?: string; expectedYield?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc();
      const f = this.db.prepare('SELECT * FROM farm_fields WHERE id = ? AND company_id = ? AND is_active = 1').get(i.fieldId, s.companyId) as Row | undefined;
      if (!f) throw notFound('Field');
      if (!i.name?.trim()) throw bad('Season name is required');
      const crop = this.core.inventory.getItem(i.cropItemId);
      if (!crop.isStock) throw bad(`${crop.nameAr} must be a stock item (the harvested crop)`);
      if (this.db.prepare(`SELECT 1 FROM farm_seasons WHERE field_id = ? AND status <> 'closed'`).get(f.id)) throw badState('This field already has an open season — close it first');
      const seq = ((this.db.prepare('SELECT COUNT(*) AS n FROM farm_seasons WHERE field_id = ?').get(f.id) as { n: number }).n) + 1;
      const cc = this.core.accounts.createCostCenter({ code: `FARM-${f.code}-${seq}`, nameAr: `${f.name_ar} — ${i.name.trim()}` }).id;
      const r = this.db.prepare('INSERT INTO farm_seasons(company_id,branch_id,field_id,name,crop_item_id,cost_center_id,start_date,planted_area_milli,expected_yield_milli,created_by) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id')
        .get(s.companyId, s.branchId, f.id, i.name.trim(), crop.id, cc, this.date(i.startDate), i.plantedAreaHa ? qty3(i.plantedAreaHa, 'Area') : f.area_milli, i.expectedYield ? qty3(i.expectedYield, 'Expected yield') : 0, actor) as { id: string };
      this.core.audit.append(actor, 'season.start', 'farm_season', r.id);
      return this.season(r.id);
    });
  }
  private row(id: string): Row {
    const r = this.db.prepare('SELECT * FROM farm_seasons WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!r) throw notFound('Season');
    return r;
  }
  private active(id: string): Row { const r = this.row(id); if (r.status !== 'active') throw badState(`Season "${r.name}" is ${r.status}`); return r; }
  seasons(status?: string) {
    return this.db.prepare(`SELECT s.id, s.name, s.status, s.start_date, s.capitalised_minor, s.harvested_qty_milli, f.name_ar AS field, i.name_ar AS crop FROM farm_seasons s JOIN farm_fields f ON f.id = s.field_id JOIN items i ON i.id = s.crop_item_id
      WHERE s.company_id = ? AND s.branch_id = ? AND (? IS NULL OR s.status = ?) ORDER BY s.start_date DESC, s.created_at DESC`).all(this.sc().companyId, this.sc().branchId, status ?? null, status ?? null) as Row[];
  }
  /** Seed, fertiliser, feed… taken from stock at average cost and capitalised into the season. */
  useInput(i: { seasonId: string; itemId: number; qty: string; date?: string; warehouseId?: number; note?: string }, actor: string) {
    return inTx(this.db, () => {
      const se = this.active(i.seasonId), date = this.date(i.date), q = qty3(i.qty);
      const it = this.core.inventory.getItem(i.itemId);
      if (!it.isStock) throw bad(`${it.nameAr} is not a stock item — use "add cost" instead`);
      const out = this.core.inventory.issue({ itemId: it.id, warehouseId: i.warehouseId ?? this.core.inventory.defaultWarehouseId(), qtyMilli: q, date, kind: 'farm_input' as never, sourceType: 'farm_season', sourceId: se.id });
      const e = out.valueMinor > 0 ? this.core.journal.postNow({ date, description: `Farm input — ${it.nameAr} → ${se.name}`, sourceType: 'farm_input', sourceId: se.id,
        lines: [{ accountId: this.accId('1116'), costCenterId: se.cost_center_id, debitMinor: out.valueMinor, creditMinor: 0 }, { accountId: this.core.settings.accountId('acc_inventory'), debitMinor: 0, creditMinor: out.valueMinor }] }, actor) : null;
      this.db.prepare('INSERT INTO farm_season_costs(season_id,cost_date,kind,item_id,qty_milli,amount_minor,description,entry_id,created_by) VALUES (?,?,?,?,?,?,?,?,?)').run(se.id, date, 'input', it.id, q, out.valueMinor, i.note ?? '', e?.id ?? null, actor);
      this.db.prepare('UPDATE farm_seasons SET capitalised_minor = capitalised_minor + ? WHERE id = ?').run(out.valueMinor, se.id);
      return this.season(se.id);
    });
  }
  /** Any other cost (labour, water, machinery…): debits the season, credits the account that paid or owes it (cash, bank, payable, accrued wages…). */
  addCost(i: { seasonId: string; kind: (typeof KINDS)[number]; amount: string; creditAccountCode: string; date?: string; description?: string }, actor: string) {
    return inTx(this.db, () => {
      const se = this.active(i.seasonId), date = this.date(i.date), amt = this.amount(i.amount, 'Amount');
      if (!KINDS.includes(i.kind)) throw bad('Unknown cost kind'); if (amt <= 0) throw bad('Amount must be positive');
      if (i.creditAccountCode === '1116') throw bad('Choose the account that paid or owes the cost');
      const credit = this.accId(i.creditAccountCode);
      const e = this.core.journal.postNow({ date, description: `Farm ${i.kind} — ${se.name}${i.description ? `: ${i.description}` : ''}`, sourceType: 'farm_cost', sourceId: se.id,
        lines: [{ accountId: this.accId('1116'), costCenterId: se.cost_center_id, debitMinor: amt, creditMinor: 0 }, { accountId: credit, debitMinor: 0, creditMinor: amt }] }, actor);
      this.db.prepare('INSERT INTO farm_season_costs(season_id,cost_date,kind,amount_minor,description,entry_id,created_by) VALUES (?,?,?,?,?,?,?)').run(se.id, date, i.kind, amt, i.description ?? '', e.id, actor);
      this.db.prepare('UPDATE farm_seasons SET capitalised_minor = capitalised_minor + ? WHERE id = ?').run(amt, se.id);
      return this.season(se.id);
    });
  }
  /**
   * Harvest into stock. `transferPct` (default 100) is the share of the cost still sitting in the season that this harvest absorbs —
   * use less than 100 for a crop picked in several rounds; the last round must be 100 and ends the season's growing phase.
   */
  harvest(i: { seasonId: string; qty: string; date?: string; transferPct?: number; warehouseId?: number; lot?: { batchNo?: string; expiry?: string } }, actor: string) {
    return inTx(this.db, () => {
      const se = this.active(i.seasonId), date = this.date(i.date), q = qty3(i.qty, 'Harvested quantity');
      const pct = Math.round((i.transferPct ?? 100) * 100); if (!(pct > 0 && pct <= 10000)) throw bad('Cost share must be between 0 and 100 %');
      const remaining = se.capitalised_minor - se.transferred_minor - se.abandoned_minor;
      const cost = pct === 10000 ? remaining : mulDivRound(remaining, pct, 10000);
      const wh = i.warehouseId ?? this.core.inventory.defaultWarehouseId();
      this.core.inventory.receive({ itemId: se.crop_item_id, warehouseId: wh, qtyMilli: q, valueMinor: cost, date, kind: 'harvest' as never, sourceType: 'farm_season', sourceId: se.id, lot: i.lot });
      const e = cost > 0 ? this.core.journal.postNow({ date, description: `Harvest — ${se.name}`, sourceType: 'farm_harvest', sourceId: se.id,
        lines: [{ accountId: this.core.settings.accountId('acc_inventory'), debitMinor: cost, creditMinor: 0 }, { accountId: this.accId('1116'), costCenterId: se.cost_center_id, debitMinor: 0, creditMinor: cost }] }, actor) : null;
      this.db.prepare('INSERT INTO farm_harvests(season_id,harvest_date,qty_milli,cost_minor,warehouse_id,entry_id,created_by) VALUES (?,?,?,?,?,?,?)').run(se.id, date, q, cost, wh, e?.id ?? null, actor);
      const final = pct === 10000;
      this.db.prepare(`UPDATE farm_seasons SET transferred_minor = transferred_minor + ?, harvested_qty_milli = harvested_qty_milli + ?, status = ?, end_date = CASE WHEN ? THEN ? ELSE end_date END WHERE id = ?`).run(cost, q, final ? 'harvested' : 'active', final ? 1 : 0, date, se.id);
      this.core.audit.append(actor, 'season.harvest', 'farm_season', se.id, { qty: q, cost, final });
      return this.season(se.id);
    });
  }
  /** Crop failure: the cost still in the season is written off to "crop losses" and the season is closed. */
  abandon(i: { seasonId: string; reason: string; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const se = this.active(i.seasonId), date = this.date(i.date);
      if (!i.reason?.trim()) throw bad('A reason is required');
      const remaining = se.capitalised_minor - se.transferred_minor - se.abandoned_minor;
      if (remaining > 0) this.core.journal.postNow({ date, description: `Crop loss — ${se.name}: ${i.reason}`, sourceType: 'farm_loss', sourceId: se.id,
        lines: [{ accountId: this.accId('5112'), costCenterId: se.cost_center_id, debitMinor: remaining, creditMinor: 0 }, { accountId: this.accId('1116'), costCenterId: se.cost_center_id, debitMinor: 0, creditMinor: remaining }] }, actor);
      this.db.prepare(`UPDATE farm_seasons SET abandoned_minor = abandoned_minor + ?, status = 'closed', end_date = ?, close_reason = ? WHERE id = ?`).run(remaining, date, i.reason, se.id);
      this.core.audit.append(actor, 'season.abandon', 'farm_season', se.id, { remaining });
      return this.season(se.id);
    });
  }
  closeSeason(seasonId: string, actor: string) {
    return inTx(this.db, () => {
      const se = this.row(seasonId);
      if (se.status !== 'harvested') throw badState('Only a harvested season can be closed (use "abandon" for a failed crop)');
      this.db.prepare(`UPDATE farm_seasons SET status = 'closed', close_reason = 'harvested' WHERE id = ?`).run(se.id);
      this.core.audit.append(actor, 'season.close', 'farm_season', se.id);
      return this.season(se.id);
    });
  }
  /** Costs, harvests and the margin read from the ledger: revenue = credits on revenue accounts tagged with the season's cost center (sales invoices of the crop with that cost center). */
  season(id: string) {
    const s = this.row(id);
    const costs = this.db.prepare('SELECT c.*, i.name_ar AS item_name FROM farm_season_costs c LEFT JOIN items i ON i.id = c.item_id WHERE season_id = ? ORDER BY c.id').all(id) as Row[];
    const harvests = this.db.prepare('SELECT * FROM farm_harvests WHERE season_id = ? ORDER BY id').all(id) as Row[];
    const rev = (this.db.prepare(`SELECT COALESCE(SUM(l.credit_minor - l.debit_minor),0) AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' JOIN accounts a ON a.id = l.account_id WHERE l.cost_center_id = ? AND a.type = 'revenue'`).get(s.cost_center_id) as { v: number }).v;
    const cogs = (this.db.prepare(`SELECT COALESCE(SUM(l.debit_minor - l.credit_minor),0) AS v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' JOIN accounts a ON a.id = l.account_id WHERE l.cost_center_id = ? AND a.type = 'expense' AND a.code <> '5112'`).get(s.cost_center_id) as { v: number }).v;
    const field = this.db.prepare('SELECT name_ar FROM farm_fields WHERE id = ?').get(s.field_id) as { name_ar: string };
    const wip = s.capitalised_minor - s.transferred_minor - s.abandoned_minor;
    return { ...s, field: field.name_ar, costs, harvests, wipMinor: wip, unitCostMinor: s.harvested_qty_milli > 0 ? mulDivRound(s.transferred_minor, 1000, s.harvested_qty_milli) : null,
      yieldPerHaMilli: s.planted_area_milli > 0 && s.harvested_qty_milli > 0 ? mulDivRound(s.harvested_qty_milli, 1000, s.planted_area_milli) : null,
      revenueMinor: rev, costOfSalesMinor: cogs, lossMinor: s.abandoned_minor, marginMinor: rev - cogs - s.abandoned_minor };
  }
}
