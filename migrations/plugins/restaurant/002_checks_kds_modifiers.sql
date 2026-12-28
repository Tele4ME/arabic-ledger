-- plugins/restaurant/002_checks_kds_modifiers.sql — step 0.19: the check-based flow becomes the only flow.
--  * modifiers (extras / options with their own price and optional ingredient) and a snapshot of the chosen ones on each check line
--  * the kitchen display now reads rest_check_lines, so the legacy free-form kitchen_tickets table is dropped
--  * a closed check may still have its LINE STATUS advanced by the kitchen (takeaway is paid first, prepared after); nothing else about a closed line may change

DROP TABLE IF EXISTS kitchen_tickets;

CREATE TABLE rest_modifiers (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  item_id INTEGER NOT NULL REFERENCES items(id),                                      -- the dish this option belongs to
  name_ar TEXT NOT NULL, name_en TEXT,
  price_minor INTEGER NOT NULL DEFAULT 0 CHECK (price_minor >= 0),                    -- added to the dish price (exclusive of VAT, like every price)
  ingredient_item_id INTEGER REFERENCES items(id), ingredient_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (ingredient_qty_milli >= 0),   -- extra stock used per portion
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (item_id, name_ar)
);
CREATE TRIGGER trg_modifier_scope BEFORE INSERT ON rest_modifiers
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
  OR (NEW.ingredient_item_id IS NOT NULL AND (SELECT company_id FROM items WHERE id = NEW.ingredient_item_id) <> NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: item belongs to another company'); END;

ALTER TABLE rest_check_lines ADD COLUMN modifiers_json TEXT NOT NULL DEFAULT '[]';

DROP TRIGGER trg_cline_upd;
CREATE TRIGGER trg_cline_upd BEFORE UPDATE ON rest_check_lines
WHEN (SELECT status FROM rest_checks WHERE id = OLD.check_id) <> 'open'
 AND NOT ((SELECT status FROM rest_checks WHERE id = OLD.check_id) = 'closed' AND OLD.status IN ('sent','ready') AND NEW.status IN ('ready','served')
          AND NEW.item_id = OLD.item_id AND NEW.qty_milli = OLD.qty_milli AND NEW.unit_price_minor = OLD.unit_price_minor AND NEW.discount_bp = OLD.discount_bp
          AND NEW.vat_bp = OLD.vat_bp AND NEW.check_id = OLD.check_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of a closed check'); END;
