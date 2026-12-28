-- 005_assets_payroll.sql — fixed assets, payroll/HR, budgets, recurring entries.

CREATE TABLE fixed_assets (
  id                    INTEGER PRIMARY KEY,
  code                  TEXT NOT NULL UNIQUE,
  name_ar               TEXT NOT NULL,
  name_en               TEXT,
  acquisition_date      TEXT NOT NULL,
  cost_minor            INTEGER NOT NULL CHECK (cost_minor > 0),
  salvage_minor         INTEGER NOT NULL DEFAULT 0 CHECK (salvage_minor >= 0),
  life_months           INTEGER NOT NULL CHECK (life_months > 0),
  method                TEXT NOT NULL DEFAULT 'straight_line' CHECK (method IN ('straight_line','declining')),
  declining_rate_bp     INTEGER NOT NULL DEFAULT 0 CHECK (declining_rate_bp BETWEEN 0 AND 10000),
  asset_account_id      INTEGER NOT NULL REFERENCES accounts(id),
  accumulated_account_id INTEGER NOT NULL REFERENCES accounts(id),
  expense_account_id    INTEGER NOT NULL REFERENCES accounts(id),
  accumulated_minor     INTEGER NOT NULL DEFAULT 0 CHECK (accumulated_minor >= 0),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disposed')),
  disposed_date         TEXT,
  acquisition_entry_id  INTEGER REFERENCES journal_entries(id),
  disposal_entry_id     INTEGER REFERENCES journal_entries(id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (salvage_minor < cost_minor),
  CHECK (accumulated_minor <= cost_minor - salvage_minor)       -- can never over-depreciate
);
CREATE TABLE depreciation_entries (
  id               INTEGER PRIMARY KEY,
  asset_id         INTEGER NOT NULL REFERENCES fixed_assets(id),
  period           TEXT NOT NULL,                                -- yyyy-mm
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  journal_entry_id INTEGER NOT NULL REFERENCES journal_entries(id),
  UNIQUE (asset_id, period)
);

CREATE TABLE employees (
  id               INTEGER PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE,
  name_ar          TEXT NOT NULL,
  name_en          TEXT,
  hire_date        TEXT NOT NULL,
  termination_date TEXT,
  country          TEXT NOT NULL DEFAULT 'SA',
  is_national      INTEGER NOT NULL DEFAULT 0 CHECK (is_national IN (0,1)),
  basic_minor      INTEGER NOT NULL CHECK (basic_minor >= 0),
  housing_minor    INTEGER NOT NULL DEFAULT 0 CHECK (housing_minor >= 0),
  transport_minor  INTEGER NOT NULL DEFAULT 0 CHECK (transport_minor >= 0),
  other_minor      INTEGER NOT NULL DEFAULT 0 CHECK (other_minor >= 0),
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);

-- Social-insurance / tax rules are DATA, not code. No rows are seeded on purpose:
-- statutory rates change; the company must enter the current ones for its country.
CREATE TABLE payroll_rules (
  id          INTEGER PRIMARY KEY,
  country     TEXT NOT NULL,
  name        TEXT NOT NULL,
  applies_to  TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('national','expat','all')),
  base        TEXT NOT NULL DEFAULT 'basic' CHECK (base IN ('basic','basic_housing','gross')),
  employee_bp INTEGER NOT NULL DEFAULT 0 CHECK (employee_bp BETWEEN 0 AND 10000),
  employer_bp INTEGER NOT NULL DEFAULT 0 CHECK (employer_bp BETWEEN 0 AND 10000),
  cap_minor   INTEGER NOT NULL DEFAULT 0 CHECK (cap_minor >= 0),   -- 0 = no cap on the contribution base
  UNIQUE (country, name)
);

CREATE TABLE employee_loans (
  id                 INTEGER PRIMARY KEY,
  employee_id        INTEGER NOT NULL REFERENCES employees(id),
  issued_date        TEXT NOT NULL,
  principal_minor    INTEGER NOT NULL CHECK (principal_minor > 0),
  installment_minor  INTEGER NOT NULL CHECK (installment_minor > 0),
  balance_minor      INTEGER NOT NULL CHECK (balance_minor >= 0),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  journal_entry_id   INTEGER REFERENCES journal_entries(id)
);

CREATE TABLE payroll_runs (
  id                 INTEGER PRIMARY KEY,
  period             TEXT NOT NULL UNIQUE,                       -- yyyy-mm
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','paid')),
  journal_entry_id   INTEGER REFERENCES journal_entries(id),
  payment_entry_id   INTEGER REFERENCES journal_entries(id),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE payslips (
  id                         INTEGER PRIMARY KEY,
  run_id                     INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id                INTEGER NOT NULL REFERENCES employees(id),
  basic_minor                INTEGER NOT NULL CHECK (basic_minor >= 0),
  allowances_minor           INTEGER NOT NULL CHECK (allowances_minor >= 0),
  gross_minor                INTEGER NOT NULL,
  employee_insurance_minor   INTEGER NOT NULL DEFAULT 0 CHECK (employee_insurance_minor >= 0),
  employer_insurance_minor   INTEGER NOT NULL DEFAULT 0 CHECK (employer_insurance_minor >= 0),
  loan_deduction_minor       INTEGER NOT NULL DEFAULT 0 CHECK (loan_deduction_minor >= 0),
  other_deduction_minor      INTEGER NOT NULL DEFAULT 0 CHECK (other_deduction_minor >= 0),
  net_minor                  INTEGER NOT NULL CHECK (net_minor >= 0),
  UNIQUE (run_id, employee_id),
  CHECK (gross_minor = basic_minor + allowances_minor),
  CHECK (net_minor = gross_minor - employee_insurance_minor - loan_deduction_minor - other_deduction_minor)
);
CREATE TRIGGER trg_payslip_frozen BEFORE UPDATE ON payslips
WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payslips of a posted run cannot be changed'); END;
CREATE TRIGGER trg_payslip_no_delete BEFORE DELETE ON payslips
WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payslips of a posted run cannot be deleted'); END;

CREATE TABLE budgets (
  id             INTEGER PRIMARY KEY,
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  account_id     INTEGER NOT NULL REFERENCES accounts(id),
  month          INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  amount_minor   INTEGER NOT NULL,                                -- in the account's natural direction
  UNIQUE (fiscal_year_id, account_id, month)
);

CREATE TABLE recurring_templates (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  frequency     TEXT NOT NULL CHECK (frequency IN ('monthly','quarterly','yearly')),
  next_date     TEXT NOT NULL,
  end_date      TEXT,
  auto_reverse  INTEGER NOT NULL DEFAULT 0 CHECK (auto_reverse IN (0,1)),
  description   TEXT NOT NULL DEFAULT '',
  lines_json    TEXT NOT NULL,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  last_run_date TEXT
);
