-- 004_commercial.sql — contacts, items, inventory, invoices, payments, quotations/orders.
-- Quantities are INTEGER thousandths (qty_milli). Money is INTEGER minor units. Rates/percentages in basis points.

CREATE TABLE contacts (
  id                 INTEGER PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('customer','supplier','both')),
  code               TEXT NOT NULL UNIQUE,
  name_ar            TEXT NOT NULL,
  name_en            TEXT,
  vat_number         TEXT,
  phone              TEXT,
  email              TEXT,
  address            TEXT,
  credit_limit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_minor >= 0),   -- 0 = unlimited
  payment_terms_days INTEGER NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO contacts(kind, code, name_ar, name_en) VALUES ('customer','CASH','عميل نقدي','Walk-in customer');

CREATE TABLE warehouses (
  id        INTEGER PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,
  name_ar   TEXT NOT NULL,
  name_en   TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);
INSERT INTO warehouses(code, name_ar, name_en) VALUES ('MAIN','المستودع الرئيسي','Main warehouse');

CREATE TABLE items (
  id                 INTEGER PRIMARY KEY,
  sku                TEXT NOT NULL UNIQUE,
  barcode            TEXT UNIQUE,
  name_ar            TEXT NOT NULL,
  name_en            TEXT,
  unit               TEXT NOT NULL DEFAULT 'pcs',
  is_stock           INTEGER NOT NULL DEFAULT 1 CHECK (is_stock IN (0,1)),
  sale_price_minor   INTEGER NOT NULL DEFAULT 0 CHECK (sale_price_minor >= 0),
  vat_bp             INTEGER NOT NULL DEFAULT 1500 CHECK (vat_bp BETWEEN 0 AND 10000),
  revenue_account_id INTEGER REFERENCES accounts(id),
  expense_account_id INTEGER REFERENCES accounts(id),
  reorder_point_milli INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point_milli >= 0),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Weighted-average valuation lives at item level; quantities per warehouse in stock_levels.
CREATE TABLE item_stock (
  item_id     INTEGER PRIMARY KEY REFERENCES items(id),
  qty_milli   INTEGER NOT NULL DEFAULT 0 CHECK (qty_milli >= 0),
  value_minor INTEGER NOT NULL DEFAULT 0 CHECK (value_minor >= 0),
  CHECK (qty_milli > 0 OR value_minor = 0)
);
CREATE TABLE stock_levels (
  item_id      INTEGER NOT NULL REFERENCES items(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  qty_milli    INTEGER NOT NULL DEFAULT 0 CHECK (qty_milli >= 0),
  PRIMARY KEY (item_id, warehouse_id)
);
CREATE TABLE stock_moves (
  id           INTEGER PRIMARY KEY,
  item_id      INTEGER NOT NULL REFERENCES items(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  move_date    TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('purchase','sale','sale_return','purchase_return','transfer_in','transfer_out','adjustment','reversal')),
  qty_milli    INTEGER NOT NULL CHECK (qty_milli <> 0),   -- signed: + in, - out
  value_minor  INTEGER NOT NULL,                          -- signed like qty
  source_type  TEXT,
  source_id    INTEGER,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_moves_item ON stock_moves(item_id, move_date);
CREATE INDEX idx_moves_source ON stock_moves(source_type, source_id);
CREATE TRIGGER trg_moves_no_update BEFORE UPDATE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;
CREATE TRIGGER trg_moves_no_delete BEFORE DELETE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;

-- ───────────── Invoices (sales / purchase / credit & debit notes) ─────────────
CREATE TABLE invoices (
  id                 INTEGER PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('sales','purchase','sales_return','purchase_return')),
  number             TEXT NOT NULL UNIQUE,
  contact_id         INTEGER NOT NULL REFERENCES contacts(id),
  issue_date         TEXT NOT NULL,
  due_date           TEXT,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','void')),
  currency           TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_e8         INTEGER NOT NULL DEFAULT 100000000 CHECK (fx_rate_e8 > 0),
  subtotal_minor     INTEGER NOT NULL DEFAULT 0,      -- document currency
  vat_minor          INTEGER NOT NULL DEFAULT 0,
  total_minor        INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  base_subtotal_minor INTEGER,                         -- base currency, set at issue
  base_vat_minor     INTEGER,
  base_total_minor   INTEGER,
  related_invoice_id INTEGER REFERENCES invoices(id),
  journal_entry_id   INTEGER REFERENCES journal_entries(id),
  qr_base64          TEXT,
  notes              TEXT NOT NULL DEFAULT '',
  created_by         TEXT NOT NULL DEFAULT 'system',
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  issued_at          TEXT
);
CREATE INDEX idx_invoices_contact ON invoices(contact_id, status);
CREATE INDEX idx_invoices_date ON invoices(issue_date);

CREATE TABLE invoice_lines (
  id               INTEGER PRIMARY KEY,
  invoice_id       INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_no          INTEGER NOT NULL,
  item_id          INTEGER REFERENCES items(id),
  description      TEXT NOT NULL,
  qty_milli        INTEGER NOT NULL CHECK (qty_milli > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  discount_bp      INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  vat_bp           INTEGER NOT NULL DEFAULT 1500 CHECK (vat_bp BETWEEN 0 AND 10000),
  net_minor        INTEGER NOT NULL,
  vat_minor        INTEGER NOT NULL,
  total_minor      INTEGER NOT NULL,
  account_id       INTEGER REFERENCES accounts(id),
  warehouse_id     INTEGER REFERENCES warehouses(id),
  unit_cost_minor  INTEGER,                              -- base-currency unit cost recorded at issue (stock items)
  UNIQUE (invoice_id, line_no)
);

CREATE TRIGGER trg_inv_frozen BEFORE UPDATE ON invoices
WHEN OLD.status <> 'draft' AND (OLD.status = 'void' OR NEW.total_minor <> OLD.total_minor OR NEW.subtotal_minor <> OLD.subtotal_minor
  OR NEW.vat_minor <> OLD.vat_minor OR NEW.contact_id <> OLD.contact_id OR NEW.issue_date <> OLD.issue_date
  OR NEW.kind <> OLD.kind OR NEW.number <> OLD.number OR NEW.currency <> OLD.currency OR NEW.fx_rate_e8 <> OLD.fx_rate_e8)
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: issued invoices cannot be changed — void or credit them'); END;
CREATE TRIGGER trg_inv_no_delete BEFORE DELETE ON invoices WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: issued invoices cannot be deleted'); END;
CREATE TRIGGER trg_invl_ins BEFORE INSERT ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = NEW.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot add lines to an issued invoice'); END;
CREATE TRIGGER trg_invl_upd BEFORE UPDATE ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = OLD.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of an issued invoice'); END;
CREATE TRIGGER trg_invl_del BEFORE DELETE ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = OLD.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot delete lines of an issued invoice'); END;

-- ───────────── Payments / receipts ─────────────
CREATE TABLE payments (
  id               INTEGER PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('receipt','payment')),
  number           TEXT NOT NULL UNIQUE,
  contact_id       INTEGER NOT NULL REFERENCES contacts(id),
  pay_date         TEXT NOT NULL,
  method           TEXT NOT NULL CHECK (method IN ('cash','bank','card','cheque')),
  account_id       INTEGER NOT NULL REFERENCES accounts(id),
  currency         TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_e8       INTEGER NOT NULL DEFAULT 100000000 CHECK (fx_rate_e8 > 0),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  base_amount_minor INTEGER NOT NULL CHECK (base_amount_minor > 0),
  status           TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','void')),
  journal_entry_id INTEGER REFERENCES journal_entries(id),
  notes            TEXT NOT NULL DEFAULT '',
  created_by       TEXT NOT NULL DEFAULT 'system',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER trg_pay_frozen BEFORE UPDATE ON payments
WHEN OLD.status = 'void' OR NEW.amount_minor <> OLD.amount_minor OR NEW.base_amount_minor <> OLD.base_amount_minor
  OR NEW.contact_id <> OLD.contact_id OR NEW.pay_date <> OLD.pay_date OR NEW.kind <> OLD.kind OR NEW.currency <> OLD.currency
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be changed — void them'); END;
CREATE TRIGGER trg_pay_no_delete BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be deleted'); END;

CREATE TABLE payment_allocations (
  id                 INTEGER PRIMARY KEY,
  payment_id         INTEGER NOT NULL REFERENCES payments(id),
  invoice_id         INTEGER NOT NULL REFERENCES invoices(id),
  amount_minor       INTEGER NOT NULL CHECK (amount_minor > 0),     -- document currency
  base_relieved_minor INTEGER NOT NULL CHECK (base_relieved_minor >= 0)
);
CREATE INDEX idx_alloc_invoice ON payment_allocations(invoice_id);
CREATE TRIGGER trg_alloc_no_update BEFORE UPDATE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: allocations are append-only'); END;
CREATE TRIGGER trg_alloc_no_delete BEFORE DELETE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: allocations are append-only'); END;
CREATE TRIGGER trg_alloc_invoice_issued BEFORE INSERT ON payment_allocations
WHEN (SELECT status FROM invoices WHERE id = NEW.invoice_id) <> 'issued'
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: only issued invoices can be settled'); END;
CREATE TRIGGER trg_alloc_payment_cap BEFORE INSERT ON payment_allocations
WHEN NEW.amount_minor + COALESCE((SELECT SUM(amount_minor) FROM payment_allocations WHERE payment_id = NEW.payment_id), 0)
     > (SELECT amount_minor FROM payments WHERE id = NEW.payment_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_OVER_ALLOCATED: allocations exceed the payment amount'); END;
CREATE TRIGGER trg_alloc_invoice_cap BEFORE INSERT ON payment_allocations
WHEN NEW.amount_minor
     + COALESCE((SELECT SUM(a.amount_minor) FROM payment_allocations a JOIN payments p ON p.id = a.payment_id AND p.status = 'posted' WHERE a.invoice_id = NEW.invoice_id), 0)
     + COALESCE((SELECT SUM(c.total_minor) FROM invoices c WHERE c.related_invoice_id = NEW.invoice_id AND c.status = 'issued'), 0)
     > (SELECT total_minor FROM invoices WHERE id = NEW.invoice_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_OVER_ALLOCATED: allocation exceeds the invoice outstanding amount'); END;

CREATE VIEW v_invoice_balances AS
SELECT i.id AS invoice_id,
  COALESCE((SELECT SUM(a.amount_minor) FROM payment_allocations a
              JOIN payments p ON p.id = a.payment_id AND p.status = 'posted' WHERE a.invoice_id = i.id), 0) AS paid_minor,
  COALESCE((SELECT SUM(c.total_minor) FROM invoices c WHERE c.related_invoice_id = i.id AND c.status = 'issued'), 0) AS credited_minor
FROM invoices i;

-- ───────────── Quotations / orders (no accounting effect until converted to an invoice) ─────────────
CREATE TABLE commercial_documents (
  id                 INTEGER PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('sales_quotation','sales_order','purchase_order')),
  number             TEXT NOT NULL UNIQUE,
  contact_id         INTEGER NOT NULL REFERENCES contacts(id),
  doc_date           TEXT NOT NULL,
  valid_until        TEXT,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','converted','cancelled')),
  currency           TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_e8         INTEGER NOT NULL DEFAULT 100000000,
  notes              TEXT NOT NULL DEFAULT '',
  converted_to_kind  TEXT,
  converted_to_id    INTEGER,
  source_document_id INTEGER REFERENCES commercial_documents(id),
  created_by         TEXT NOT NULL DEFAULT 'system',
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE commercial_document_lines (
  id               INTEGER PRIMARY KEY,
  document_id      INTEGER NOT NULL REFERENCES commercial_documents(id) ON DELETE CASCADE,
  line_no          INTEGER NOT NULL,
  item_id          INTEGER REFERENCES items(id),
  description      TEXT NOT NULL,
  qty_milli        INTEGER NOT NULL CHECK (qty_milli > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  discount_bp      INTEGER NOT NULL DEFAULT 0,
  vat_bp           INTEGER NOT NULL DEFAULT 1500,
  account_id       INTEGER REFERENCES accounts(id),
  warehouse_id     INTEGER REFERENCES warehouses(id),
  UNIQUE (document_id, line_no)
);
