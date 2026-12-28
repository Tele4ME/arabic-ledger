-- 001_core.sql — General ledger core.
-- RULES: money is INTEGER minor units (fils/halalas/cents), never REAL.
--        Double-entry invariants live HERE (triggers), not only in the UI/service layer.

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings(key, value) VALUES ('base_currency', 'SAR'), ('locale', 'ar');

CREATE TABLE currencies (
  code        TEXT PRIMARY KEY,
  name_ar     TEXT NOT NULL,
  name_en     TEXT NOT NULL,
  minor_units INTEGER NOT NULL DEFAULT 2 CHECK (minor_units BETWEEN 0 AND 4)
);

-- rate_e8 = units of base currency per 1 unit of `currency`, scaled by 1e8
CREATE TABLE exchange_rates (
  id        INTEGER PRIMARY KEY,
  currency  TEXT NOT NULL REFERENCES currencies(code),
  rate_date TEXT NOT NULL,
  rate_e8   INTEGER NOT NULL CHECK (rate_e8 > 0),
  UNIQUE (currency, rate_date)
);

CREATE TABLE fiscal_years (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  start_date TEXT NOT NULL,                     -- ISO yyyy-mm-dd
  end_date   TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  CHECK (end_date > start_date)
);

CREATE TABLE accounts (
  id          INTEGER PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,
  name_ar     TEXT NOT NULL,
  name_en     TEXT,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  parent_id   INTEGER REFERENCES accounts(id),
  is_postable INTEGER NOT NULL DEFAULT 1 CHECK (is_postable IN (0, 1)),  -- 0 = group/header account
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_accounts_parent ON accounts(parent_id);

CREATE TABLE cost_centers (
  id        INTEGER PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,
  name_ar   TEXT NOT NULL,
  name_en   TEXT,
  parent_id INTEGER REFERENCES cost_centers(id)
);

CREATE TABLE sequences (
  name       TEXT PRIMARY KEY,
  next_value INTEGER NOT NULL DEFAULT 1
);
INSERT INTO sequences(name) VALUES ('journal_entry');

CREATE TABLE journal_entries (
  id             INTEGER PRIMARY KEY,
  entry_no       TEXT NOT NULL UNIQUE,
  entry_date     TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  source_type    TEXT,                           -- 'manual' | 'sales_invoice' | 'payroll' ...
  source_id      INTEGER,
  reversal_of_id INTEGER REFERENCES journal_entries(id),
  created_by     TEXT NOT NULL DEFAULT 'system',
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_at      TEXT
);
CREATE INDEX idx_entries_date ON journal_entries(entry_date);
CREATE INDEX idx_entries_fy   ON journal_entries(fiscal_year_id, status);

-- debit/credit are in BASE currency (used for balancing).
-- orig_* keep the transaction-currency amount for multi-currency display + revaluation.
CREATE TABLE journal_lines (
  id                INTEGER PRIMARY KEY,
  entry_id          INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no           INTEGER NOT NULL,
  account_id        INTEGER NOT NULL REFERENCES accounts(id),
  cost_center_id    INTEGER REFERENCES cost_centers(id),
  debit_minor       INTEGER NOT NULL DEFAULT 0 CHECK (debit_minor  >= 0),
  credit_minor      INTEGER NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  orig_currency     TEXT REFERENCES currencies(code),
  orig_amount_minor INTEGER,
  fx_rate_e8        INTEGER,
  memo              TEXT NOT NULL DEFAULT '',
  UNIQUE (entry_id, line_no),
  CHECK ((debit_minor > 0 AND credit_minor = 0) OR (debit_minor = 0 AND credit_minor > 0))
);
CREATE INDEX idx_lines_account ON journal_lines(account_id);

-- ───────────── Double-entry & immutability triggers ─────────────

CREATE TRIGGER trg_lines_ins_draft_only BEFORE INSERT ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = NEW.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot add lines to a posted entry'); END;

CREATE TRIGGER trg_lines_upd_draft_only BEFORE UPDATE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of a posted entry'); END;

CREATE TRIGGER trg_lines_del_draft_only BEFORE DELETE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot delete lines of a posted entry'); END;

CREATE TRIGGER trg_lines_ins_account_ok BEFORE INSERT ON journal_lines
WHEN (SELECT is_postable = 0 OR is_active = 0 FROM accounts WHERE id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_ACCOUNT_NOT_POSTABLE: account is a group or inactive'); END;

CREATE TRIGGER trg_lines_upd_account_ok BEFORE UPDATE OF account_id ON journal_lines
WHEN (SELECT is_postable = 0 OR is_active = 0 FROM accounts WHERE id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_ACCOUNT_NOT_POSTABLE: account is a group or inactive'); END;

-- Posting gate: balanced, >= 2 lines, open fiscal year, date inside the year.
CREATE TRIGGER trg_entry_post_gate BEFORE UPDATE OF status ON journal_entries
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_TOO_FEW_LINES: entry needs at least two lines')
   WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.id) < 2;
  SELECT RAISE(ABORT, 'LEDGER_UNBALANCED: total debits must equal total credits')
   WHERE (SELECT COALESCE(SUM(debit_minor), 0) - COALESCE(SUM(credit_minor), 0)
            FROM journal_lines WHERE entry_id = NEW.id) <> 0;
  SELECT RAISE(ABORT, 'LEDGER_PERIOD_CLOSED: fiscal year is closed')
   WHERE (SELECT status FROM fiscal_years WHERE id = NEW.fiscal_year_id) <> 'open';
  SELECT RAISE(ABORT, 'LEDGER_DATE_OUT_OF_YEAR: entry date is outside its fiscal year')
   WHERE NEW.entry_date NOT BETWEEN
         (SELECT start_date FROM fiscal_years WHERE id = NEW.fiscal_year_id) AND
         (SELECT end_date   FROM fiscal_years WHERE id = NEW.fiscal_year_id);
END;

CREATE TRIGGER trg_entry_posted_no_update BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: posted entries cannot be changed — reverse them instead'); END;

CREATE TRIGGER trg_entry_posted_no_delete BEFORE DELETE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: posted entries cannot be deleted'); END;

-- ───────────── Tamper-evident audit log (hash chain computed in AuditService) ─────────────

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY,
  ts          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  payload     TEXT NOT NULL,          -- JSON string
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL UNIQUE
);
CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

-- ───────────── Sync operation log (consumed by the future SyncEngine) ─────────────

CREATE TABLE oplog (
  op_id     TEXT PRIMARY KEY,         -- uuid
  device_id TEXT NOT NULL,
  lamport   INTEGER NOT NULL,
  tbl       TEXT NOT NULL,
  row_id    TEXT NOT NULL,
  op        TEXT NOT NULL CHECK (op IN ('insert','update','delete')),
  payload   TEXT NOT NULL,
  synced    INTEGER NOT NULL DEFAULT 0 CHECK (synced IN (0, 1))
);
CREATE INDEX idx_oplog_unsynced ON oplog(synced, lamport);
