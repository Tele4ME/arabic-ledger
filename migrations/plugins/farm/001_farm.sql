-- plugins/farm/001_farm.sql — fields, seasons (each a cost center), inputs and costs capitalised into growing crops, harvest into stock (roadmap step 0.22).
-- Stock-move kinds used (farm_input, harvest) are declared by the plugin manifest. Livestock is NOT modelled (account 1117 exists for manual entries only).
CREATE TEMP TABLE _outbox_before AS SELECT idempotency_key FROM sync_outbox;
INSERT INTO accounts(company_id, code, name_ar, name_en, type, parent_id, is_postable)
  SELECT c.id, v.code, v.name_ar, v.name_en, v.type, (SELECT id FROM accounts p WHERE p.company_id = c.id AND p.code = v.parent_code), 1
  FROM companies c
  JOIN (SELECT '1116' AS code, 'محاصيل تحت التشغيل' AS name_ar, 'Growing crops' AS name_en, 'asset' AS type, '11' AS parent_code
        UNION ALL SELECT '5112','خسائر المحاصيل','Crop losses','expense','5') v
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);

CREATE TABLE farm_fields (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT, area_milli INTEGER NOT NULL DEFAULT 0 CHECK (area_milli >= 0),   -- hectares × 1000
  location TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()), UNIQUE (company_id, code)
);
CREATE TABLE farm_seasons (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()), branch_id TEXT NOT NULL DEFAULT (current_branch()), terminal_id TEXT DEFAULT (current_terminal()),
  field_id INTEGER NOT NULL REFERENCES farm_fields(id), name TEXT NOT NULL,
  crop_item_id INTEGER NOT NULL REFERENCES items(id), cost_center_id INTEGER NOT NULL REFERENCES cost_centers(id),
  start_date TEXT NOT NULL, end_date TEXT, planted_area_milli INTEGER NOT NULL DEFAULT 0 CHECK (planted_area_milli >= 0), expected_yield_milli INTEGER NOT NULL DEFAULT 0 CHECK (expected_yield_milli >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','harvested','closed')),
  capitalised_minor INTEGER NOT NULL DEFAULT 0 CHECK (capitalised_minor >= 0), transferred_minor INTEGER NOT NULL DEFAULT 0 CHECK (transferred_minor >= 0), abandoned_minor INTEGER NOT NULL DEFAULT 0 CHECK (abandoned_minor >= 0),
  harvested_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (harvested_qty_milli >= 0), close_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  CHECK (transferred_minor + abandoned_minor <= capitalised_minor)
);
CREATE INDEX idx_season_field ON farm_seasons(field_id, start_date);
CREATE TRIGGER trg_season_scope BEFORE INSERT ON farm_seasons
WHEN (SELECT company_id FROM farm_fields WHERE id = NEW.field_id) <> NEW.company_id OR (SELECT company_id FROM items WHERE id = NEW.crop_item_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: field or crop belongs to another company'); END;
CREATE TRIGGER trg_season_frozen BEFORE UPDATE ON farm_seasons WHEN OLD.status = 'closed' BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a closed season cannot be changed'); END;
CREATE TRIGGER trg_season_transition BEFORE UPDATE OF status ON farm_seasons
WHEN NEW.status <> OLD.status AND NOT ((OLD.status = 'active' AND NEW.status IN ('harvested','closed')) OR (OLD.status = 'harvested' AND NEW.status = 'closed'))
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: invalid season status transition'); END;
CREATE TRIGGER trg_season_no_delete BEFORE DELETE ON farm_seasons BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: seasons are never deleted'); END;

CREATE TABLE farm_season_costs (
  id INTEGER PRIMARY KEY, season_id TEXT NOT NULL REFERENCES farm_seasons(id), cost_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('input','labour','water','machinery','rent','other')),
  item_id INTEGER REFERENCES items(id), qty_milli INTEGER NOT NULL DEFAULT 0, amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  description TEXT NOT NULL DEFAULT '', entry_id TEXT, created_by TEXT NOT NULL DEFAULT 'system'
);
CREATE TABLE farm_harvests (
  id INTEGER PRIMARY KEY, season_id TEXT NOT NULL REFERENCES farm_seasons(id), harvest_date TEXT NOT NULL,
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0), warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), entry_id TEXT, created_by TEXT NOT NULL DEFAULT 'system'
);
CREATE TRIGGER trg_scost_open BEFORE INSERT ON farm_season_costs WHEN (SELECT status FROM farm_seasons WHERE id = NEW.season_id) <> 'active'
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: costs can only be added to an active season'); END;
CREATE TRIGGER trg_scost_frozen BEFORE UPDATE ON farm_season_costs BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: season costs are append-only'); END;
CREATE TRIGGER trg_scost_nodel BEFORE DELETE ON farm_season_costs BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: season costs are append-only'); END;
CREATE TRIGGER trg_harvest_frozen BEFORE UPDATE ON farm_harvests BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: harvests are append-only'); END;
CREATE TRIGGER trg_harvest_nodel BEFORE DELETE ON farm_harvests BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: harvests are append-only'); END;
DELETE FROM sync_outbox WHERE state = 'capture' AND entity = 'account' AND idempotency_key NOT IN (SELECT idempotency_key FROM _outbox_before);
DROP TABLE _outbox_before;
