import { z } from 'zod';
import { hardwareConfig } from './hardware';
import { BUSINESS_TYPE_IDS, COUNTRY_CODES } from './businessTypes';

/**
 * Input contracts for the riskiest IPC channels. Enforced in the MAIN process by dispatch() (the renderer cannot be trusted),
 * and importable by the renderer for instant form feedback. Unknown keys are STRIPPED, which also means a renderer can no longer
 * smuggle fields like sourceType/sourceId into a manual journal entry to impersonate a system posting.
 */
const DIGIT = '[0-9\\u0660-\\u0669\\u06F0-\\u06F9]';
export const dec = z.union([
  z.string().trim().regex(new RegExp(`^${DIGIT}{1,15}([.,\\u066B]${DIGIT}{1,6})?$`), 'Invalid number'),
  z.number().nonnegative().transform((n) => String(n))
]);
export const isoDate = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Date must be YYYY-MM-DD');
export const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'Invalid id');
export const intId = z.number().int().positive();
const text = (n: number) => z.string().max(n);
const cur = z.string().regex(/^[A-Z]{3}$/);

export const idOnly = z.object({ id: ulid });

const journalLine = z.object({
  accountId: intId, debit: dec.optional(), credit: dec.optional(),
  costCenterId: intId.optional(), memo: text(500).optional(), currency: cur.optional(), fxRate: dec.optional()
});
export const journalEntry = z.object({ date: isoDate, description: text(500), lines: z.array(journalLine).max(500) });
export const journalCreate = journalEntry;
export const journalUpdate = z.object({ id: ulid, entry: journalEntry });
export const journalReverse = z.object({ id: ulid, date: isoDate.optional() });

const lotSchema = z.object({ batchNo: z.string().max(40).optional(), expiry: isoDate.optional(), serialNos: z.array(z.string().min(1).max(60)).max(5000).optional(), binId: intId.optional() });
const invLine = z.object({
  itemId: intId.optional(), description: text(500).optional(), qty: dec, unitPrice: dec.optional(),
  discountPct: dec.optional(), vatPct: dec.optional(), accountId: intId.optional(), warehouseId: intId.optional(),
  costCenterId: intId.optional(), vatCategory: z.enum(['standard', 'zero', 'exempt', 'out_of_scope']).optional(), lot: lotSchema.optional()
});
const invoice = z.object({
  kind: z.enum(['sales', 'purchase', 'sales_return', 'purchase_return']), contactId: intId, issueDate: isoDate, dueDate: isoDate.optional(),
  currency: cur.optional(), fxRate: dec.optional(), relatedInvoiceId: ulid.optional(), notes: text(1000).optional(), lines: z.array(invLine).min(1).max(500)
});
export const invoiceCreate = invoice;
export const invoiceUpdate = z.object({ id: ulid, invoice: invoice });

export const paymentRecord = z.object({
  kind: z.enum(['receipt', 'payment']), contactId: intId, date: isoDate, method: z.enum(['cash', 'bank', 'card', 'cheque']),
  accountId: intId.optional(), currency: cur.optional(), fxRate: dec.optional(), amount: dec,
  allocations: z.array(z.object({ invoiceId: ulid, amount: dec })).max(200).optional(), notes: text(500).optional()
});

export const posCheckout = z.object({
  contactId: intId.optional(), date: isoDate, lines: z.array(invLine).min(1).max(200),
  payments: z.array(z.object({ method: z.enum(['cash', 'card', 'bank']), amount: dec })).min(1).max(10)
});

export const contactCreate = z.object({
  kind: z.enum(['customer', 'supplier', 'both']), code: text(30).optional(), nameAr: z.string().trim().min(1).max(200), nameEn: text(200).optional(),
  vatNumber: text(20).optional(), phone: text(30).optional(), email: text(120).optional(), address: text(300).optional(),
  creditLimit: dec.optional(), paymentTermsDays: z.number().int().min(0).max(3650).optional(), isActive: z.boolean().optional()
});

export const itemCreate = z.object({
  sku: z.string().trim().min(1).max(60), barcode: text(60).optional(), nameAr: z.string().trim().min(1).max(200), nameEn: text(200).optional(),
  unit: text(20).optional(), isStock: z.boolean().optional(), salePrice: dec.optional(), vatPct: dec.optional(), vatCategory: z.enum(['standard', 'zero', 'exempt', 'out_of_scope']).optional(),
  revenueAccountId: intId.optional(), expenseAccountId: intId.optional(), reorderPoint: dec.optional(), isActive: z.boolean().optional()
});

export const settingsSet = z.object({
  values: z.record(z.string().max(60), z.union([z.string().max(2000), z.number(), z.boolean()]).transform((v) => String(v))).refine((o) => Object.keys(o).length <= 100, 'Too many settings')
});

export const onboardingComplete = z.object({
  companyNameAr: z.string().trim().min(1).max(200), companyNameEn: text(200).optional(), vatNumber: z.string().trim().regex(/^\d{10,15}$/, 'VAT number must be 10–15 digits').optional().or(z.literal('')),
  address: text(300).optional(), country: z.enum(COUNTRY_CODES), baseCurrency: cur, vatRateBp: z.number().int().min(0).max(3000), fiscalYearStart: isoDate,
  businessTypes: z.array(z.enum(BUSINESS_TYPE_IDS)).max(8),
  openingBalances: z.array(z.object({ accountCode: z.string().regex(/^\d{1,12}$/), debit: dec.optional(), credit: dec.optional() })).max(300)
});
const lang = z.enum(['ar', 'en']).default('ar');
export const exportInvoice = z.object({ id: ulid, lang });
export const exportReport = z.object({
  report: z.enum(['trialBalance', 'incomeStatement', 'balanceSheet', 'vatReturn', 'agedReceivables', 'agedPayables', 'incomeStatementCompare', 'balanceSheetCompare', 'incomeByCostCenter', 'generalLedger', 'cashFlow']), lang,
  fiscalYearId: intId.optional(), asOf: isoDate.optional(), from: isoDate.optional(), to: isoDate.optional(),
  costCenterId: intId.optional(), compare: z.enum(['previous', 'year', 'custom']).optional(), compareFrom: isoDate.optional(), compareTo: isoDate.optional(), accountId: intId.optional()
});

const pluginToggle = z.object({ id: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/), enabled: z.boolean() }).strict();

const uiMode = z.object({ mode: z.enum(['simple', 'advanced']) }).strict();

const setPin = z.object({ id: z.number().int().positive(), pin: z.string().regex(/^(\d{4,6})?$/, 'PIN must be 4 to 6 digits (or empty to remove it)') }).strict();

const licenseImport = z.object({ text: z.string().min(40).max(20_000) }).strict();


// ───────────── step 0.8: every write channel validates its input ─────────────
const sid = z.number().int().positive();
const code = z.string().trim().min(1).max(30);
const name = z.string().trim().min(1).max(200);
const opt = (n: number) => z.string().max(n).optional();
const accountType = z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']);
const idOnlyInt = z.object({ id: sid }).strict();
const lineBase = z.object({ accountId: sid, debit: dec.optional(), credit: dec.optional(), costCenterId: sid.optional(), memo: text(500).optional(), currency: cur.optional(), fxRate: dec.optional() });
const country = z.string().regex(/^[A-Z]{2}$/);
/** Forms send '' for an empty box: treat it as 'not given' (the services already default these). */
const blank = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), t.optional());
const bdec = blank(dec);
const ymd = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Period must be YYYY-MM');

export const WRITE_SCHEMAS = {
  'users:create': z.object({ username: z.string().trim().regex(/^[A-Za-z0-9_.-]{3,40}$/), displayName: name, role: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/), password: z.string().min(8).max(200) }),
  'users:update': z.object({ id: sid, patch: z.object({ displayName: name.optional(), role: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/).optional(), isActive: z.boolean().optional(), newPassword: z.string().min(8).max(200).optional() }) }),
  'accounts:create': z.object({ code, nameAr: name, nameEn: opt(200), type: accountType.optional(), parentId: sid.optional(), isPostable: z.boolean().optional() }),
  'accounts:update': z.object({ id: sid, patch: z.object({ nameAr: name.optional(), nameEn: z.string().max(200).nullable().optional(), isActive: z.boolean().optional(), code: code.optional() }) }),
  'accounts:move': z.object({ id: sid, parentId: sid.nullable().optional() }),
  'accounts:importCsv': z.object({ text: z.string().max(5_000_000) }),
  'costCenters:create': z.object({ code, nameAr: name, nameEn: opt(200), parentId: sid.optional() }),
  'recurring:create': z.object({ name, frequency: z.enum(['monthly', 'quarterly', 'yearly']), startDate: isoDate, endDate: isoDate.optional(), autoReverse: z.boolean().optional(), description: opt(500), lines: z.array(lineBase).min(2).max(200) }),
  'recurring:setActive': z.object({ id: sid, active: z.boolean() }),
  'pricing:create': z.object({ code, nameAr: name, nameEn: opt(200) }),
  'pricing:setActive': z.object({ id: sid, active: z.boolean() }),
  'pricing:setPrice': z.object({ listId: sid, itemId: sid, price: dec, minQty: dec.optional() }),
  'pricing:removePrice': z.object({ listId: sid, itemId: sid, minQty: dec.optional() }),
  'pricing:setContactList': z.object({ contactId: sid, listId: sid.nullable().optional() }),
  'recurringInvoices:create': z.object({ name, kind: z.enum(['sales', 'purchase']), contactId: sid, frequency: z.enum(['weekly', 'monthly', 'quarterly', 'yearly']), startDate: isoDate, endDate: isoDate.optional(), autoIssue: z.boolean().optional(), notes: opt(1000), lines: z.array(invLine).min(1).max(200) }),
  'recurringInvoices:setActive': z.object({ id: sid, active: z.boolean() }),
  'recurringInvoices:remove': z.object({ id: sid }),
  'recurringInvoices:runDue': z.object({ asOf: isoDate }),
  'recurring:runDue': z.object({ asOf: isoDate }),
  'periods:create': z.object({ name: z.string().trim().min(1).max(60), startDate: isoDate, endDate: isoDate }),
  'periods:close': idOnlyInt,
  'fx:setRate': z.object({ currency: cur, date: isoDate, rate: dec }),
  'fx:revalue': z.object({ asOf: isoDate, autoReverseOn: isoDate.optional() }),
  'budgets:set': z.object({ fiscalYearId: sid, accountId: sid, month: z.number().int().min(1).max(12), amount: dec }),
  'contacts:update': z.object({ id: sid, patch: contactCreate.partial() }),
  'items:update': z.object({ id: sid, patch: itemCreate.partial() }),
  'warehouses:create': z.object({ code, nameAr: name, nameEn: opt(200) }),
  'inventory:transfer': z.object({ itemId: sid, fromWarehouseId: sid, toWarehouseId: sid, qty: dec, date: isoDate }),
  'inventory:adjust': z.object({ itemId: sid, warehouseId: sid, countedQty: dec, date: isoDate, unitCost: dec.optional(), reason: opt(300) }),
  'invoices:deleteDraft': idOnly, 'invoices:issue': idOnly,
  'invoices:void': z.object({ id: ulid, date: isoDate.optional() }),
  'payments:allocate': z.object({ id: ulid, invoiceId: ulid, amount: dec }),
  'payments:void': z.object({ id: ulid, date: isoDate.optional() }),
  'documents:create': z.object({ kind: z.enum(['sales_quotation', 'sales_order', 'purchase_order']), contactId: sid, date: isoDate, validUntil: isoDate.optional(), currency: cur.optional(), fxRate: dec.optional(), notes: opt(1000), lines: z.array(invLine).min(1).max(500) }),
  'documents:setStatus': z.object({ id: ulid, status: z.enum(['confirmed', 'cancelled']) }),
  'documents:convert': z.object({ id: ulid, date: isoDate }),
  'assets:register': z.object({ code, nameAr: name, nameEn: blank(z.string().max(200)), acquisitionDate: isoDate, cost: dec, salvage: bdec, lifeMonths: z.coerce.number().int().min(1).max(1200), method: blank(z.enum(['straight_line', 'declining'])), decliningRatePct: bdec,
    assetAccountId: blank(sid), accumulatedAccountId: blank(sid), expenseAccountId: blank(sid), offsetAccountCode: blank(z.string().max(12)), openingAccumulated: bdec }),
  'assets:depreciate': z.object({ period: ymd }),
  'assets:dispose': z.object({ assetId: sid, date: isoDate, proceeds: dec.optional(), proceedsAccountCode: z.string().regex(/^\d{1,12}$/).optional() }),
  'employees:create': z.object({ code, nameAr: name, nameEn: blank(z.string().max(200)), hireDate: isoDate, country: blank(country), isNational: z.boolean().optional(), basic: dec, housing: bdec, transport: bdec, other: bdec, isActive: z.boolean().optional() }),
  'employees:update': z.object({ id: sid, patch: z.object({ code: code.optional(), nameAr: name.optional(), nameEn: blank(z.string().max(200)), hireDate: isoDate.optional(), country: blank(country), isNational: z.boolean().optional(), basic: bdec, housing: bdec, transport: bdec, other: bdec, isActive: z.boolean().optional() }) }),
  'jobs:create': z.object({ contactId: sid, title: z.string().min(1).max(200), date: isoDate, dueDate: isoDate.optional(), timeItemId: sid.optional(), hourlyRate: dec.optional(), notes: opt(1000), lines: z.array(z.object({ itemId: sid.optional(), description: z.string().max(300).optional(), qty: dec, unitPrice: dec, discountPct: dec.optional(), vatPct: dec.optional() })).max(200).optional() }),
  'jobs:fromQuotation': z.object({ quotationId: z.string().min(1).max(64), date: isoDate, title: z.string().max(200).optional(), timeItemId: sid.optional(), hourlyRate: dec.optional() }),
  'jobs:addLine': z.object({ jobId: sid, itemId: sid.optional(), description: z.string().max(300).optional(), qty: dec, unitPrice: dec, discountPct: dec.optional(), vatPct: dec.optional() }),
  'jobs:setStatus': z.object({ id: sid, status: z.enum(['open', 'in_progress', 'completed', 'cancelled']) }),
  'jobs:logTime': z.object({ jobId: sid.optional(), retainerId: sid.optional(), date: isoDate, hours: dec, description: z.string().max(300).optional(), billable: z.boolean().optional() }),
  'jobs:invoice': z.object({ id: sid, date: isoDate, issue: z.boolean().optional() }),
  'retainers:create': z.object({ contactId: sid, name: z.string().min(1).max(120), feeItemId: sid, fee: dec, includedHours: dec.optional(), overageItemId: sid.optional(), overageRate: dec.optional(), startDate: isoDate, endDate: isoDate.optional() }),
  'retainers:setActive': z.object({ id: sid, active: z.boolean() }),
  'retainers:bill': z.object({ id: sid, period: z.string().regex(/^\d{4}-\d{2}$/), date: isoDate, issue: z.boolean().optional() }),
  'warehouse:configureItem': z.object({ itemId: sid, tracking: z.enum(['none', 'batch', 'serial']), trackExpiry: z.boolean().optional(), costMethod: z.enum(['avg', 'fifo']).optional() }),
  'warehouse:createBin': z.object({ warehouseId: sid, code: z.string().min(1).max(20), name: z.string().max(80).optional() }),
  'warehouse:putaway': z.object({ itemId: sid, warehouseId: sid, fromBinId: sid.optional(), toBinId: sid, qty: dec }),
  'warehouse:createGrn': z.object({ contactId: sid, warehouseId: sid, date: isoDate, reference: z.string().max(60).optional(), notes: opt(500), lines: z.array(z.object({ itemId: sid, qty: dec, unitCost: dec, lot: lotSchema.optional() })).min(1).max(300) }),
  'warehouse:grnAction': z.object({ id: sid, action: z.enum(['post', 'toInvoice']), date: isoDate.optional() }),
  'warehouse:createDn': z.object({ contactId: sid, warehouseId: sid, date: isoDate, reference: z.string().max(60).optional(), notes: opt(500), lines: z.array(z.object({ itemId: sid, qty: dec, unitPrice: dec.optional(), lot: lotSchema.optional() })).min(1).max(300) }),
  'warehouse:dnAction': z.object({ id: sid, action: z.enum(['post', 'toInvoice']), date: isoDate.optional() }),
  'warehouse:startStocktake': z.object({ warehouseId: sid, date: isoDate, itemIds: z.array(sid).max(5000).optional(), notes: opt(300) }),
  'warehouse:setCount': z.object({ id: sid, itemId: sid, counted: z.string().max(30).nullable() }),
  'warehouse:stocktakeAction': z.object({ id: sid, action: z.enum(['post', 'cancel']) }),
  'warehouse:sheetPdf': z.object({ id: sid, lang, blind: z.boolean().optional() }),
  'warehouse:dispatch': z.object({ fromWarehouseId: sid, toWarehouseId: sid, date: isoDate, notes: opt(300), lines: z.array(z.object({ itemId: sid, qty: dec })).min(1).max(300) }),
  'warehouse:receiveTransfer': z.object({ id: sid, date: isoDate, received: z.array(z.object({ itemId: sid, qty: dec })).max(300).optional() }),
  'pos:shifts': z.object({}), 'pos:lookupSale': z.object({ ref: z.string().min(1).max(64) }),
  'pos:openShift': z.object({ float: dec.optional(), notes: z.string().max(300).optional() }),
  'pos:closeShift': z.object({ shiftId: sid.optional(), counted: dec, date: isoDate, notes: z.string().max(300).optional() }),
  'pos:hold': z.object({ label: z.string().max(80).optional(), contactId: intId.optional(), lines: z.array(z.object({ itemId: sid, qty: dec, discountPct: dec.optional() })).min(1).max(200) }),
  'pos:resume': z.object({ id: sid }), 'pos:discardHold': z.object({ id: sid }),
  'pos:return': z.object({ invoiceId: z.string().min(1).max(64), lines: z.array(z.object({ itemId: sid, qty: dec })).min(1).max(200), method: z.enum(['cash', 'card', 'bank']), date: isoDate, reason: z.string().max(200).optional() }),
  'pos:shiftPdf': z.object({ shiftId: sid, lang }),
  'employees:eosbSignOff': z.object({ country: z.string().min(2).max(2), adviser: z.string().min(2).max(120), date: isoDate }),
  'employees:terminate': z.object({ id: sid, endDate: isoDate, reason: z.enum(['termination', 'resignation']) }),
  'payrollRules:set': z.object({ country, name: z.string().trim().min(1).max(100), appliesTo: z.enum(['national', 'expat', 'all']).optional(), base: z.enum(['basic', 'basic_housing', 'gross']).optional(), employeePct: dec, employerPct: dec, cap: dec.optional() }),
  'payrollRules:delete': idOnlyInt,
  'loans:issue': z.object({ employeeId: sid, amount: dec, installment: dec, date: isoDate, paidFromAccountCode: z.string().regex(/^\d{1,12}$/).optional() }),
  'payroll:create': z.object({ period: ymd }),
  'payroll:delete': idOnlyInt, 'payroll:post': idOnlyInt,
  'payroll:pay': z.object({ id: sid, date: isoDate, accountCode: z.string().regex(/^\d{1,12}$/).optional() }),
  'org:createBranch': z.object({ code, nameAr: name, nameEn: opt(200), kind: opt(30) }),
  'org:createTerminal': z.object({ branchId: ulid, code, name, kind: opt(30) }),
  'org:createCompany': z.object({ code, legalNameAr: name, baseCurrency: cur }),
  'sync:setMode': z.object({ mode: z.enum(['offline_only', 'local_lan_peer', 'optional_cloud']) }),
  'sync:tick': z.object({}), 'sync:backfill': z.object({}),
  'sync:exportBundle': z.object({ passphrase: z.string().min(8).max(200) }),
  'sync:importBundle': z.object({ passphrase: z.string().min(8).max(200) }),
  'sync:addPeer': z.object({ deviceId: z.string().min(8).max(64), name: z.string().min(1).max(100), kind: z.enum(['lan', 'file']).optional(), address: z.string().max(200).optional() }),
  'onboarding:skip': z.object({}),
  'security:enablePassphrase': z.object({ passphrase: z.string().min(10).max(200) }),
  'security:changePassphrase': z.object({ current: z.string().min(1).max(200), next: z.string().min(10).max(200) }),
  'security:disablePassphrase': z.object({}), 'security:recoveryCode': z.object({}),
  'license:remove': z.object({}),
  'windows:open': z.object({ kind: z.string().regex(/^[a-z]{3,20}$/) }),
  'pole:show': z.object({ lines: z.array(z.object({ name: z.string().max(80), qty: z.number().max(1e6), total: z.string().max(20) })).max(50).optional(), total: z.string().max(20).optional(), message: z.string().max(120).optional() }),
  'hardware:get': z.object({}), 'hardware:printers': z.object({}), 'hardware:posConfig': z.object({}), 'hardware:testPrint': z.object({}), 'hardware:testDrawer': z.object({}), 'drawer:open': z.object({}),
  'hardware:set': z.object({ config: hardwareConfig }),
  'receipt:print': z.object({ invoiceId: ulid, tenderedMinor: z.number().int().min(0).max(1e13).optional(), reprint: z.boolean().optional() }),
  'receipt:savePdf': z.object({ invoiceId: ulid, reprint: z.boolean().optional() }),
  'items:byBarcode': z.object({ code: z.string().trim().min(1).max(64) }),
  'import:start': z.object({ kind: z.enum(['accounts', 'contacts', 'items', 'openingBalances']) }),
  'import:preview': z.object({ id: z.string().uuid(), mapping: z.record(z.string().max(40), z.number().int().min(0).max(500).nullable()), options: z.object({
    skipInvalid: z.boolean().optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), offsetAccountCode: z.string().max(20).optional(), allowSecondOpening: z.boolean().optional() }).optional() }),
  'import:commit': z.object({ id: z.string().uuid(), mapping: z.record(z.string().max(40), z.number().int().min(0).max(500).nullable()), options: z.object({
    skipInvalid: z.boolean().optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), offsetAccountCode: z.string().max(20).optional(), allowSecondOpening: z.boolean().optional() }).optional() }),
  'import:close': z.object({ id: z.string().uuid() }),
  'import:template': z.object({ kind: z.enum(['accounts', 'contacts', 'items', 'openingBalances']), lang: z.enum(['ar', 'en']).optional() }),
  'import:fields': z.object({ kind: z.enum(['accounts', 'contacts', 'items', 'openingBalances']) }),
  'update:status': z.object({}), 'update:pick': z.object({}),
  'update:inspect': z.object({ path: z.string().min(1).max(1024) }),
  'update:apply': z.object({ path: z.string().min(1).max(1024) }),
  'backup:run': z.object({ password: z.string().max(200).optional() }),
  'backup:pick': z.object({}), 'backup:status': z.object({}),
  'backup:inspect': z.object({ path: z.string().min(1).max(1024), password: z.string().max(200).optional(), recoveryCode: z.string().max(60).optional(), passphrase: z.string().max(200).optional() }),
  'backup:restore': z.object({ path: z.string().min(1).max(1024), password: z.string().max(200).optional(), recoveryCode: z.string().max(60).optional(), passphrase: z.string().max(200).optional() }),
  'restaurant:sendToKitchen': z.object({ tableLabel: opt(40), orderRef: opt(60), station: opt(40), lines: z.array(z.object({ name: z.string().min(1).max(120), qty: z.number().int().min(1).max(999), note: opt(200) })).min(1).max(100) }),
  'kds:setStatus': z.object({ id: ulid, status: z.enum(['preparing', 'ready', 'served', 'cancelled']) })
} as const;

export const SCHEMAS = {
  ...WRITE_SCHEMAS,
  'license:import': licenseImport,
  'users:setPin': setPin,
  'ui:setMode': uiMode,
  'plugins:setEnabled': pluginToggle,
  'onboarding:complete': onboardingComplete,
  'export:payslipPdf': z.object({ lang, slipId: sid.optional(), runId: sid.optional() }).refine((v) => (v.slipId == null) !== (v.runId == null), 'give slipId or runId'),
  'export:invoicePdf': exportInvoice, 'export:reportPdf': exportReport, 'export:reportXlsx': exportReport,
  'journal:createDraft': journalCreate, 'journal:updateDraft': journalUpdate, 'journal:deleteDraft': idOnly, 'journal:post': idOnly, 'journal:reverse': journalReverse,
  'invoices:createDraft': invoiceCreate, 'invoices:updateDraft': invoiceUpdate, 'payments:record': paymentRecord, 'pos:checkout': posCheckout,
  'contacts:create': contactCreate, 'items:create': itemCreate, 'settings:set': settingsSet
} as const;
