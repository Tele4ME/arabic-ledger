-- Store (retail) module: shifts with drawer reconciliation, tenders per shift, held sales, refunds of returned goods.
CREATE TABLE store_shifts (
  id                  INTEGER PRIMARY KEY,
  company_id          TEXT NOT NULL DEFAULT (current_company()),
  branch_id           TEXT NOT NULL DEFAULT (current_branch()),
  terminal_key        TEXT NOT NULL,                 -- the terminal id, '-' for a single-terminal install
  cashier             TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  opened_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  opening_float_minor INTEGER NOT NULL CHECK (opening_float_minor >= 0),
  closed_at           TEXT,
  closed_by           TEXT,
  expected_cash_minor INTEGER,
  counted_cash_minor  INTEGER,
  variance_minor      INTEGER,                       -- counted − expected (negative = short)
  journal_entry_id    TEXT,
  notes               TEXT NOT NULL DEFAULT ''
);
-- one drawer, one open shift
CREATE UNIQUE INDEX uq_store_one_open_shift ON store_shifts(company_id, branch_id, terminal_key) WHERE status = 'open';

CREATE TABLE store_tenders (
  id           INTEGER PRIMARY KEY,
  shift_id     INTEGER NOT NULL REFERENCES store_shifts(id),
  kind         TEXT NOT NULL CHECK (kind IN ('sale','refund')),
  method       TEXT NOT NULL CHECK (method IN ('cash','card','bank')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  invoice_id   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_store_tenders_shift ON store_tenders(shift_id);

CREATE TABLE store_held_sales (
  id           INTEGER PRIMARY KEY,
  company_id   TEXT NOT NULL DEFAULT (current_company()),
  branch_id    TEXT NOT NULL DEFAULT (current_branch()),
  terminal_key TEXT NOT NULL,
  cashier      TEXT NOT NULL,
  label        TEXT NOT NULL DEFAULT '',
  contact_id   INTEGER,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Money handed back to a customer for a returned sale (the credit note itself is an ordinary sales_return invoice).
CREATE TABLE store_refunds (
  id                INTEGER PRIMARY KEY,
  company_id        TEXT NOT NULL DEFAULT (current_company()),
  branch_id         TEXT NOT NULL DEFAULT (current_branch()),
  number            TEXT NOT NULL,
  return_invoice_id TEXT NOT NULL,
  contact_id        INTEGER NOT NULL REFERENCES contacts(id),
  method            TEXT NOT NULL CHECK (method IN ('cash','card','bank')),
  amount_minor      INTEGER NOT NULL CHECK (amount_minor > 0),
  refund_date       TEXT NOT NULL,
  journal_entry_id  TEXT,
  shift_id          INTEGER REFERENCES store_shifts(id),
  reason            TEXT NOT NULL DEFAULT '',
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, number)
);
CREATE INDEX ix_store_refunds_contact ON store_refunds(contact_id);
