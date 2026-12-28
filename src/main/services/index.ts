import path from 'node:path';
import type { DB } from '../db';
import { AuditService } from './audit.service';
import { SettingsService } from './settings.service';
import { JournalService } from './journal.service';
import { AccountsService } from './accounts.service';
import { PeriodsService } from './periods.service';
import { RecurringService } from './recurring.service';
import { FxService } from './fx.service';
import { ContactsService } from './contacts.service';
import { ImportService } from './import.service';
import { PricingService } from './pricing.service';
import { RecurringInvoicesService } from './recurring-invoices.service';
import { InventoryService } from './inventory.service';
import { InvoicesService } from './invoices.service';
import { PaymentsService } from './payments.service';
import { DocumentsService } from './documents.service';
import { UpdateService } from './update.service';
import { VENDOR_PUBLIC_KEY } from '../license/vendorKey';
import { HardwareService } from './hardware.service';
import { PosService } from './pos.service';
import { StoreService } from './store.service';
import { ServiceJobsService } from './service-jobs.service';
import { WarehouseService } from './warehouse.service';
import { ReportsService } from './reports.service';
import { AssetsService } from './assets.service';
import { PayrollService } from './payroll.service';
import { AuthService } from './auth.service';
import { BackupService } from './backup.service';
import { SyncService } from './sync.service';
import { PluginRuntime } from '../plugins/runtime';
import { LicenseService, type LicenseOptions } from '../license/service';
import { OrgService } from './org.service';
import { ExportService } from './export.service';
import { OnboardingService } from './onboarding.service';

export function createServices(db: DB, opts: { appRoot?: string; dek?: Buffer; deviceId?: string; cloud?: ConstructorParameters<typeof SyncService>[1]['cloud']; isOnline?: () => boolean; peerSecret?: (id: string) => string | null; license?: LicenseOptions; appVersion?: string; updateKey?: string } = {}) {
  const audit = new AuditService(db);
  const settings = new SettingsService(db);
  // business-type plugins: schema + roles + channels appear only while a plugin is enabled (core works with none)
  const license = new LicenseService(db, audit, opts.license);
  const backupSvc = new BackupService(db, audit, opts.dek, settings);
  license.status();                              // starts the trial clock at the first run of a database, whenever anybody first looks
  const plugins = new PluginRuntime(db, audit, settings, path.join(opts.appRoot ?? process.cwd(), 'migrations'), { isLicensed: (f) => license.allows(f), canUse: (f) => license.canUse(f) });
  plugins.init();
  const journal = new JournalService(db, audit, settings);
  const contacts = new ContactsService(db, settings, audit);
  const inventory = new InventoryService(db, journal, settings, audit);
  const pricing = new PricingService(db, settings, audit);
  const invoices = new InvoicesService(db, journal, inventory, settings, contacts, audit, pricing);
  const payments = new PaymentsService(db, journal, settings, contacts, audit);
  const accounts = new AccountsService(db, audit);
  const pos = new PosService(db, settings, invoices, payments);
  const documents = new DocumentsService(db, settings, contacts, invoices, audit, pricing);
  return {
    audit, settings, journal, contacts, inventory, invoices, payments,
    accounts,
    periods: new PeriodsService(db, journal, settings, audit),
    recurring: new RecurringService(db, journal, audit),
    fx: new FxService(db, journal, settings, audit),
    documents,
    pos,
    serviceJobs: new ServiceJobsService(db, settings, audit, invoices, documents),
    warehouse: new WarehouseService(db, settings, audit, journal, inventory, invoices),
    store: new StoreService(db, settings, audit, journal, invoices, pos),
    updates: new UpdateService(settings, backupSvc, audit, { version: opts.appVersion ?? '0.0.0', publicKey: opts.updateKey ?? VENDOR_PUBLIC_KEY }),
    hardware: new HardwareService(db, settings, invoices, contacts, inventory),
    pricing,
    recurringInvoices: new RecurringInvoicesService(db, invoices, audit),
    imports: new ImportService(db, audit, settings, accounts, contacts, inventory, journal),
    reports: new ReportsService(db, settings),
    onboarding: new OnboardingService(db, settings, accounts, journal, audit, plugins),
    exports: new ExportService(db, settings, invoices, new ReportsService(db, settings), contacts, opts.appRoot ?? process.cwd()),
    assets: new AssetsService(db, journal, settings, audit),
    payroll: new PayrollService(db, journal, settings, audit),
    auth: new AuthService(db, audit, undefined, () => plugins.roles(), () => plugins.pinRoles()),
    backup: backupSvc,
    plugins,
    license,
    org: new OrgService(db, audit, settings),
    sync: new SyncService(db, { deviceId: opts.deviceId ?? 'local', cloud: opts.cloud, isOnline: opts.isOnline, peerSecret: opts.peerSecret, extraResetTables: () => plugins.enrollResetTables() })
  };
}
export type Services = ReturnType<typeof createServices>;
