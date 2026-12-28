-- 012 — steps 0.13 / 0.14: cost centers on invoice lines, VAT categories, price lists, recurring invoices.

-- Cost-center slicing needs the tag on the commercial documents too (journal_lines already has it).
ALTER TABLE invoice_lines ADD COLUMN cost_center_id INTEGER REFERENCES cost_centers(id);

-- VAT category: standard = taxed at vat_bp; zero = zero-rated (taxable supply at 0 %, input VAT recoverable); exempt = exempt supply; out_of_scope.
ALTER TABLE invoice_lines ADD COLUMN vat_category TEXT NOT NULL DEFAULT 'standard' CHECK (vat_category IN ('standard','zero','exempt','out_of_scope'));
ALTER TABLE items         ADD COLUMN vat_category TEXT NOT NULL DEFAULT 'standard' CHECK (vat_category IN ('standard','zero','exempt','out_of_scope'));

CREATE TABLE price_lists (
  id        INTEGER PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,
  name_ar   TEXT NOT NULL,
  name_en   TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);
-- One price per item per quantity tier: the tier with the largest min_qty_milli not above the ordered quantity applies.
CREATE TABLE price_list_items (
  price_list_id INTEGER NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
  item_id       INTEGER NOT NULL REFERENCES items(id),
  min_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (min_qty_milli >= 0),
  price_minor   INTEGER NOT NULL CHECK (price_minor >= 0),
  PRIMARY KEY (price_list_id, item_id, min_qty_milli)
);
ALTER TABLE contacts ADD COLUMN price_list_id INTEGER REFERENCES price_lists(id);

-- Recurring invoices (subscriptions, rent, retainers). lines_json holds InvoiceLineInput[] exactly as the user typed them.
CREATE TABLE recurring_invoices (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('sales','purchase')),
  contact_id   INTEGER NOT NULL REFERENCES contacts(id),
  frequency    TEXT NOT NULL CHECK (frequency IN ('weekly','monthly','quarterly','yearly')),
  start_date   TEXT NOT NULL,                -- the day of month of the first occurrence is kept (31 Jan → 28 Feb → 31 Mar)
  next_date    TEXT NOT NULL,
  end_date     TEXT,
  auto_issue   INTEGER NOT NULL DEFAULT 0 CHECK (auto_issue IN (0,1)),
  notes        TEXT NOT NULL DEFAULT '',
  lines_json   TEXT NOT NULL,
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  last_run_date TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE recurring_invoice_runs (
  id INTEGER PRIMARY KEY,
  recurring_id INTEGER NOT NULL REFERENCES recurring_invoices(id) ON DELETE CASCADE,
  run_date TEXT NOT NULL,
  invoice_id TEXT,
  error TEXT,
  UNIQUE (recurring_id, run_date)          -- an occurrence can never be generated twice
);

ALTER TABLE commercial_document_lines ADD COLUMN vat_category TEXT NOT NULL DEFAULT 'standard' CHECK (vat_category IN ('standard','zero','exempt','out_of_scope'));
ALTER TABLE commercial_document_lines ADD COLUMN cost_center_id INTEGER REFERENCES cost_centers(id);
