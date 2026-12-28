/** What the UI knows about the license (channel `license:status`). */
export type LicenseState = 'trial' | 'trial_expired' | 'licensed' | 'grace' | 'expired' | 'clock';

export interface LicenseStatus {
  state: LicenseState;
  /** view / export / back up only — nothing is posted or changed */
  readOnly: boolean;
  machineCode: string;
  /** modules this license (or the trial) includes; 'all' = every module */
  features: string[] | 'all';
  customer?: string; tier?: string; licenseId?: string;
  /** licensed/grace/expired: the license's last valid day (YYYY-MM-DD) or null for a perpetual license */
  expires?: string | null;
  /** licensed: days until expiry (null = perpetual); grace: days past expiry */
  daysLeft?: number | null;
  graceDaysLeft?: number;
  trialDaysLeft?: number;
  /** a license was stored but not accepted (wrong machine, bad signature …) */
  problem?: 'LICENSE_MALFORMED' | 'LICENSE_SIGNATURE' | 'LICENSE_MACHINE' | 'LICENSE_PRODUCT' | 'LICENSE_VERSION';
  /** the application trusts the committed DEVELOPMENT key — never true in a shipped build (scripts/check-license-key.mjs) */
  devKey: boolean;
  checkedAt: string;
}
