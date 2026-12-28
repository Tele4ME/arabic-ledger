import { EOSB_COUNTRIES } from '../services/eosb';
import type { ImportKind } from '../import/kinds';
import { FIELDS } from '../import/kinds';
import type { Services } from '../services';
import type { Result, SessionUser, WindowKind } from '../../shared/types';
import { withScope } from '../db/scope';
import { SCHEMAS, WRITE_SCHEMAS } from '../../shared/schemas';
import { receiptHtml } from '../hardware/receipt';
import { drawerKick } from '../hardware/escpos';
import { fontCss } from '../services/export.service';
import type { ZodType } from 'zod';
import { LedgerError, mapDbError } from '../services/errors';
import { can } from '../services/auth.service';
import { BUILTIN_PLUGINS } from '../plugins/builtin';

export interface Env {
  /** Absolute path of the folder used for scheduled/manual backups. */
  backupDir(): string;
  /** Replaces the live database with a validated backup and restarts the app. */
  restore(filePath: string, opts: { password?: string; recoveryCode?: string; passphrase?: string }): Promise<void>;
  /** Opens a backup read-only (decrypting / re-keying in memory) and describes it for the restore wizard. */
  inspect?(filePath: string, opts: { password?: string; recoveryCode?: string; passphrase?: string }): Promise<unknown>;
  /** Native file picker for backup files (.db / .enc). */
  pickBackupFile?(): Promise<string | null>;
  /** Called after every successful backup: writes the portable key copy next to it. */
  afterBackup?(dir: string): void;
  /** Folder that contains node_modules/@fontsource (fonts embedded into printed pages). */
  appRoot?: string;
  /** Offline update: native picker for the signed `.alupdate` file, and starting the installer + quitting (never called in tests). */
  /** Native picker for CSV/Excel files to import (the renderer never supplies a path). */
  importPick?(): Promise<string | null>;
  update?: { pick(): Promise<string | null>; launch(installerPath: string): Promise<{ started: boolean; revealed: boolean }> };
  /** Receipt printer / cash drawer / customer-facing hardware of this computer (absent in tests). */
  hardware?: {
    listPrinters(): Promise<{ name: string; displayName: string; isDefault: boolean }[]>;
    printHtml(html: string, o: { deviceName: string; paperMm: 58 | 80; copies: number; silent: boolean }): Promise<void>;
    receiptPdf(html: string, paperMm: 58 | 80): Promise<Uint8Array>;
    sendRaw(bytes: Uint8Array, target: { printer: string } | { serial: string }): Promise<void>;
  };
  /** Native folder picker (renderer cannot open dialogs itself). */
  pickFolder?(): Promise<string | null>;
  pickFile?(): Promise<string | null>;
  /** Opens (or focuses) a secondary window; the new window inherits the caller's session. */
  openWindow?(kind: WindowKind, openerWebContentsId: number): void;
  /** Pushes an event to windows of the given kinds that belong to the same company+branch as the caller. */
  publish?(channel: string, payload: unknown, kinds: WindowKind[], scope: { companyId: string; branchId: string }): void;
  /** Database key management (implemented in main.ts around the KeyStore; the key itself never reaches this layer). */
  security?: {
    status(): { encrypted: boolean; mode: 'os' | 'passphrase'; hasRecovery: boolean; osAvailable: boolean };
    /** Returns a NEW recovery code when none existed (a passphrase without a recovery code is a data-loss trap), else null. */
    enablePassphrase(passphrase: string): string | null; changePassphrase(current: string, next: string): void; disablePassphrase(): void; recoveryCode(): string;
  };
  /** Renders HTML to PDF in an isolated hidden window and asks where to save it. Returns the saved path or null if cancelled. */
  savePdf?(html: string, suggestedName: string): Promise<string | null>;
  /** Writes bytes via a native Save dialog (Excel exports). */
  saveFile?(bytes: Uint8Array, suggestedName: string, filterName: string, ext: string): Promise<string | null>;
  /** Last customer-display frame per branch (in memory only). */
  poleState?: Map<string, unknown>;
}
type P = Record<string, any>;
interface Handler { perm: string | ((p: P) => string) | null; /** permission the read-only guard judges by when `perm` is null because the handler checks it itself (module channels) */ guardPerm?: string | null; fn: (p: P, user: SessionUser, ctx: CallCtx) => unknown; schema?: ZodType }
export interface CallCtx { window: WindowKind; webContentsId: number }
export type Registry = Record<string, Handler>;

/** Returns need the extra `pos.return` permission on top of the channel's write permission (cashiers do not have it). */
const needReturn = (role: string) => { if (!can(role as never, 'pos.return')) throw new LedgerError('LEDGER_FORBIDDEN', `Your role (${role}) cannot process returns`); };
const h = (perm: Handler['perm'], fn: Handler['fn'], schema?: ZodType): Handler => ({ perm, fn, schema });
const isPurchase = (k?: string) => k === 'purchase' || k === 'purchase_return' || k === 'purchase_order' || k === 'payment';

/** Every channel the renderer may call, with the permission it needs. Anything not listed does not exist. */
export function buildRegistry(s: Services, env: Env): Registry {
  const invDomain = (id: string) => (isPurchase(s.invoices.get(id).kind) ? 'purchasing' : 'sales');
  const payDomain = (id: string) => (s.payments.get(id).kind === 'payment' ? 'purchasing' : 'sales');
  const docDomain = (id: string) => (s.documents.get(id).kind === 'purchase_order' ? 'purchasing' : 'sales');
  const dom = (k?: string) => (isPurchase(k) ? 'purchasing' : 'sales');

  const core: Registry = {
    'app:info': h(null, () => ({ base: s.settings.base(), companyName: s.settings.get('company_name') ?? '' })),
    // ── settings & users
    'settings:get': h('settings.read', () => s.settings.all()),
    'settings:set': h('settings.write', (p, u) => { s.settings.update(p.values); s.audit.append(u.username, 'settings.update', 'settings', 'bulk', Object.keys(p.values ?? {})); return s.settings.all(); }, SCHEMAS['settings:set']),
    'users:list': h('users.manage', () => s.auth.list()),
    'users:create': h('users.manage', (p, u) => s.auth.createUser(p as never, u.username)),
    'users:update': h('users.manage', (p, u) => s.auth.update(p.id, p.patch, u.username)),
    'users:setPin': h('users.manage', (p, u) => { s.auth.setPin(p.id, p.pin, u.username); return true; }, SCHEMAS['users:setPin']),
    'audit:verify': h('audit.read', () => s.audit.verifyChain()),

    // ── chart of accounts
    'accounts:list': h('accounts.read', () => s.accounts.list()),
    'accounts:balance': h('accounts.read', (p) => s.accounts.balance(p.id)),
    'accounts:create': h('accounts.write', (p, u) => s.accounts.create(p as never, u.username)),
    'accounts:update': h('accounts.write', (p, u) => s.accounts.update(p.id, p.patch, u.username)),
    'accounts:move': h('accounts.write', (p, u) => s.accounts.move(p.id, p.parentId ?? null, u.username)),
    'accounts:exportCsv': h('accounts.read', () => s.accounts.exportCsv()),
    'accounts:importCsv': h('accounts.write', (p, u) => s.accounts.importCsv(p.text, u.username)),
    'costCenters:list': h('accounts.read', () => s.accounts.listCostCenters()),
    'costCenters:create': h('accounts.write', (p) => s.accounts.createCostCenter(p as never)),

    // ── journal
    'journal:list': h('journal.read', (p) => s.journal.list(p)),
    'journal:get': h('journal.read', (p) => s.journal.get(p.id)),
    'journal:createDraft': h('journal.write', (p, u) => s.journal.createDraft(p as never, u.username), SCHEMAS['journal:createDraft']),
    'journal:updateDraft': h('journal.write', (p, u) => s.journal.updateDraft(p.id, p.entry, u.username), SCHEMAS['journal:updateDraft']),
    'journal:deleteDraft': h('journal.write', (p, u) => s.journal.deleteDraft(p.id, u.username), SCHEMAS['journal:deleteDraft']),
    'journal:post': h('journal.write', (p, u) => s.journal.post(p.id, u.username), SCHEMAS['journal:post']),
    'journal:reverse': h('journal.write', (p, u) => s.journal.reverse(p.id, p.date, u.username), SCHEMAS['journal:reverse']),
    'recurring:list': h('journal.read', () => s.recurring.list()),
    'recurring:create': h('journal.write', (p, u) => s.recurring.create(p as never, u.username)),
    'recurring:setActive': h('journal.write', (p) => s.recurring.setActive(p.id, !!p.active)),
    'recurring:runDue': h('journal.write', (p, u) => s.recurring.runDue(p.asOf, u.username)),

    // ── periods, currencies
    'periods:list': h('periods.read', () => s.periods.list()),
    'periods:create': h('periods.write', (p, u) => s.periods.create(p as never, u.username)),
    'periods:close': h('periods.write', (p, u) => s.periods.closeYear(p.id, u.username)),
    'fx:currencies': h('fx.read', () => s.fx.currencies()),
    'fx:rates': h('fx.read', (p) => s.fx.rates(p.currency)),
    'fx:setRate': h('fx.write', (p, u) => s.fx.setRate(p.currency, p.date, p.rate, u.username)),
    'fx:revalue': h('fx.write', (p, u) => s.fx.revalue(p.asOf, u.username, p.autoReverseOn)),

    // ── reports
    'reports:trialBalance': h('reports.read', (p) => s.reports.trialBalance(p)),
    'reports:incomeStatement': h('reports.read', (p) => s.reports.incomeStatement(p)),
    'reports:balanceSheet': h('reports.read', (p) => s.reports.balanceSheet(p)),
    'reports:generalLedger': h('reports.read', (p) => s.reports.generalLedger(p as never)),
    'reports:incomeStatementCompare': h('reports.read', (p) => s.reports.incomeStatementComparative(p)),
    'reports:balanceSheetCompare': h('reports.read', (p) => s.reports.balanceSheetComparative(p as never)),
    'reports:incomeByCostCenter': h('reports.read', (p) => s.reports.incomeByCostCenter(p)),
    // ── price lists & recurring invoices (step 0.14) ───────────────────────────
    'pricing:list': h('items.read', () => s.pricing.list()),
    'pricing:get': h('items.read', (p) => s.pricing.get(p.id)),
    'pricing:create': h('items.write', (p, u) => s.pricing.create(p as never, u.username)),
    'pricing:setActive': h('items.write', (p) => s.pricing.setActive(p.id, !!p.active)),
    'pricing:setPrice': h('items.write', (p, u) => s.pricing.setPrice(p.listId, p.itemId, p.price, p.minQty, u.username)),
    'pricing:removePrice': h('items.write', (p) => s.pricing.removePrice(p.listId, p.itemId, p.minQty)),
    'pricing:setContactList': h('contacts.write', (p, u) => s.pricing.setContactList(p.contactId, p.listId ?? null, u.username)),
    'pricing:contactList': h('contacts.read', (p) => s.pricing.contactList(p.contactId)),
    'pricing:resolve': h('sales.read', (p) => s.pricing.resolve(p.itemId, p.contactId ?? null, p.qty)),
    'warehouse:layers': h('inventory.read', (p) => s.warehouse.layers(p)),
    'warehouse:batches': h('inventory.read', (p) => s.warehouse.batches(p.itemId, p.warehouseId)),
    'warehouse:configureItem': h('inventory.write', (p, u) => s.warehouse.configureItem(p.itemId, p as never, u.username), SCHEMAS['warehouse:configureItem']),
    'warehouse:bins': h('inventory.read', (p) => s.warehouse.listBins(p.warehouseId)),
    'warehouse:binContents': h('inventory.read', (p) => s.warehouse.binContents(p.binId)),
    'warehouse:createBin': h('inventory.write', (p) => s.warehouse.createBin(p as never), SCHEMAS['warehouse:createBin']),
    'warehouse:putaway': h('inventory.write', (p, u) => s.warehouse.putaway(p as never, u.username), SCHEMAS['warehouse:putaway']),
    'warehouse:grnList': h('inventory.read', () => s.warehouse.listGrn()),
    'warehouse:createGrn': h('inventory.write', (p, u) => s.warehouse.createGrn(p as never, u.username), SCHEMAS['warehouse:createGrn']),
    'warehouse:grnAction': h('inventory.write', (p, u) => (p.action === 'post' ? s.warehouse.postGrn(p.id, u.username) : s.warehouse.grnToInvoice(p.id, p.date ?? new Date().toISOString().slice(0, 10), u.username)), SCHEMAS['warehouse:grnAction']),
    'warehouse:dnList': h('inventory.read', () => s.warehouse.listDn()),
    'warehouse:createDn': h('inventory.write', (p, u) => s.warehouse.createDn(p as never, u.username), SCHEMAS['warehouse:createDn']),
    'warehouse:dnAction': h('inventory.write', (p, u) => (p.action === 'post' ? s.warehouse.postDn(p.id, u.username) : s.warehouse.dnToInvoice(p.id, p.date ?? new Date().toISOString().slice(0, 10), u.username)), SCHEMAS['warehouse:dnAction']),
    'warehouse:stocktakes': h('inventory.read', () => s.warehouse.listStocktakes()),
    'warehouse:startStocktake': h('inventory.write', (p, u) => s.warehouse.startStocktake(p as never, u.username), SCHEMAS['warehouse:startStocktake']),
    'warehouse:setCount': h('inventory.write', (p) => s.warehouse.setCount(p.id, p.itemId, p.counted), SCHEMAS['warehouse:setCount']),
    'warehouse:stocktakeAction': h('inventory.write', (p, u) => (p.action === 'post' ? s.warehouse.postStocktake(p.id, u.username) : s.warehouse.cancelStocktake(p.id)), SCHEMAS['warehouse:stocktakeAction']),
    'warehouse:sheetPdf': h('inventory.read', async (p) => { const d = s.warehouse.stocktakeSheetHtml(p.id, p.lang, p.blind); return { saved: (await env.savePdf?.(d.html, d.fileName)) ?? null }; }, SCHEMAS['warehouse:sheetPdf']),
    'warehouse:transfers': h('inventory.read', (p) => s.warehouse.listTransfers(p.status)),
    'warehouse:dispatch': h('inventory.write', (p, u) => s.warehouse.dispatch(p as never, u.username), SCHEMAS['warehouse:dispatch']),
    'warehouse:receiveTransfer': h('inventory.write', (p, u) => s.warehouse.receiveTransfer(p.id, p.date, p.received, u.username), SCHEMAS['warehouse:receiveTransfer']),
    'jobs:list': h('sales.read', (p) => s.serviceJobs.listJobs(p)),
    'jobs:get': h('sales.read', (p) => s.serviceJobs.getJob(p.id)),
    'jobs:create': h('sales.write', (p, u) => s.serviceJobs.createJob(p as never, u.username), SCHEMAS['jobs:create']),
    'jobs:fromQuotation': h('sales.write', (p, u) => s.serviceJobs.jobFromQuotation(p.quotationId, p.date, p, u.username), SCHEMAS['jobs:fromQuotation']),
    'jobs:addLine': h('sales.write', (p) => s.serviceJobs.addLine(p.jobId, p as never), SCHEMAS['jobs:addLine']),
    'jobs:setStatus': h('sales.write', (p, u) => s.serviceJobs.setStatus(p.id, p.status, u.username), SCHEMAS['jobs:setStatus']),
    'jobs:logTime': h('sales.write', (p, u) => s.serviceJobs.logTime(p as never, u.username), SCHEMAS['jobs:logTime']),
    'jobs:time': h('sales.read', (p) => s.serviceJobs.timeEntries(p)),
    'jobs:invoice': h('sales.write', (p, u) => s.serviceJobs.invoiceJob(p.id, p.date, { issue: p.issue }, u.username), SCHEMAS['jobs:invoice']),
    'retainers:list': h('sales.read', () => s.serviceJobs.listRetainers()),
    'retainers:create': h('sales.write', (p, u) => s.serviceJobs.createRetainer(p as never, u.username), SCHEMAS['retainers:create']),
    'retainers:setActive': h('sales.write', (p) => s.serviceJobs.setRetainerActive(p.id, p.active), SCHEMAS['retainers:setActive']),
    'retainers:bill': h('sales.write', (p, u) => s.serviceJobs.billRetainer(p.id, p.period, p.date, { issue: p.issue }, u.username), SCHEMAS['retainers:bill']),
    'recurringInvoices:list': h('sales.read', () => s.recurringInvoices.list()),
    'recurringInvoices:runs': h('sales.read', (p) => s.recurringInvoices.runs(p.id)),
    'recurringInvoices:create': h('sales.write', (p, u) => s.recurringInvoices.create(p as never, u.username)),
    'recurringInvoices:setActive': h('sales.write', (p) => s.recurringInvoices.setActive(p.id, !!p.active)),
    'recurringInvoices:remove': h('sales.write', (p, u) => s.recurringInvoices.remove(p.id, u.username)),
    'recurringInvoices:runDue': h('sales.write', (p, u) => s.recurringInvoices.runDue(p.asOf, u.username)),
    'reports:cashFlow': h('reports.read', (p) => s.reports.cashFlow(p)),
    'reports:budgetVariance': h('reports.read', (p) => s.reports.budgetVariance(p)),
    'reports:vatReturn': h('reports.read', (p) => s.reports.vatReturn(p as never)),
    'reports:ageing': h('reports.read', (p) => s.reports.ageing(p as never)),
    'reports:dashboard': h('reports.read', () => s.reports.dashboard()),
    'budgets:list': h('reports.read', (p) => s.reports.listBudgets(p.fiscalYearId)),
    'budgets:set': h('reports.write', (p) => s.reports.setBudget(p.fiscalYearId, p.accountId, p.month, p.amount)),

    // ── contacts & stock
    'contacts:list': h('contacts.read', (p) => s.contacts.list(p)),
    'contacts:get': h('contacts.read', (p) => s.contacts.get(p.id)),
    'contacts:balance': h('contacts.read', (p) => s.contacts.balance(p.id)),
    'contacts:statement': h('contacts.read', (p) => s.contacts.statement(p.id, p.side, p.from, p.to)),
    'contacts:create': h('contacts.write', (p, u) => s.contacts.create(p as never, u.username), SCHEMAS['contacts:create']),
    'contacts:update': h('contacts.write', (p, u) => s.contacts.update(p.id, p.patch, u.username)),
    'items:list': h('items.read', (p) => s.inventory.listItems(p)),
    'items:create': h('items.write', (p, u) => s.inventory.createItem(p as never, u.username), SCHEMAS['items:create']),
    'items:update': h('items.write', (p, u) => s.inventory.updateItem(p.id, p.patch, u.username)),
    'warehouses:list': h('inventory.read', () => s.inventory.listWarehouses()),
    'warehouses:create': h('inventory.write', (p) => s.inventory.createWarehouse(p as never)),
    'inventory:stock': h('inventory.read', (p) => s.inventory.stockReport(p)),
    'inventory:moves': h('inventory.read', (p) => s.inventory.moves(p.itemId)),
    'inventory:lowStock': h('inventory.read', () => s.inventory.lowStock()),
    'inventory:abc': h('inventory.read', (p) => s.inventory.abc(p.from, p.to)),
    'inventory:transfer': h('inventory.write', (p, u) => s.inventory.transfer(p as never, u.username)),
    'inventory:adjust': h('inventory.write', (p, u) => s.inventory.adjust(p as never, u.username)),

    // ── sales & purchasing (permission depends on the document kind)
    'invoices:list': h((p) => `${dom(p.kind)}.read`, (p) => s.invoices.list(p)),
    'invoices:get': h((p) => `${invDomain(p.id)}.read`, (p) => s.invoices.get(p.id)),
    'invoices:createDraft': h((p) => `${dom(p.kind)}.write`, (p, u) => s.invoices.createDraft(p as never, u.username), SCHEMAS['invoices:createDraft']),
    'invoices:updateDraft': h((p) => `${dom(p.invoice?.kind)}.write`, (p, u) => s.invoices.updateDraft(p.id, p.invoice, u.username), SCHEMAS['invoices:updateDraft']),
    'invoices:deleteDraft': h((p) => `${invDomain(p.id)}.write`, (p, u) => s.invoices.deleteDraft(p.id, u.username)),
    'invoices:issue': h((p) => `${invDomain(p.id)}.write`, (p, u) => s.invoices.issue(p.id, u.username)),
    'invoices:void': h((p) => `${invDomain(p.id)}.write`, (p, u) => s.invoices.void(p.id, u.username, p.date)),
    'payments:list': h((p) => `${dom(p.kind)}.read`, (p) => s.payments.list(p)),
    'payments:record': h((p) => `${dom(p.kind)}.write`, (p, u) => s.payments.record(p as never, u.username), SCHEMAS['payments:record']),
    'payments:allocate': h((p) => `${payDomain(p.id)}.write`, (p, u) => s.payments.allocate(p.id, p.invoiceId, p.amount, u.username)),
    'payments:void': h((p) => `${payDomain(p.id)}.write`, (p, u) => s.payments.void(p.id, u.username, p.date)),
    'documents:list': h((p) => `${dom(p.kind)}.read`, (p) => s.documents.list(p)),
    'documents:get': h((p) => `${docDomain(p.id)}.read`, (p) => s.documents.get(p.id)),
    'documents:create': h((p) => `${dom(p.kind)}.write`, (p, u) => s.documents.create(p as never, u.username)),
    'documents:setStatus': h((p) => `${docDomain(p.id)}.write`, (p, u) => s.documents.setStatus(p.id, p.status, u.username)),
    'documents:convert': h((p) => `${docDomain(p.id)}.write`, (p, u) => s.documents.convert(p.id, p.date, u.username)),
    'pos:checkout': h('pos.write', (p, u) => s.store.checkout(p as never, u.username, { canOverrideDiscount: s.plugins.can(u.role, 'pos.discount') }), SCHEMAS['pos:checkout']),
    'pos:settings': h('pos.read', (_p, u) => ({ maxDiscountPct: s.store.maxDiscountPct(), canDiscount: s.plugins.can(u.role, 'pos.discount'), canReturn: s.plugins.can(u.role, 'pos.return'), requireShift: s.settings.get('store_require_shift') === '1' })),
    'pos:currentShift': h('pos.read', () => s.store.currentShift()),
    'pos:shifts': h('pos.write', (_p, u) => { needReturn(u.role); return s.store.listShifts(); }, SCHEMAS['pos:shifts']),
    'pos:shiftSummary': h('pos.read', (p) => s.store.summary(p.shiftId)),
    'pos:openShift': h('pos.write', (p, u) => s.store.openShift(p as never, u.username), SCHEMAS['pos:openShift']),
    'pos:closeShift': h('pos.write', (p, u) => s.store.closeShift(p as never, u.username), SCHEMAS['pos:closeShift']),
    'pos:shiftPdf': h('pos.read', async (p) => { const d = s.store.shiftReportHtml(p.shiftId, p.lang); return { saved: (await env.savePdf?.(d.html, d.fileName)) ?? null }; }, SCHEMAS['pos:shiftPdf']),
    'pos:hold': h('pos.write', (p, u) => s.store.hold(p as never, u.username), SCHEMAS['pos:hold']),
    'pos:held': h('pos.read', () => s.store.listHeld()),
    'pos:resume': h('pos.write', (p, u) => s.store.resume(p.id, u.username), SCHEMAS['pos:resume']),
    'pos:discardHold': h('pos.write', (p, u) => s.store.discardHold(p.id, u.username), SCHEMAS['pos:discardHold']),
    'pos:lookupSale': h('pos.write', (p, u) => { needReturn(u.role); return s.store.lookupSale(p.ref); }, SCHEMAS['pos:lookupSale']),
    'pos:return': h('pos.write', (p, u) => { needReturn(u.role); return s.store.returnSale(p as never, u.username); }, SCHEMAS['pos:return']),

    // ── fixed assets & payroll
    'assets:list': h('assets.read', () => s.assets.list()),
    'assets:register': h('assets.write', (p, u) => s.assets.register(p as never, u.username)),
    'assets:depreciate': h('assets.write', (p, u) => s.assets.runDepreciation(p.period, u.username)),
    'assets:dispose': h('assets.write', (p, u) => s.assets.dispose(p as never, u.username)),
    'employees:list': h('payroll.read', (p) => s.payroll.listEmployees(p)),
    'employees:create': h('payroll.write', (p, u) => s.payroll.createEmployee(p as never, u.username)),
    'employees:update': h('payroll.write', (p, u) => s.payroll.updateEmployee(p.id, p.patch, u.username)),
    'employees:terminate': h('payroll.write', (p, u) => s.payroll.terminate(p.id, p.endDate, p.reason, u.username)),
    'employees:eosbSignOff': h('settings.write', (p, u) => s.payroll.signOffEosb(p.country, p.adviser, p.date, u.username), SCHEMAS['employees:eosbSignOff']),
    'employees:eosbStatus': h('payroll.read', () => Object.fromEntries(EOSB_COUNTRIES.map((c) => [c, s.payroll.eosbVerification(c)]))),
    'employees:endOfService': h('payroll.read', (p) => s.payroll.endOfService(p.id, p.endDate, p.reason)),
    'payrollRules:list': h('payroll.read', () => s.payroll.listRules()),
    'payrollRules:set': h('payroll.write', (p, u) => s.payroll.setRule(p as never, u.username)),
    'payrollRules:delete': h('payroll.write', (p) => s.payroll.deleteRule(p.id)),
    'loans:list': h('payroll.read', (p) => s.payroll.listLoans(p.employeeId)),
    'loans:issue': h('payroll.write', (p, u) => s.payroll.issueLoan(p as never, u.username)),
    'payroll:runs': h('payroll.read', () => s.payroll.listRuns()),
    'payroll:create': h('payroll.write', (p, u) => s.payroll.createRun(p.period, u.username)),
    'payroll:delete': h('payroll.write', (p, u) => s.payroll.deleteRun(p.id, u.username)),
    'payroll:post': h('payroll.write', (p, u) => s.payroll.postRun(p.id, u.username)),
    'payroll:pay': h('payroll.write', (p, u) => s.payroll.payRun(p.id, p as never, u.username)),

    // ── organisation: companies / branches / terminals (admin only to change)
    'org:me': h(null, (_p, u) => ({ user: u, scope: u.scope ?? null })),
    'org:branches': h('org.read', (_p, u) => s.org.branchesFor(u)),
    'org:terminals': h('org.read', () => s.org.terminals()),
    'org:createBranch': h('org.write', (p, u) => s.org.createBranch(p as never, u.username)),
    'org:createTerminal': h('org.write', (p, u) => s.org.createTerminal(p as never, u.username)),
    'org:createCompany': h('org.write', (p, u) => s.org.createCompany(p as never, u.username)),

    // ── sync (never blocks accounting; all transports are optional)
    'sync:status': h('sync.read', () => s.sync.status()),
    'sync:setMode': h('sync.write', (p, u) => { s.sync.setMode(p.mode); s.audit.append(u.username, 'sync.setMode', 'sync', 'mode', { mode: p.mode }); return s.sync.status(); }),
    'sync:tick': h('sync.write', async () => { await s.sync.tick(); return s.sync.status(); }),
    'sync:quarantine': h('sync.read', () => s.sync.quarantined()),
    'sync:backfill': h('sync.write', (_p, u) => ({ queued: s.sync.backfill(u.scope!.companyId) })),
    'sync:exportBundle': h('sync.write', async (p) => { const dir = env.pickFolder ? await env.pickFolder() : null; if (!dir) return null; return s.sync.exportBundle(dir, String(p.passphrase ?? '')); }),
    'sync:importBundle': h('sync.write', async (p) => { const f = env.pickFile ? await env.pickFile() : null; if (!f) return null; const r = s.sync.importBundle(f, String(p.passphrase ?? '')); return { applied: r.applied, duplicate: r.duplicate, deferred: r.deferred, quarantined: r.quarantined }; }),
    'sync:addPeer': h('sync.write', (p) => s.sync.addPeer(String(p.deviceId), String(p.name), p.kind === 'file' ? 'file' : 'lan', p.address ? String(p.address) : undefined)),

    // ── exports: PDF (Chromium print, Arabic-correct) and Excel; the user picks the destination in a native dialog
    'export:invoicePdf': h((p) => `${invDomain(p.id)}.read`, async (p) => { const d = await s.exports.invoiceDocument(p.id, p.lang); const saved = await env.savePdf?.(d.html, d.fileName); return { saved: saved ?? null }; }, SCHEMAS['export:invoicePdf']),
    'export:reportPdf': h('reports.read', async (p) => { const d = s.exports.reportPdfHtml(p.report, p, p.lang); return { saved: (await env.savePdf?.(d.html, d.fileName)) ?? null }; }, SCHEMAS['export:reportPdf']),
    'export:payslipPdf': h('payroll.read', async (p) => { const d = s.exports.payslipsDocument({ slipId: p.slipId, runId: p.runId }, p.lang); return { saved: (await env.savePdf?.(d.html, d.fileName)) ?? null }; }, SCHEMAS['export:payslipPdf']),
    'export:reportXlsx': h('reports.read', async (p) => { const d = await s.exports.reportXlsx(p.report, p, p.lang); return { saved: (await env.saveFile?.(d.bytes, d.fileName, 'Excel', 'xlsx')) ?? null }; }, SCHEMAS['export:reportXlsx']),

    // ── first-run wizard (admin): status is readable by the signed-in user, changes need settings.write
    'onboarding:status': h(null, () => s.onboarding.status()),
    'onboarding:complete': h('settings.write', (p, u) => s.onboarding.complete(p as never, u.username), SCHEMAS['onboarding:complete']),
    'onboarding:skip': h('settings.write', (_p, u) => { s.onboarding.skip(u.username); return true; }),

    // ── database protection (admin only)
    'security:status': h('security.manage', () => env.security?.status() ?? { encrypted: false, mode: 'os', hasRecovery: false, osAvailable: false }),
    'security:enablePassphrase': h('security.manage', (p, u) => { const code = env.security!.enablePassphrase(String(p.passphrase ?? '')); s.audit.append(u.username, 'security.passphrase.enable', 'security', 'db-key', { recoveryCreated: !!code }); return { recoveryCode: code }; }),
    'security:changePassphrase': h('security.manage', (p, u) => { env.security!.changePassphrase(String(p.current), String(p.next)); s.audit.append(u.username, 'security.passphrase.change', 'security', 'db-key', {}); return true; }),
    'security:disablePassphrase': h('security.manage', (_p, u) => { env.security!.disablePassphrase(); s.audit.append(u.username, 'security.passphrase.disable', 'security', 'db-key', {}); return true; }),
    'security:recoveryCode': h('security.manage', (_p, u) => { const code = env.security!.recoveryCode(); s.audit.append(u.username, 'security.recovery.create', 'security', 'db-key', {}); return { code }; }),

    // ── activation: status for everyone signed in, import / remove for the administrator (allowed even in read-only mode — it is the way out)
    'license:status': h(null, () => s.license.status()),
    'license:import': h('license.manage', (p, u) => s.license.importLicense(p.text, u.username), SCHEMAS['license:import']),
    'license:remove': h('license.manage', (_p, u) => s.license.remove(u.username)),

    // ── interface mode (simple / advanced) — a personal preference of the signed-in user
    'ui:setMode': h(null, (p, u) => { s.auth.setUiMode(u.id, p.mode); u.uiMode = p.mode; return { uiMode: p.mode }; }, SCHEMAS['ui:setMode']),

    // ── business-type plugins (core side: list / switch on and off)
    'plugins:list': h(null, () => s.plugins.list()),
    'plugins:roles': h(null, () => s.plugins.roles()),
    'plugins:setEnabled': h('plugins.manage', (p, u) => {
      if (p.enabled) { s.plugins.enable(p.id, u.username); return { affectedUsers: 0 }; }
      return s.plugins.disable(p.id, u.username);
    }, SCHEMAS['plugins:setEnabled']),

    // ── multi-window surfaces
    'windows:open': h('windows.open', (p, _u, c) => {
      const owner = s.plugins.windowOwner(p.kind);
      if (!['cashier', 'pole'].includes(p.kind) && !owner) throw new LedgerError('LEDGER_INVALID_INPUT', 'Unknown window kind');
      if (owner) s.plugins.assertEnabled(owner);                       // a module's windows open only while the module is enabled
      env.openWindow?.(p.kind, c.webContentsId); return true;
    }),
    'pole:show': h('pole.write', (p, u) => {
      const frame = { lines: (Array.isArray(p.lines) ? p.lines : []).slice(0, 50).map((l: any) => ({ name: String(l.name ?? '').slice(0, 80), qty: Number(l.qty) || 0, total: String(l.total ?? '').slice(0, 20) })), total: String(p.total ?? '').slice(0, 20), message: String(p.message ?? '').slice(0, 120) };
      env.poleState?.set(`${u.scope!.companyId}:${u.scope!.branchId}`, frame);
      env.publish?.('ledger:event:pole', frame, ['pole'], u.scope!); return true;
    }),
    'pole:state': h('pole.read', (_p, u) => env.poleState?.get(`${u.scope!.companyId}:${u.scope!.branchId}`) ?? null),

    // ── backup / restore
    // ── hardware (step 0.10) ─────────────────────────────────────────────────
    'hardware:get': h('hardware.read', () => s.hardware.get()),
    'hardware:set': h('hardware.manage', (p, u) => { const c = s.hardware.set(p.config); s.audit.append(u.username, 'hardware.set', 'hardware', 'terminal', { printer: c.printer.name, paper: c.printer.paperMm, drawer: c.drawer.mode }); return c; }),
    'hardware:printers': h('hardware.manage', async () => (env.hardware ? env.hardware.listPrinters() : [])),
    'hardware:posConfig': h('pos.read', () => s.hardware.forPos()),
    'hardware:testPrint': h('hardware.manage', async () => { await printReceipt(s, env, s.hardware.testReceipt()); return true; }),
    'hardware:testDrawer': h('hardware.manage', async () => { await kickDrawer(s, env); return true; }),
    'receipt:print': h('pos.read', async (p, u) => { await printReceipt(s, env, s.hardware.receiptFor(p.invoiceId, { cashier: u.displayName, tenderedMinor: p.tenderedMinor, reprint: !!p.reprint })); return true; }),
    'receipt:savePdf': h('pos.read', async (p, u) => { const r = s.hardware.receiptFor(p.invoiceId, { cashier: u.displayName, reprint: !!p.reprint }); const d = await receiptDoc(s, env.appRoot ?? process.cwd(), r); return { saved: (await env.savePdf?.(d.html, `${r.number}.pdf`)) ?? null }; }),
    'drawer:open': h('cashdrawer.write', async (_p, u) => { await kickDrawer(s, env); s.audit.append(u.username, 'drawer.open', 'hardware', 'drawer', {}); return true; }),
    'items:byBarcode': h('items.read', (p) => s.hardware.byBarcode(p.code)),
    // ── data import (step 0.12) ──────────────────────────────────────────────
    'import:start': h('import.write', async (p) => {
      const f = env.importPick ? await env.importPick() : null;
      return f ? s.imports.open(p.kind, f) : null;
    }),
    'import:preview': h('import.write', (p) => { const r = s.imports.preview(p.id, p.mapping, p.options ?? {}); return { ...r, errorCsv: s.imports.errorReport(r) }; }),
    'import:commit': h('import.write', (p, u) => { const r = s.imports.commit(p.id, p.mapping, p.options ?? {}, u.username); return { ...r, errorCsv: s.imports.errorReport(r) }; }),
    'import:close': h('import.write', (p) => { s.imports.close(p.id); return true; }),
    'import:template': h('import.write', (p) => s.imports.template(p.kind, p.lang ?? 'ar')),
    'import:fields': h('import.write', (p) => FIELDS[p.kind as ImportKind]),
    // ── offline update (step 0.11) ───────────────────────────────────────────
    'update:status': h('system.manage', () => ({ version: s.updates.version })),
    'update:pick': h('system.manage', async () => (env.update ? env.update.pick() : null)),
    'update:inspect': h('system.manage', (p) => s.updates.inspect(p.path)),
    'update:apply': h('system.manage', async (p, u) => {
      if (!env.update) throw new LedgerError('NOT_IMPLEMENTED', 'Not available here');
      const { plan, backupPath } = await s.updates.prepare(p.path, env.backupDir(), Number(s.settings.get('backup_keep') ?? 7), u.username);
      env.afterBackup?.(env.backupDir());
      const r = await env.update.launch(plan.installerPath);
      return { version: plan.payload.version, backupPath, ...r };
    }),
    'backup:run': h('backup.write', async (p, u) => {
      const dir = env.backupDir();
      const r = await s.backup.runChecked(dir, Number(s.settings.get('backup_keep') ?? 7), p.password || undefined, u.username);
      if (!r.ok) throw new LedgerError('LEDGER_BAD_STATE', r.message);
      env.afterBackup?.(dir);
      return { path: r.path, pruned: r.pruned };
    }),
    'backup:list': h('backup.read', () => s.backup.list(env.backupDir())),
    'backup:status': h('backup.read', () => s.backup.status(env.backupDir())),
    'backup:pick': h('system.restore', async () => (env.pickBackupFile ? env.pickBackupFile() : null)),
    'backup:inspect': h('system.restore', async (p) => { if (!env.inspect) throw new LedgerError('NOT_IMPLEMENTED', 'Not available'); return env.inspect(p.path, { password: p.password, recoveryCode: p.recoveryCode, passphrase: p.passphrase }); }),
    'backup:restore': h('system.restore', (p) => env.restore(p.path, { password: p.password, recoveryCode: p.recoveryCode, passphrase: p.passphrase })),
    'system:pickFolder': h(null, async () => (env.pickFolder ? env.pickFolder() : null))
  };

  for (const [name, schema] of Object.entries(WRITE_SCHEMAS)) { const hd = core[name]; if (hd && !hd.schema) hd.schema = schema; }

  // plugin channels: always present in the registry, but every call first checks that the module is ENABLED and that the caller's role
  // holds the permission the plugin declared (core role table + the permissions enabled plugins grant). Disabled module ⇒ LEDGER_FORBIDDEN.
  const reg: Registry = { ...core };
  for (const m of s.plugins.manifests()) {
    const svc = () => s.plugins.service<any>(m.id);
    for (const [name, hd] of Object.entries(m.channels({ svc, env, services: () => s }))) {
      if (name in reg) throw new Error(`Plugin ${m.id} redefines channel ${name}`);
      reg[name] = {
        perm: null, guardPerm: hd.perm, schema: hd.schema ?? (WRITE_SCHEMAS as Record<string, ZodType>)[name],
        fn: (p, u, c) => {
          s.plugins.assertEnabled(m.id);
          if (hd.perm && !s.plugins.can(u.role, hd.perm)) throw new LedgerError('LEDGER_FORBIDDEN', `Your role (${u.role}) is not allowed to perform this action`);
          return hd.fn(p, u, c);
        }
      };
    }
  }
  Object.defineProperty(reg, GUARD, { value: (channel: string, perm: string | null) => s.license.guard(channel, perm), enumerable: false });
  Object.defineProperty(reg, PERMIT, { value: (role: string, perm: string) => s.plugins.can(role, perm), enumerable: false });
  return reg;
}

const fail = (code: LedgerError['code'], message: string): Result<never> => ({ ok: false, error: { code, message } });

/** What each window kind may call. Anything else is refused even if the user's ROLE would allow it. */
/** Receipt HTML for a printer config (QR rendered here so the print window needs no network / scripts). */
async function receiptDoc(s: Services, appRoot: string, r: import('../hardware/receipt').ReceiptData) {
  const cfg = s.hardware.get().printer;
  let qrSvg = '';
  if (cfg.showQr && r.qrBase64) { try { const QR = await import('qrcode'); qrSvg = await QR.toString(r.qrBase64, { type: 'svg', margin: 0 }); } catch { /* receipt still prints */ } }
  return { cfg, html: receiptHtml(r, cfg, { fonts: fontCss(appRoot), qrSvg }) };
}
async function printReceipt(s: Services, env: Env, r: import('../hardware/receipt').ReceiptData): Promise<void> {
  if (!env.hardware) throw new LedgerError('LEDGER_BAD_STATE', 'Printing is not available here');
  const { cfg, html } = await receiptDoc(s, env.appRoot ?? process.cwd(), r);
  if (!cfg.name && cfg.silent) throw new LedgerError('LEDGER_BAD_STATE', 'No receipt printer is selected (Settings → Hardware)');
  await env.hardware.printHtml(html, { deviceName: cfg.name, paperMm: cfg.paperMm, copies: cfg.copies, silent: cfg.silent });
}
async function kickDrawer(s: Services, env: Env): Promise<void> {
  const c = s.hardware.get();
  if (c.drawer.mode === 'none') throw new LedgerError('LEDGER_BAD_STATE', 'No cash drawer is configured (Settings → Hardware)');
  if (!env.hardware) throw new LedgerError('LEDGER_BAD_STATE', 'The cash drawer is not available here');
  const bytes = drawerKick(c.drawer.pin);
  if (c.drawer.mode === 'serial') await env.hardware.sendRaw(bytes, { serial: c.drawer.serialPort });
  else await env.hardware.sendRaw(bytes, { printer: c.printer.name });
}

const WINDOW_ALLOW: Record<WindowKind, RegExp | null> = {
  main: null,   // full registry (still role-checked)
  cashier: /^(app:info|org:me|items:list|items:byBarcode|contacts:list|contacts:get|inventory:stock|pos:|pole:|windows:open|receipt:|drawer:|hardware:posConfig)/,
  pole: /^(app:info|org:me|pole:state)/,
  // windows owned by a plugin get their allowlist from its manifest (whether they may open at all is decided by windows:open / the module being enabled)
  ...(Object.fromEntries(BUILTIN_PLUGINS.flatMap((m) => m.windows.map((w) => [w.kind, w.allow]))) as Partial<Record<WindowKind, RegExp>>)
} as Record<WindowKind, RegExp | null>;
const SCOPE_KEYS = /^(company|branch|terminal)_?id$/i;
/** The renderer may never pick its own tenant: any company/branch/terminal id in a payload is a scope-forgery attempt. */
function carriesScope(v: unknown, depth = 0): boolean {
  if (depth > 6 || v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => carriesScope(x, depth + 1));
  return Object.entries(v as object).some(([k, x]) => SCOPE_KEYS.test(k) || carriesScope(x, depth + 1));
}

/** Authentication + window allowlist + scope-forgery guard + role permission + tenant scoping + error mapping. The only place handlers are invoked. */
/** Hidden registry property: the permission check to use (core roles + what enabled modules grant). Set by buildRegistry; plain `can` otherwise. */
const PERMIT = Symbol('permit');
/** Hidden registry property: the license's read-only guard (null = allowed, else the message). */
const GUARD = Symbol('guard');

export async function dispatch(reg: Registry, name: string, payload: unknown, user: SessionUser | null, ctx: CallCtx = { window: 'main', webContentsId: 0 }): Promise<Result<unknown>> {
  const handler = Object.prototype.hasOwnProperty.call(reg, name) ? reg[name] : undefined;
  if (!handler) return fail('LEDGER_NOT_FOUND', `Unknown channel ${name}`);
  if (!user) return fail('LEDGER_UNAUTHENTICATED', 'Please sign in');
  const allow = WINDOW_ALLOW[ctx.window];
  if (allow && !allow.test(name)) return fail('LEDGER_FORBIDDEN', `The ${ctx.window} window cannot call ${name}`);
  if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) return fail('LEDGER_INVALID_INPUT', 'Payload must be an object');
  if (carriesScope(payload)) return fail('LEDGER_SCOPE_VIOLATION', 'company/branch/terminal are set by the application, not by the caller');
  let p = (payload ?? {}) as P;
  if (handler.schema) {                                   // shape/size/format contract, checked before permissions read p.kind etc.
    const parsed = handler.schema.safeParse(p);
    if (!parsed.success) { const i = parsed.error.issues[0]; return fail('LEDGER_INVALID_INPUT', `${i?.path.map(String).join('.') || 'input'}: ${i?.message ?? 'invalid'}`); }
    p = parsed.data as P;
  }
  try {
    const perm = typeof handler.perm === 'function' ? handler.perm(p) : handler.perm;
    const permit = (reg as unknown as Record<symbol, ((role: string, perm: string) => boolean) | undefined>)[PERMIT] ?? can;
    if (perm && !permit(user.role, perm)) return fail('LEDGER_FORBIDDEN', `Your role (${user.role}) is not allowed to perform this action`);
    const guard = (reg as unknown as Record<symbol, ((channel: string, perm: string | null) => string | null) | undefined>)[GUARD];
    const blocked = guard?.(name, handler.guardPerm !== undefined ? handler.guardPerm : perm ?? null);
    if (blocked) return fail('LEDGER_READ_ONLY', blocked);          // trial over / license expired / clock set back: view, export and back up only
    const run = () => handler.fn(p, user, ctx);
    const sc = user.scope;
    return { ok: true, data: await (sc ? withScope({ companyId: sc.companyId, branchId: sc.branchId, terminalId: sc.terminalId }, run) : run()) };
  } catch (e) {
    const err = e instanceof LedgerError ? e : mapDbError(e);
    return fail(err.code, err.message);
  }
}
