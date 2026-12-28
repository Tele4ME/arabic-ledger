export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
/** Roles shipped with the core. Plugins add their own (waiter, kitchen, …) while they are enabled — so `Role` is an open string, validated at runtime. */
export const CORE_ROLES = ['admin', 'accountant', 'sales', 'purchasing', 'viewer', 'branch_manager', 'cashier', 'storekeeper'] as const;
export type Role = string;
export type WindowKind = 'main' | 'cashier' | 'restaurant' | 'kitchen' | 'pole';
/** A sidebar page contributed by a module. `page` is a key into the renderer's PLUGIN_PAGES map. */
export interface PluginNavItem { key: string; group: [string, string]; ar: string; en: string; roles: Role[] | 'all'; page: string; /** default 'simple' */ level?: UiMode }
/** What the UI knows about a business-type module (channel `plugins:list`). */
export interface PluginInfo {
  id: string; version: string; name: { ar: string; en: string };
  licensed: boolean; installed: boolean; enabled: boolean;
  roles: string[]; windows: { kind: WindowKind; ar: string; en: string }[]; nav: PluginNavItem[];
}
/** Company/branch the session is bound to. Chosen at sign-in from user_access; set ONLY by the main process. */
export interface SessionScope { companyId: string; companyName: string; branchId: string; branchName: string; terminalId: string | null }

export interface Account {
  id: number; code: string; nameAr: string; nameEn: string | null; type: AccountType;
  parentId: number | null; isPostable: boolean; isActive: boolean;
}

export interface JournalLineInput {
  accountId: number;
  /** Decimal strings ("1250.50", Arabic-Indic digits accepted) — parsed to integer minor units. */
  debit?: string;
  credit?: string;
  costCenterId?: number;
  memo?: string;
  /** Foreign-currency line: amounts above are in `currency`; converted at `fxRate` (or the stored rate for the date). */
  currency?: string;
  fxRate?: string;
}

export interface JournalEntryInput {
  date: string; // yyyy-mm-dd
  description: string;
  lines: JournalLineInput[];
  sourceType?: string;
  sourceId?: string;
}

export interface JournalLine {
  id: number; lineNo: number; accountId: number; costCenterId: number | null;
  debitMinor: number; creditMinor: number; memo: string;
  origCurrency: string | null; origAmountMinor: number | null; fxRateE8: number | null;
}

export interface JournalEntry {
  id: string; entryNo: string; date: string; description: string; status: 'draft' | 'posted';
  fiscalYearId: number; sourceType: string | null; sourceId: string | null;
  reversalOfId: string | null; lines: JournalLine[];
}

export interface TrialBalanceRow {
  accountId: number; code: string; nameAr: string; nameEn: string | null; type: AccountType;
  debitMinor: number; creditMinor: number;
}
export interface TrialBalance {
  fiscalYearId: number; asOf: string; rows: TrialBalanceRow[];
  totalDebitMinor: number; totalCreditMinor: number; balanced: boolean;
}

export type LedgerErrorCode =
  | 'LEDGER_UNBALANCED' | 'LEDGER_TOO_FEW_LINES' | 'LEDGER_PERIOD_CLOSED' | 'LEDGER_DATE_OUT_OF_YEAR'
  | 'LEDGER_POSTED_IMMUTABLE' | 'LEDGER_ACCOUNT_NOT_POSTABLE' | 'LEDGER_NO_OPEN_YEAR'
  | 'LEDGER_DB_NEWER' | 'LEDGER_INVALID_INPUT' | 'LEDGER_NOT_FOUND' | 'LEDGER_UNKNOWN' | 'LEDGER_BAD_STATE'
  | 'LEDGER_DUPLICATE' | 'LEDGER_NO_RATE' | 'LEDGER_INSUFFICIENT_STOCK' | 'LEDGER_CREDIT_LIMIT'
  | 'LEDGER_OVER_ALLOCATED' | 'LEDGER_FORBIDDEN' | 'LEDGER_UNAUTHENTICATED' | 'LEDGER_AUTH_FAILED'
  | 'LEDGER_LOCKED' | 'LEDGER_SCOPE_VIOLATION' | 'LEDGER_READ_ONLY' | 'NOT_IMPLEMENTED';

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: LedgerErrorCode; message: string } };

/** Simple hides the advanced accounting screens (journal, chart, quotes, fixed assets, payroll …); advanced shows everything the role may use. */
export type UiMode = 'simple' | 'advanced';
export interface SessionUser { id: number; username: string; displayName: string; role: Role; scope?: SessionScope; window?: WindowKind; uiMode?: UiMode;
  /** set by the main process from the role's permissions: the menu pages it may open, the page it lands on, and — for kiosk roles — the single surface it works in */
  pages?: string[]; home?: string; kiosk?: 'cashier' | 'restaurant' | 'kitchen'; caps?: string[] }
