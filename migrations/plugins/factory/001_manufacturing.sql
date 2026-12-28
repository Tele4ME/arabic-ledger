-- plugins/factory/001_manufacturing.sql — bills of materials, work centers, production orders, WIP costing (roadmap step 0.4: moved out of core).
-- Ported from arabic-ledger (A) 006_manufacturing.sql; originally core migration 007_manufacturing.sql. Applied when the "factory" plugin is first enabled.
-- Quantities: integer thousandths. Money: integer minor units. Hours: integer thousandths. Percentages: basis points.
-- ID POLICY (same as 006): transactional rows = ULID + company/branch/terminal scope; master data = INTEGER id + uid ULID + company_id; child lines = INTEGER id.
-- Stock-move kinds used here (production_issue, production_receipt, production_return) are declared by the plugin manifest.
-- NOT DONE HERE (deliberately): sync outbox capture for the new tables (needs SyncService SPECS) — manufacturing data stays local to its device for now.

-- ───────────── items: standard cost ─────────────
ALTER TABLE items ADD COLUMN standard_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (standard_cost_minor >= 0);

-- ───────────── accounts & per-company settings (every company that exists when this migration runs) ─────────────
-- New companies get the same rows from the chart layer (migration 009 / phase 5); createCompany currently seeds no chart at all.
INSERT INTO accounts(company_id, code, name_ar, name_en, type, parent_id, is_postable)
  SELECT c.id, v.code, v.name_ar, v.name_en, v.type, (SELECT id FROM accounts p WHERE p.company_id = c.id AND p.code = v.parent_code), 1
  FROM companies c
  JOIN (SELECT '1107' AS code, 'إنتاج تحت التشغيل' AS name_ar, 'Work in progress' AS name_en, 'asset' AS type, '11' AS parent_code
        UNION ALL SELECT '5212','أجور مباشرة محمّلة على الإنتاج','Direct labour applied','expense','5'
        UNION ALL SELECT '5213','مصاريف صناعية غير مباشرة محمّلة','Manufacturing overhead applied','expense','5'
        UNION ALL SELECT '5214','فروقات تكلفة الإنتاج','Production cost variances','expense','5') v
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);
-- a seeded chart is not user activity: drop the capture rows the account triggers just wrote so peers don't receive duplicates of rows they seed themselves
DELETE FROM sync_outbox WHERE entity = 'account' AND state = 'capture'
  AND entity_id IN (SELECT uid FROM accounts WHERE code IN ('1107','5212','5213','5214'));

INSERT OR IGNORE INTO company_settings(company_id, key, value)
  SELECT c.id, s.key, s.value FROM companies c
  JOIN (SELECT 'acc_wip' AS key, '1107' AS value UNION ALL SELECT 'acc_labour_applied','5212'
        UNION ALL SELECT 'acc_overhead_applied','5213' UNION ALL SELECT 'acc_mfg_variance','5214'
        UNION ALL SELECT 'mfg_costing','actual') s;

-- ───────────── work centers, BOMs (master data) ─────────────
CREATE TABLE work_centers (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT REFERENCES branches(id),                                           -- optional pin to one branch (plant)
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  labour_rate_minor   INTEGER NOT NULL DEFAULT 0 CHECK (labour_rate_minor >= 0),     -- per hour
  overhead_rate_minor INTEGER NOT NULL DEFAULT 0 CHECK (overhead_rate_minor >= 0),   -- per hour
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);

CREATE TABLE boms (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  name_ar TEXT NOT NULL,
  output_qty_milli INTEGER NOT NULL CHECK (output_qty_milli > 0),                   -- quantity produced by one batch of this BOM
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
CREATE UNIQUE INDEX idx_bom_one_active_per_item ON boms(item_id) WHERE is_active = 1;   -- item ids are globally unique, so this is per company too

CREATE TABLE bom_components (
  id INTEGER PRIMARY KEY,
  bom_id INTEGER NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),                                  -- per batch, before scrap allowance
  scrap_bp INTEGER NOT NULL DEFAULT 0 CHECK (scrap_bp BETWEEN 0 AND 10000),          -- expected waste, e.g. 500 = 5 %
  UNIQUE (bom_id, line_no), UNIQUE (bom_id, item_id)
);
CREATE TRIGGER trg_bom_no_self_component BEFORE INSERT ON bom_components
WHEN NEW.item_id = (SELECT item_id FROM boms WHERE id = NEW.bom_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_INVALID_INPUT: an item cannot be a component of its own BOM'); END;
CREATE TRIGGER trg_bomc_scope BEFORE INSERT ON bom_components
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> (SELECT company_id FROM boms WHERE id = NEW.bom_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: component item belongs to another company'); END;

CREATE TABLE bom_operations (
  id INTEGER PRIMARY KEY,
  bom_id INTEGER NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  work_center_id INTEGER NOT NULL REFERENCES work_centers(id),
  hours_milli INTEGER NOT NULL CHECK (hours_milli > 0),                              -- per batch
  UNIQUE (bom_id, line_no)
);
CREATE TRIGGER trg_bomo_scope BEFORE INSERT ON bom_operations
WHEN (SELECT company_id FROM work_centers WHERE id = NEW.work_center_id) <> (SELECT company_id FROM boms WHERE id = NEW.bom_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: work center belongs to another company'); END;
CREATE TRIGGER trg_boms_item_scope BEFORE INSERT ON boms
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: BOM item belongs to another company'); END;

-- ───────────── production orders (transactional) ─────────────
CREATE TABLE production_orders (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  number TEXT NOT NULL,                                                              -- carries the terminal code, so unique per company even when minted offline
  bom_id INTEGER NOT NULL REFERENCES boms(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  planned_qty_milli  INTEGER NOT NULL CHECK (planned_qty_milli > 0),
  produced_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (produced_qty_milli >= 0),
  scrap_qty_milli    INTEGER NOT NULL DEFAULT 0 CHECK (scrap_qty_milli >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','released','completed','cancelled')),
  costing TEXT NOT NULL DEFAULT 'actual' CHECK (costing IN ('actual','standard')),
  order_date TEXT NOT NULL, due_date TEXT,
  warehouse_id           INTEGER NOT NULL REFERENCES warehouses(id),                 -- finished goods are received here
  materials_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),                 -- raw materials are issued from here
  std_material_minor INTEGER NOT NULL DEFAULT 0,                                     -- standard cost for the PLANNED quantity
  std_labour_minor   INTEGER NOT NULL DEFAULT 0,
  std_overhead_minor INTEGER NOT NULL DEFAULT 0,
  actual_material_minor INTEGER NOT NULL DEFAULT 0 CHECK (actual_material_minor >= 0),
  actual_labour_minor   INTEGER NOT NULL DEFAULT 0 CHECK (actual_labour_minor >= 0),
  actual_overhead_minor INTEGER NOT NULL DEFAULT 0 CHECK (actual_overhead_minor >= 0),
  fg_value_minor  INTEGER NOT NULL DEFAULT 0,                                        -- value received into finished-goods stock
  variance_minor  INTEGER NOT NULL DEFAULT 0,                                        -- > 0 = unfavourable (actual above what was capitalised)
  completion_entry_id TEXT REFERENCES journal_entries(id),
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT,
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (company_id, number)
);
CREATE INDEX idx_mo_status ON production_orders(company_id, branch_id, status, order_date);

CREATE TRIGGER trg_mo_scope BEFORE INSERT ON production_orders
WHEN (SELECT company_id FROM boms WHERE id = NEW.bom_id) <> NEW.company_id
  OR (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
  OR (SELECT company_id FROM warehouses WHERE id = NEW.warehouse_id) <> NEW.company_id
  OR (SELECT company_id FROM warehouses WHERE id = NEW.materials_warehouse_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: BOM, item or warehouse belongs to another company'); END;
CREATE TRIGGER trg_mo_scope_immutable BEFORE UPDATE OF company_id, branch_id ON production_orders
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;
CREATE TRIGGER trg_mo_frozen BEFORE UPDATE ON production_orders WHEN OLD.status IN ('completed','cancelled')
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: completed or cancelled production orders cannot be changed'); END;
-- state machine (plan §8.3): draft → released → completed; draft/released → cancelled. Anything else is rejected, on every device.
CREATE TRIGGER trg_mo_transition BEFORE UPDATE OF status ON production_orders
WHEN NEW.status <> OLD.status AND NOT ((OLD.status = 'draft' AND NEW.status IN ('released','cancelled')) OR (OLD.status = 'released' AND NEW.status IN ('completed','cancelled')))
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: invalid production order status transition'); END;
CREATE TRIGGER trg_mo_no_delete BEFORE DELETE ON production_orders WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: only draft production orders can be deleted'); END;

-- standard components/operations are snapshotted at release so later BOM or price edits never rewrite history
CREATE TABLE production_order_components (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  std_qty_milli INTEGER NOT NULL CHECK (std_qty_milli > 0),                          -- for the planned quantity, scrap allowance included
  std_unit_cost_minor INTEGER NOT NULL CHECK (std_unit_cost_minor >= 0),
  issued_qty_milli   INTEGER NOT NULL DEFAULT 0 CHECK (issued_qty_milli >= 0),
  issued_value_minor INTEGER NOT NULL DEFAULT 0 CHECK (issued_value_minor >= 0),
  UNIQUE (order_id, line_no), UNIQUE (order_id, item_id)
);
CREATE TABLE production_order_operations (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  work_center_id INTEGER NOT NULL REFERENCES work_centers(id),
  std_hours_milli INTEGER NOT NULL CHECK (std_hours_milli > 0),                      -- for the planned quantity
  std_labour_rate_minor INTEGER NOT NULL,
  std_overhead_rate_minor INTEGER NOT NULL,
  actual_hours_milli INTEGER NOT NULL DEFAULT 0 CHECK (actual_hours_milli >= 0),
  UNIQUE (order_id, line_no)
);
CREATE TRIGGER trg_poc_scope BEFORE INSERT ON production_order_components
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> (SELECT company_id FROM production_orders WHERE id = NEW.order_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: component item belongs to another company'); END;
CREATE TRIGGER trg_poo_scope BEFORE INSERT ON production_order_operations
WHEN (SELECT company_id FROM work_centers WHERE id = NEW.work_center_id) <> (SELECT company_id FROM production_orders WHERE id = NEW.order_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: work center belongs to another company'); END;

CREATE TABLE production_material_log (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  order_id TEXT NOT NULL REFERENCES production_orders(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  log_date TEXT NOT NULL,
  qty_milli INTEGER NOT NULL,                                                         -- + issued to the order, − returned to stock
  value_minor INTEGER NOT NULL,
  journal_entry_id TEXT REFERENCES journal_entries(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE TABLE production_labour_log (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  order_id TEXT NOT NULL REFERENCES production_orders(id),
  operation_id INTEGER REFERENCES production_order_operations(id),                    -- NULL = unplanned work
  work_center_id INTEGER NOT NULL REFERENCES work_centers(id),
  log_date TEXT NOT NULL,
  hours_milli INTEGER NOT NULL CHECK (hours_milli > 0),
  labour_minor   INTEGER NOT NULL CHECK (labour_minor >= 0),
  overhead_minor INTEGER NOT NULL CHECK (overhead_minor >= 0),
  journal_entry_id TEXT REFERENCES journal_entries(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE INDEX idx_mlog_order ON production_material_log(order_id);
CREATE INDEX idx_llog_order ON production_labour_log(order_id);
CREATE TRIGGER trg_mlog_scope BEFORE INSERT ON production_material_log
WHEN (SELECT company_id FROM production_orders WHERE id = NEW.order_id) <> NEW.company_id OR (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: order or item belongs to another company'); END;
CREATE TRIGGER trg_llog_scope BEFORE INSERT ON production_labour_log
WHEN (SELECT company_id FROM production_orders WHERE id = NEW.order_id) <> NEW.company_id OR (SELECT company_id FROM work_centers WHERE id = NEW.work_center_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: order or work center belongs to another company'); END;
CREATE TRIGGER trg_mlog_no_update BEFORE UPDATE ON production_material_log BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: production logs are append-only'); END;
CREATE TRIGGER trg_mlog_no_delete BEFORE DELETE ON production_material_log BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: production logs are append-only'); END;
CREATE TRIGGER trg_llog_no_update BEFORE UPDATE ON production_labour_log BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: production logs are append-only'); END;
CREATE TRIGGER trg_llog_no_delete BEFORE DELETE ON production_labour_log BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: production logs are append-only'); END;

-- hlc stamping for the two master tables (same pattern as items/warehouses in 006; outbox capture comes with the sync SPECS, phase 7)
CREATE TRIGGER trg_work_centers_hlc AFTER UPDATE ON work_centers WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE work_centers SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_boms_hlc AFTER UPDATE ON boms WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE boms SET hlc = hlc_now() WHERE id = NEW.id; END;

