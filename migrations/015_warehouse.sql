-- Warehouse: bins, batch / serial / expiry layers (also FIFO cost layers), GRN and delivery notes, stocktake sheets, in-transit transfers.
ALTER TABLE items ADD COLUMN tracking TEXT NOT NULL DEFAULT 'none' CHECK (tracking IN ('none','batch','serial'));
ALTER TABLE items ADD COLUMN track_expiry INTEGER NOT NULL DEFAULT 0 CHECK (track_expiry IN (0,1));
ALTER TABLE items ADD COLUMN cost_method TEXT NOT NULL DEFAULT 'avg' CHECK (cost_method IN ('avg','fifo'));
ALTER TABLE invoice_lines ADD COLUMN lot_json TEXT;                 -- {batchNo, expiry, serialNos[], binId}: what a purchase receives / what a sale picks
ALTER TABLE invoices ADD COLUMN source_grn_id INTEGER;              -- purchase invoice that bills goods already received on a GRN
ALTER TABLE invoices ADD COLUMN source_dn_id  INTEGER;              -- sales invoice that bills goods already delivered on a delivery note

CREATE TABLE warehouse_bins (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), code TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  UNIQUE (warehouse_id, code)
);
CREATE TABLE bin_stock (
  item_id INTEGER NOT NULL REFERENCES items(id), bin_id INTEGER NOT NULL REFERENCES warehouse_bins(id), qty_milli INTEGER NOT NULL CHECK (qty_milli >= 0),
  PRIMARY KEY (item_id, bin_id)
);
-- one row per receipt (or per serial unit). qty/value are what is LEFT; the layer order is the FIFO / FEFO order.
CREATE TABLE stock_layers (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()),
  item_id INTEGER NOT NULL REFERENCES items(id), warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  batch_no TEXT NOT NULL DEFAULT '', serial_no TEXT NOT NULL DEFAULT '', expiry_date TEXT, received_date TEXT NOT NULL,
  orig_qty_milli INTEGER NOT NULL CHECK (orig_qty_milli > 0), qty_milli INTEGER NOT NULL CHECK (qty_milli >= 0), value_minor INTEGER NOT NULL,
  source_type TEXT, source_id TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_layers_pick ON stock_layers(item_id, warehouse_id, qty_milli);
CREATE UNIQUE INDEX uq_layers_live_serial ON stock_layers(item_id, serial_no) WHERE serial_no <> '' AND qty_milli > 0;
CREATE TABLE layer_allocations (          -- which layers a document took stock from, so a void puts it back where it came from
  id INTEGER PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL, item_id INTEGER NOT NULL, warehouse_id INTEGER NOT NULL,
  layer_id INTEGER NOT NULL REFERENCES stock_layers(id), qty_milli INTEGER NOT NULL, value_minor INTEGER NOT NULL
);
CREATE INDEX ix_alloc_src ON layer_allocations(source_type, source_id);
CREATE TABLE doc_invoice_links (          -- quantity of a GRN / delivery-note line already billed by an issued invoice
  id INTEGER PRIMARY KEY, invoice_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('grn','dn')), line_id INTEGER NOT NULL, qty_milli INTEGER NOT NULL CHECK (qty_milli > 0)
);
CREATE INDEX ix_dil_inv ON doc_invoice_links(invoice_id);

CREATE TABLE goods_receipts (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()), number TEXT NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), doc_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  reference TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', journal_entry_id TEXT, created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (company_id, number)
);
CREATE TABLE goods_receipt_lines (
  id INTEGER PRIMARY KEY, grn_id INTEGER NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE, line_no INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_cost_minor INTEGER NOT NULL CHECK (unit_cost_minor >= 0), lot_json TEXT,
  invoiced_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (invoiced_qty_milli >= 0), UNIQUE (grn_id, line_no)
);
CREATE TABLE delivery_notes (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()), number TEXT NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), doc_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  reference TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', journal_entry_id TEXT, created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (company_id, number)
);
CREATE TABLE delivery_note_lines (
  id INTEGER PRIMARY KEY, dn_id INTEGER NOT NULL REFERENCES delivery_notes(id) ON DELETE CASCADE, line_no INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_price_minor INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_minor >= 0), lot_json TEXT,
  cost_minor INTEGER NOT NULL DEFAULT 0, invoiced_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (invoiced_qty_milli >= 0), UNIQUE (dn_id, line_no)
);
CREATE TRIGGER trg_grn_posted_frozen BEFORE UPDATE OF warehouse_id, contact_id, doc_date ON goods_receipts WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a posted goods receipt cannot be changed'); END;
CREATE TRIGGER trg_dn_posted_frozen BEFORE UPDATE OF warehouse_id, contact_id, doc_date ON delivery_notes WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a posted delivery note cannot be changed'); END;

CREATE TABLE stocktakes (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()), number TEXT NOT NULL, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  count_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'counting' CHECK (status IN ('counting','posted','cancelled')), notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (company_id, number)
);
CREATE TABLE stocktake_lines (
  id INTEGER PRIMARY KEY, stocktake_id INTEGER NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id),
  system_qty_milli INTEGER NOT NULL, counted_qty_milli INTEGER, UNIQUE (stocktake_id, item_id)
);

CREATE TABLE stock_transfers (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()), number TEXT NOT NULL,
  from_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), to_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  status TEXT NOT NULL DEFAULT 'in_transit' CHECK (status IN ('in_transit','received','cancelled')), dispatch_date TEXT NOT NULL, received_date TEXT, notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (company_id, number), CHECK (from_warehouse_id <> to_warehouse_id)
);
CREATE TABLE stock_transfer_lines (
  id INTEGER PRIMARY KEY, transfer_id INTEGER NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), received_qty_milli INTEGER, pieces_json TEXT NOT NULL DEFAULT '[]'
);
