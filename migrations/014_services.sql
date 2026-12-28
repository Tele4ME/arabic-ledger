-- Service provider: jobs (from a quotation or directly), time entries, retainers billed per period.
CREATE TABLE service_jobs (
  id               INTEGER PRIMARY KEY,
  company_id       TEXT NOT NULL DEFAULT (current_company()),
  number           TEXT NOT NULL,
  contact_id       INTEGER NOT NULL REFERENCES contacts(id),
  title            TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','invoiced','cancelled')),
  quotation_id     TEXT,
  opened_date      TEXT NOT NULL,
  due_date         TEXT,
  time_item_id     INTEGER REFERENCES items(id),          -- service item used for the "hours" invoice line
  hourly_rate_minor INTEGER NOT NULL DEFAULT 0 CHECK (hourly_rate_minor >= 0),
  invoice_id       TEXT,
  notes            TEXT NOT NULL DEFAULT '',
  created_by       TEXT NOT NULL DEFAULT 'system',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, number)
);
CREATE TABLE service_job_lines (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES service_jobs(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
  item_id INTEGER REFERENCES items(id), description TEXT NOT NULL DEFAULT '',
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000), vat_bp INTEGER NOT NULL DEFAULT 0 CHECK (vat_bp BETWEEN 0 AND 10000),
  UNIQUE (job_id, line_no)
);
CREATE TABLE retainers (
  id INTEGER PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT (current_company()),
  number TEXT NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id), name TEXT NOT NULL,
  fee_item_id INTEGER NOT NULL REFERENCES items(id), fee_minor INTEGER NOT NULL CHECK (fee_minor >= 0),
  included_hours_milli INTEGER NOT NULL DEFAULT 0 CHECK (included_hours_milli >= 0),
  overage_item_id INTEGER REFERENCES items(id), overage_rate_minor INTEGER NOT NULL DEFAULT 0 CHECK (overage_rate_minor >= 0),
  start_date TEXT NOT NULL, end_date TEXT, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, number)
);
CREATE TABLE retainer_bills (
  id INTEGER PRIMARY KEY, retainer_id INTEGER NOT NULL REFERENCES retainers(id), period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  invoice_id TEXT NOT NULL, hours_milli INTEGER NOT NULL, overage_hours_milli INTEGER NOT NULL, amount_minor INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (retainer_id, period)
);
CREATE TABLE time_entries (
  id INTEGER PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT (current_company()),
  job_id INTEGER REFERENCES service_jobs(id), retainer_id INTEGER REFERENCES retainers(id),
  work_date TEXT NOT NULL, hours_milli INTEGER NOT NULL CHECK (hours_milli > 0 AND hours_milli <= 24000),
  who TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', is_billable INTEGER NOT NULL DEFAULT 1 CHECK (is_billable IN (0,1)),
  billed_invoice_id TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((job_id IS NULL) <> (retainer_id IS NULL))
);
CREATE INDEX ix_time_job ON time_entries(job_id); CREATE INDEX ix_time_ret ON time_entries(retainer_id, work_date);
CREATE TRIGGER trg_time_billed_frozen BEFORE UPDATE OF hours_milli, work_date, job_id, retainer_id ON time_entries WHEN OLD.billed_invoice_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a billed time entry cannot be changed'); END;
CREATE TRIGGER trg_time_billed_nodelete BEFORE DELETE ON time_entries WHEN OLD.billed_invoice_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a billed time entry cannot be deleted'); END;
