-- @migrate:rebuild
-- 007_plugins.sql — extension points for business-type plugins (roadmap step 0.4).
--   users.role       : was a closed list; now a format check. The set of valid roles = core roles + roles declared by ENABLED plugins (AuthService).
--   stock_moves.kind : same idea — plugins (factory, restaurant, warehouse …) declare their own movement kinds.
--   plugin_migrations: schema versions of each plugin, applied from migrations/plugins/<id>/ when the plugin is enabled.
-- Replaces the shared-table widening that used to live in 007_manufacturing.sql. Data is preserved exactly (copy + rename, same as before).

CREATE TABLE plugin_migrations (
  plugin_id TEXT NOT NULL, name TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (plugin_id, name)
);

-- ───────────── users.role ─────────────
CREATE TABLE users_new (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (length(role) BETWEEN 2 AND 32 AND role NOT GLOB '*[^a-z_]*'),      -- which roles exist is decided by core + enabled plugins (application layer)
  password_hash TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO users_new(id,username,display_name,role,password_hash,is_active,failed_attempts,locked_until,created_at)
  SELECT id,username,display_name,role,password_hash,is_active,failed_attempts,locked_until,created_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

-- ───────────── stock_moves.kind (SQLite cannot alter a CHECK → rebuild; view/triggers/indexes recreated) ─────────────
DROP VIEW inventory_moves;
CREATE TABLE stock_moves_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  item_id INTEGER NOT NULL REFERENCES items(id), warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  move_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 2 AND 40 AND kind NOT GLOB '*[^a-z_]*'),   -- core kinds + kinds declared by plugins (application layer)
  qty_milli INTEGER NOT NULL CHECK (qty_milli <> 0), value_minor INTEGER NOT NULL,
  source_type TEXT, source_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO stock_moves_new(id,company_id,branch_id,terminal_id,item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id,created_at,hlc)
  SELECT id,company_id,branch_id,terminal_id,item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id,created_at,hlc FROM stock_moves;
DROP TABLE stock_moves;
ALTER TABLE stock_moves_new RENAME TO stock_moves;
CREATE VIEW inventory_moves AS SELECT * FROM stock_moves;
CREATE INDEX idx_moves_item ON stock_moves(item_id, move_date);
CREATE INDEX idx_moves_source ON stock_moves(source_type, source_id);
CREATE INDEX idx_moves_branch ON stock_moves(company_id, branch_id, move_date);
CREATE TRIGGER trg_moves_no_update BEFORE UPDATE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;
CREATE TRIGGER trg_moves_no_delete BEFORE DELETE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;
CREATE TRIGGER trg_moves_scope BEFORE INSERT ON stock_moves
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id OR (SELECT company_id FROM warehouses WHERE id = NEW.warehouse_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: item or warehouse belongs to another company'); END;
CREATE TRIGGER trg_sync_move AFTER INSERT ON stock_moves WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':stock_move:' || NEW.id || ':posted', NEW.company_id, NEW.branch_id, 'stock_move', NEW.id, 'upsert', hlc_now()); END;
