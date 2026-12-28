import type { DB } from '../db';
import { mulDivRound, parseMoney } from '../../shared/money';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService, type MinorLine } from './journal.service';
import { bad, badState, notFound, inTx } from './errors';
import { isIsoDate, lastDayOfMonth } from '../util/dates';
import { mergeLines } from './invoices.service';

interface AssetRow {
  id: number; code: string; name_ar: string; name_en: string | null; acquisition_date: string; cost_minor: number; salvage_minor: number; life_months: number;
  method: 'straight_line' | 'declining'; declining_rate_bp: number; asset_account_id: number; accumulated_account_id: number; expense_account_id: number;
  accumulated_minor: number; status: 'active' | 'disposed'; disposed_date: string | null;
}
const monthIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));

/** Pure: depreciation for one asset in one month (yyyy-mm). Full-month convention starting in the acquisition month. */
export function monthlyDepreciation(a: Pick<AssetRow, 'acquisition_date' | 'cost_minor' | 'salvage_minor' | 'life_months' | 'method' | 'declining_rate_bp' | 'accumulated_minor' | 'status'>, period: string): number {
  if (a.status !== 'active') return 0;
  const remaining = a.cost_minor - a.salvage_minor - a.accumulated_minor;
  if (remaining <= 0) return 0;
  const elapsed = monthIndex(period) - monthIndex(a.acquisition_date.slice(0, 7));
  if (elapsed < 0) return 0;
  let amt: number;
  if (a.method === 'straight_line') amt = elapsed + 1 >= a.life_months ? remaining : mulDivRound(a.cost_minor - a.salvage_minor, 1, a.life_months);
  else amt = mulDivRound(a.cost_minor - a.accumulated_minor, a.declining_rate_bp, 120000); // annual rate on book value, monthly
  return Math.max(0, Math.min(amt, remaining));
}

const map = (r: AssetRow) => ({
  id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, acquisitionDate: r.acquisition_date, costMinor: r.cost_minor, salvageMinor: r.salvage_minor,
  lifeMonths: r.life_months, method: r.method, decliningRateBp: r.declining_rate_bp, accumulatedMinor: r.accumulated_minor,
  bookValueMinor: r.cost_minor - r.accumulated_minor, status: r.status, disposedDate: r.disposed_date
});

export class AssetsService {
  constructor(private db: DB, private journal: JournalService, private settings: SettingsService, private audit: AuditService) {}

  list() { return (this.db.prepare('SELECT * FROM fixed_assets ORDER BY code').all() as AssetRow[]).map(map); }
  get(id: number) {
    const r = this.db.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id) as AssetRow | undefined;
    if (!r) throw notFound(`Asset ${id}`);
    return map(r);
  }

  /** `offsetAccountCode` = where the purchase was paid from (default bank). Pass 'none' to register an existing asset without booking an entry (post opening balances separately). */
  register(i: { code: string; nameAr: string; nameEn?: string; acquisitionDate: string; cost: string; salvage?: string; lifeMonths: number; method?: 'straight_line' | 'declining';
    decliningRatePct?: string; assetAccountId?: number; accumulatedAccountId?: number; expenseAccountId?: number; offsetAccountCode?: string; openingAccumulated?: string }, actor = 'system') {
    if (!isIsoDate(i.acquisitionDate)) throw bad('Invalid acquisition date');
    const mu = this.settings.base().minorUnits;
    const life = Number(i.lifeMonths);
    if (!Number.isInteger(life) || life < 1 || life > 1200) throw bad('Useful life must be a whole number of months (1–1200)');
    return inTx(this.db, () => {
      const cost = parseMoney(i.cost, mu); const salvage = i.salvage ? parseMoney(i.salvage, mu) : 0;
      const method = i.method ?? 'straight_line';
      const rate = i.decliningRatePct ? parseMoney(i.decliningRatePct, 2) : 0;
      if (method === 'declining' && rate <= 0) throw bad('Declining-balance assets need an annual rate');
      const assetAcc = i.assetAccountId ?? this.settings.accountId('acc_fixed_assets');
      const accumAcc = i.accumulatedAccountId ?? this.settings.accountId('acc_accum_depr');
      const expAcc = i.expenseAccountId ?? this.settings.accountId('acc_depreciation');
      const opening = i.openingAccumulated ? parseMoney(i.openingAccumulated, mu) : 0;
      const r = this.db.prepare(
        `INSERT INTO fixed_assets(code,name_ar,name_en,acquisition_date,cost_minor,salvage_minor,life_months,method,declining_rate_bp,asset_account_id,accumulated_account_id,expense_account_id,accumulated_minor)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(i.code.trim(), i.nameAr.trim(), i.nameEn ?? null, i.acquisitionDate, cost, salvage, life, method, rate, assetAcc, accumAcc, expAcc, opening);
      const id = Number(r.lastInsertRowid);
      if (i.offsetAccountCode !== 'none') {
        const offset = (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(i.offsetAccountCode ?? this.settings.require('acc_bank')) as { id: number } | undefined)?.id;
        if (!offset) throw bad('Offset account not found');
        const e = this.journal.postNow({ date: i.acquisitionDate, description: `Acquisition of ${i.code}`, sourceType: 'asset_acquisition', sourceId: String(id),
          lines: [{ accountId: assetAcc, debitMinor: cost, creditMinor: 0 }, { accountId: offset, debitMinor: 0, creditMinor: cost }] }, actor);
        this.db.prepare('UPDATE fixed_assets SET acquisition_entry_id = ? WHERE id = ?').run(e.id, id);
      }
      this.audit.append(actor, 'asset.register', 'fixed_asset', id, { code: i.code });
      return this.get(id);
    });
  }

  /** One consolidated, balanced entry per month for all assets; re-running a period is a no-op for assets already depreciated. */
  runDepreciation(period: string, actor = 'system'): { entryNo: string | null; assets: number; totalMinor: number } {
    if (!/^\d{4}-\d{2}$/.test(period)) throw bad('Period must be yyyy-mm');
    return inTx(this.db, () => {
      const rows = (this.db.prepare(
        `SELECT * FROM fixed_assets WHERE status = 'active' AND substr(acquisition_date,1,7) <= ?
            AND id NOT IN (SELECT asset_id FROM depreciation_entries WHERE period = ?) ORDER BY code`
      ).all(period, period) as AssetRow[]).map((a) => ({ a, amt: monthlyDepreciation(a, period) })).filter((x) => x.amt > 0);
      if (!rows.length) return { entryNo: null, assets: 0, totalMinor: 0 };
      const lines: MinorLine[] = [];
      for (const { a, amt } of rows) {
        lines.push({ accountId: a.expense_account_id, debitMinor: amt, creditMinor: 0, memo: a.code });
        lines.push({ accountId: a.accumulated_account_id, debitMinor: 0, creditMinor: amt, memo: a.code });
      }
      const e = this.journal.postNow({ date: lastDayOfMonth(period), description: `Depreciation ${period}`, lines: mergeLines(lines.map((l) => ({ ...l, memo: '' }))), sourceType: 'depreciation' }, actor);
      for (const { a, amt } of rows) {
        this.db.prepare('INSERT INTO depreciation_entries(asset_id,period,amount_minor,journal_entry_id) VALUES (?,?,?,?)').run(a.id, period, amt, e.id);
        this.db.prepare('UPDATE fixed_assets SET accumulated_minor = accumulated_minor + ? WHERE id = ?').run(amt, a.id);
      }
      this.audit.append(actor, 'asset.depreciate', 'fixed_asset', period, { assets: rows.length });
      return { entryNo: e.entryNo, assets: rows.length, totalMinor: rows.reduce((s, x) => s + x.amt, 0) };
    });
  }

  /** Run depreciation up to the disposal month first. Gain/loss = proceeds − book value. */
  dispose(i: { assetId: number; date: string; proceeds?: string; proceedsAccountCode?: string }, actor = 'system') {
    if (!isIsoDate(i.date)) throw bad('Invalid date');
    const mu = this.settings.base().minorUnits;
    return inTx(this.db, () => {
      const a = this.db.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(i.assetId) as AssetRow | undefined;
      if (!a) throw notFound(`Asset ${i.assetId}`);
      if (a.status !== 'active') throw badState('Asset is already disposed');
      const proceeds = i.proceeds ? parseMoney(i.proceeds, mu) : 0;
      const lines: MinorLine[] = [];
      if (a.accumulated_minor > 0) lines.push({ accountId: a.accumulated_account_id, debitMinor: a.accumulated_minor, creditMinor: 0 });
      if (proceeds > 0) {
        const code = i.proceedsAccountCode ?? this.settings.require('acc_bank');
        const acc = (this.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id;
        if (!acc) throw bad('Proceeds account not found');
        lines.push({ accountId: acc, debitMinor: proceeds, creditMinor: 0 });
      }
      const gain = proceeds + a.accumulated_minor - a.cost_minor; // > 0 gain, < 0 loss
      if (gain < 0) lines.push({ accountId: this.settings.accountId('acc_asset_loss'), debitMinor: -gain, creditMinor: 0 });
      lines.push({ accountId: a.asset_account_id, debitMinor: 0, creditMinor: a.cost_minor });
      if (gain > 0) lines.push({ accountId: this.settings.accountId('acc_asset_gain'), debitMinor: 0, creditMinor: gain });
      const e = this.journal.postNow({ date: i.date, description: `Disposal of ${a.code}`, lines, sourceType: 'asset_disposal', sourceId: String(a.id) }, actor);
      this.db.prepare(`UPDATE fixed_assets SET status='disposed', disposed_date=?, disposal_entry_id=? WHERE id=?`).run(i.date, e.id, a.id);
      this.audit.append(actor, 'asset.dispose', 'fixed_asset', a.id, { gain });
      return { asset: this.get(a.id), entryNo: e.entryNo, gainMinor: gain };
    });
  }
}
