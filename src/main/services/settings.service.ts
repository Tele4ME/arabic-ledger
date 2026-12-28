import type { DB } from '../db';
import { RATE_ONE } from '../../shared/money';
import { LedgerError, bad } from './errors';
import { currentScope } from '../db/scope';

/** Keys that belong to the machine, not the legal entity. Everything else is per-company (company_settings). */
const DEVICE_KEYS = new Set(['backup_dir', 'backup_keep', 'sync_mode', 'lan_port', 'terminal_id', 'cloud_url', 'plugins_enabled', 'backup_auto', 'last_backup_at', 'last_backup_error', 'update_pending']);
const isDevice = (k: string) => DEVICE_KEYS.has(k) || k.startsWith('hardware:');   // printers and ports belong to THIS computer

const WRITABLE = new Set([
  'company_name', 'company_vat', 'company_address', 'einvoice_mode', 'vat_default_bp', 'locale',
  'cash_account_codes', 'backup_dir', 'backup_keep', 'backup_auto', 'base_currency'
]);

export class SettingsService {
  constructor(private db: DB) {}

  get(key: string): string | undefined {
    if (isDevice(key)) return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
    return (this.db.prepare('SELECT value FROM company_settings WHERE company_id = ? AND key = ?').get(currentScope().companyId, key) as { value: string } | undefined)?.value;
  }
  require(key: string): string {
    const v = this.get(key);
    if (v === undefined || v === '') throw bad(`Setting "${key}" is not configured`);
    return v;
  }
  all(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare('SELECT key, value FROM settings WHERE key IN (\'backup_dir\',\'backup_keep\',\'backup_auto\') ORDER BY key').all() as { key: string; value: string }[]) out[r.key] = r.value;
    for (const r of this.db.prepare('SELECT key, value FROM company_settings WHERE company_id = ? ORDER BY key').all(currentScope().companyId) as { key: string; value: string }[]) out[r.key] = r.value;
    return out;
  }
  set(key: string, value: string): void {
    if (isDevice(key)) this.db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    else this.db.prepare('INSERT INTO company_settings(company_id,key,value,hlc) VALUES (?,?,?,hlc_now()) ON CONFLICT(company_id,key) DO UPDATE SET value = excluded.value, hlc = hlc_now()').run(currentScope().companyId, key, value);
  }
  /** Validated update from the UI: only whitelisted keys and acc_* mappings pointing at real accounts. */
  update(patch: Record<string, string>): void {
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (k.startsWith('acc_')) {
          if (!this.db.prepare('SELECT 1 FROM accounts WHERE code = ? AND company_id = ?').get(v, currentScope().companyId)) throw bad(`Account ${v} does not exist`);
        } else if (!WRITABLE.has(k)) throw bad(`Setting "${k}" cannot be changed`);
        if (k === 'base_currency') {
          if (this.db.prepare('SELECT 1 FROM journal_entries WHERE company_id = ? LIMIT 1').get(currentScope().companyId)) throw new LedgerError('LEDGER_BAD_STATE', 'Base currency cannot change after entries exist');
          if (!this.db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(v)) throw bad(`Unknown currency ${v}`);
        }
        if (k === 'backup_keep' && !/^([1-9]|[1-9]\d|1\d\d)$/.test(v)) throw bad('Keep between 1 and 199 backups');
        if (k === 'backup_auto' && !['0', '1'].includes(v)) throw bad('backup_auto must be 0 or 1');
        if (k === 'einvoice_mode' && !['none', 'zatca1'].includes(v)) throw bad('einvoice_mode must be none or zatca1');
        this.set(k, v);
      }
    })();
  }
  accountId(settingKey: string): number {
    const code = this.require(settingKey);
    const r = this.db.prepare('SELECT id FROM accounts WHERE code = ? AND company_id = ?').get(code, currentScope().companyId) as { id: number } | undefined;
    if (!r) throw bad(`Account ${code} (setting ${settingKey}) does not exist`);
    return r.id;
  }
  base(): { code: string; minorUnits: number } {
    const code = this.require('base_currency');
    return { code, minorUnits: this.minorUnits(code) };
  }
  minorUnits(currency: string): number {
    const r = this.db.prepare('SELECT minor_units FROM currencies WHERE code = ?').get(currency) as { minor_units: number } | undefined;
    if (!r) throw bad(`Unknown currency ${currency}`);
    return r.minor_units;
  }
  /** Latest stored rate on or before `date` (units of base per 1 unit of currency, ×1e8). */
  rate(currency: string, date: string): number {
    if (currency === this.base().code) return RATE_ONE;
    const r = this.db.prepare(
      'SELECT rate_e8 FROM exchange_rates WHERE currency = ? AND rate_date <= ? ORDER BY rate_date DESC LIMIT 1'
    ).get(currency, date) as { rate_e8: number } | undefined;
    if (!r) throw new LedgerError('LEDGER_NO_RATE', `No ${currency} exchange rate on or before ${date}`);
    return r.rate_e8;
  }
}
