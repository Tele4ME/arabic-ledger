-- plugins/restaurant/001_restaurant.sql — restaurant & café schema (roadmap step 0.4: moved out of core).
-- Ported from arabic-ledger (A) 007_restaurant.sql; originally core migration 008_restaurant.sql. Applied when the "restaurant" plugin is first enabled.
-- Locations are branches (branches.warehouse_id / cost_center_id come from core 008). Transactional rows get ULIDs; master data INTEGER id + uid; every table carries company_id.
-- kitchen_tickets (core 006, the legacy free-form KDS) is deliberately KEPT: kitchen.service.ts and the kds:* channels still use it.
--   FOLLOW-UP (step 0.19): repoint the KDS at rest_check_lines, then drop kitchen_tickets in plugins/restaurant/002_*.sql.
-- NOT DONE HERE (deliberately): sync outbox capture — restaurant entities are host-authoritative (plan §8.2/§8.3).

CREATE TEMP TABLE _outbox_before AS SELECT idempotency_key FROM sync_outbox;

-- ───────────── accounts & per-company settings ─────────────
INSERT INTO accounts(company_id, code, name_ar, name_en, type, parent_id, is_postable)
  SELECT c.id, v.code, v.name_ar, v.name_en, v.type, (SELECT id FROM accounts p WHERE p.company_id = c.id AND p.code = v.parent_code), 1
  FROM companies c
  JOIN (SELECT '1108' AS code, 'حساب وسيط بطاقات الدفع' AS name_ar, 'Card processor clearing' AS name_en, 'asset' AS type, '11' AS parent_code
        UNION ALL SELECT '1109','مستحقات منصات التوصيل','Delivery platforms receivable','asset','11'
        UNION ALL SELECT '2106','بطاقات الهدايا وعربونات العملاء','Gift cards & customer deposits','liability','21'
        UNION ALL SELECT '2107','الإكراميات ورسوم الخدمة المستحقة','Tips & service charges payable','liability','21'
        UNION ALL SELECT '4111','مبيعات الأطعمة','Food sales','revenue','4'
        UNION ALL SELECT '4112','مبيعات المشروبات','Beverage sales','revenue','4'
        UNION ALL SELECT '4114','إيراد رسوم الخدمة','Service charge revenue','revenue','4'
        UNION ALL SELECT '4301','خصومات المبيعات','Sales discounts','revenue','4'
        UNION ALL SELECT '4302','مجاملات للعملاء','Complimentary items','revenue','4'
        UNION ALL SELECT '4303','وجبات الموظفين','Staff meals','revenue','4'
        UNION ALL SELECT '5215','هالك وتالف','Waste & spoilage','expense','5'
        UNION ALL SELECT '5216','عجز وزيادة الصندوق','Cash over/short','expense','5') v
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);

INSERT OR IGNORE INTO company_settings(company_id, key, value)
  SELECT c.id, s.key, s.value FROM companies c
  JOIN (SELECT 'acc_card_clearing' AS key, '1108' AS value UNION ALL SELECT 'acc_delivery_recv','1109'
        UNION ALL SELECT 'acc_prepaid','2106' UNION ALL SELECT 'acc_tips_payable','2107'
        UNION ALL SELECT 'acc_food_sales','4111' UNION ALL SELECT 'acc_beverage_sales','4112' UNION ALL SELECT 'acc_service_revenue','4114'
        UNION ALL SELECT 'acc_discounts','4301' UNION ALL SELECT 'acc_comps','4302' UNION ALL SELECT 'acc_staff_meals','4303'
        UNION ALL SELECT 'acc_waste','5215' UNION ALL SELECT 'acc_cash_over_short','5216'
        UNION ALL SELECT 'rest_service_charge_as','liability'                       -- 'liability' (held for staff) | 'revenue'
        UNION ALL SELECT 'rest_service_charge_taxable','1'
        UNION ALL SELECT 'rest_discount_limit_bp','1000'                            -- discounts above 10 % need manager approval
        UNION ALL SELECT 'rest_cogs_codes','5101' UNION ALL SELECT 'rest_labour_codes','5201,5204' UNION ALL SELECT 'rest_noncontrollable_codes','5202,5203') s;

-- ───────────── floor: sections & tables (master data, per branch) ─────────────
CREATE TABLE dining_sections (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT NOT NULL,
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (branch_id, code)
);
CREATE TABLE dining_tables (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT NOT NULL,
  section_id INTEGER NOT NULL REFERENCES dining_sections(id),
  number TEXT NOT NULL, seats INTEGER NOT NULL DEFAULT 4 CHECK (seats > 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (branch_id, number)                                                          -- a table number is unambiguous within a branch
);
CREATE TRIGGER trg_dtable_scope BEFORE INSERT ON dining_tables
WHEN (SELECT branch_id FROM dining_sections WHERE id = NEW.section_id) <> NEW.branch_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: section belongs to another branch'); END;

-- channel rules: optional VAT override and default service charge per channel (dine-in / takeaway / delivery / bar)
CREATE TABLE rest_channels (
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT NOT NULL,
  vat_bp INTEGER CHECK (vat_bp BETWEEN 0 AND 10000),                                 -- NULL = use each item's VAT rate
  service_charge_bp INTEGER NOT NULL DEFAULT 0 CHECK (service_charge_bp BETWEEN 0 AND 10000),
  PRIMARY KEY (company_id, code)
);
INSERT INTO rest_channels(company_id, code, name_ar, name_en)
  SELECT c.id, v.code, v.name_ar, v.name_en FROM companies c
  JOIN (SELECT 'dine_in' AS code, 'داخل المطعم' AS name_ar, 'Dine-in' AS name_en UNION ALL SELECT 'takeaway','سفري','Takeaway'
        UNION ALL SELECT 'delivery','توصيل','Delivery' UNION ALL SELECT 'bar','بار','Bar') v;

-- ───────────── menu & recipes ─────────────
CREATE TABLE menu_categories (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  revenue_account_id INTEGER REFERENCES accounts(id),
  station TEXT NOT NULL DEFAULT 'kitchen' CHECK (station IN ('kitchen','bar','cold','dessert','none')),
  sort_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO menu_categories(company_id, code, name_ar, name_en, revenue_account_id, station, sort_order)
  SELECT c.id, 'FOOD', 'الأطعمة', 'Food', (SELECT a.id FROM accounts a WHERE a.company_id = c.id AND a.code = '4111'), 'kitchen', 1 FROM companies c
  UNION ALL
  SELECT c.id, 'BEV', 'المشروبات', 'Beverages', (SELECT a.id FROM accounts a WHERE a.company_id = c.id AND a.code = '4112'), 'bar', 2 FROM companies c;
ALTER TABLE items ADD COLUMN is_menu_item INTEGER NOT NULL DEFAULT 0 CHECK (is_menu_item IN (0,1));
ALTER TABLE items ADD COLUMN menu_category_id INTEGER REFERENCES menu_categories(id);

CREATE TABLE recipes (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id),
  yield_milli INTEGER NOT NULL DEFAULT 1000 CHECK (yield_milli > 0),                 -- portions produced by the quantities below
  notes TEXT NOT NULL DEFAULT '',
  hlc TEXT NOT NULL DEFAULT (hlc_now())
);
CREATE TABLE recipe_lines (
  id INTEGER PRIMARY KEY, recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
  ingredient_item_id INTEGER NOT NULL REFERENCES items(id), qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
  waste_bp INTEGER NOT NULL DEFAULT 0 CHECK (waste_bp BETWEEN 0 AND 9000),           -- prep trim / yield loss
  UNIQUE (recipe_id, line_no), UNIQUE (recipe_id, ingredient_item_id)
);
CREATE TRIGGER trg_recipe_no_self BEFORE INSERT ON recipe_lines
WHEN NEW.ingredient_item_id = (SELECT item_id FROM recipes WHERE id = NEW.recipe_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_INVALID_INPUT: a dish cannot be its own ingredient'); END;
CREATE TRIGGER trg_recipe_scope BEFORE INSERT ON recipes
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: dish belongs to another company'); END;
CREATE TRIGGER trg_recipe_line_scope BEFORE INSERT ON recipe_lines
WHEN (SELECT company_id FROM items WHERE id = NEW.ingredient_item_id) <> (SELECT company_id FROM recipes WHERE id = NEW.recipe_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: ingredient belongs to another company'); END;

-- ───────────── shifts & cash drawers (host-authoritative: no merge) ─────────────
CREATE TABLE rest_shifts (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  business_date TEXT NOT NULL,
  opened_by TEXT NOT NULL, opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  opening_float_minor INTEGER NOT NULL DEFAULT 0 CHECK (opening_float_minor >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by TEXT, closed_at TEXT, counted_cash_minor INTEGER, expected_cash_minor INTEGER, over_short_minor INTEGER,
  z_no TEXT,                                                                          -- numbered per branch, gap-free (plan §3 conflict 8)
  z_entry_id TEXT REFERENCES journal_entries(id), cogs_entry_id TEXT REFERENCES journal_entries(id),
  cogs_minor INTEGER NOT NULL DEFAULT 0, waste_minor INTEGER NOT NULL DEFAULT 0, z_json TEXT, notes TEXT NOT NULL DEFAULT '',
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (company_id, branch_id, z_no)                                                -- duplicates rejected (plan §8.3); NULLs (open shifts) don't collide
);
CREATE UNIQUE INDEX idx_one_open_shift_per_cashier ON rest_shifts(company_id, branch_id, opened_by) WHERE status = 'open';
CREATE TRIGGER trg_shift_frozen BEFORE UPDATE ON rest_shifts WHEN OLD.status = 'closed'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a closed shift (Z-report) cannot be changed'); END;
CREATE TRIGGER trg_shift_no_delete BEFORE DELETE ON rest_shifts WHEN OLD.status = 'closed'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a closed shift (Z-report) cannot be deleted'); END;
CREATE TRIGGER trg_shift_scope_immutable BEFORE UPDATE OF company_id, branch_id ON rest_shifts
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;

CREATE TABLE rest_cash_movements (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  shift_id TEXT NOT NULL REFERENCES rest_shifts(id),
  kind TEXT NOT NULL CHECK (kind IN ('paid_out','drop')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), account_id INTEGER REFERENCES accounts(id), reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE TRIGGER trg_cashmv_scope BEFORE INSERT ON rest_cash_movements
WHEN (SELECT branch_id FROM rest_shifts WHERE id = NEW.shift_id) <> NEW.branch_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: shift belongs to another branch'); END;

-- ───────────── gift cards & deposits (host-authoritative balance; never negative) ─────────────
CREATE TABLE rest_prepaid (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  kind TEXT NOT NULL CHECK (kind IN ('gift_card','deposit')), code TEXT NOT NULL, customer_name TEXT NOT NULL DEFAULT '',
  initial_minor INTEGER NOT NULL CHECK (initial_minor > 0), balance_minor INTEGER NOT NULL CHECK (balance_minor >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')), sold_date TEXT NOT NULL, method TEXT NOT NULL CHECK (method IN ('cash','card')),
  shift_id TEXT REFERENCES rest_shifts(id), event_date TEXT, expires TEXT,
  entry_id TEXT REFERENCES journal_entries(id), notes TEXT NOT NULL DEFAULT '',
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (company_id, code)
);
CREATE TRIGGER trg_prepaid_scope_immutable BEFORE UPDATE OF company_id, branch_id ON rest_prepaid
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;

-- ───────────── checks (bills) ─────────────
CREATE TABLE rest_checks (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  check_no INTEGER NOT NULL,                                                          -- per-branch display counter; minted by the HOST in LAN mode (plan §8.2)
  table_id INTEGER REFERENCES dining_tables(id),
  channel TEXT NOT NULL,
  covers INTEGER NOT NULL DEFAULT 1 CHECK (covers >= 0), customer_name TEXT NOT NULL DEFAULT '', waiter TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','void')),
  business_date TEXT NOT NULL, opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), closed_at TEXT, closed_by TEXT,
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  discount_kind TEXT NOT NULL DEFAULT 'discount' CHECK (discount_kind IN ('discount','comp','staff')),
  discount_reason TEXT NOT NULL DEFAULT '', discount_approved_by TEXT,
  service_charge_bp INTEGER NOT NULL DEFAULT 0 CHECK (service_charge_bp BETWEEN 0 AND 10000),
  bill_no TEXT,                                                                       -- (company, terminal, year) numbering with the terminal code, gap-free (plan §3 conflict 8)
  shift_id TEXT REFERENCES rest_shifts(id),
  gross_minor INTEGER NOT NULL DEFAULT 0, discount_minor INTEGER NOT NULL DEFAULT 0, comp_minor INTEGER NOT NULL DEFAULT 0, staff_minor INTEGER NOT NULL DEFAULT 0,
  service_charge_minor INTEGER NOT NULL DEFAULT 0, vat_minor INTEGER NOT NULL DEFAULT 0, total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  tip_minor INTEGER NOT NULL DEFAULT 0 CHECK (tip_minor >= 0), qr_base64 TEXT, void_reason TEXT, voided_by TEXT,
  z_posted INTEGER NOT NULL DEFAULT 0 CHECK (z_posted IN (0,1)), notes TEXT NOT NULL DEFAULT '',
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  FOREIGN KEY (company_id, channel) REFERENCES rest_channels(company_id, code),
  UNIQUE (company_id, branch_id, check_no),
  UNIQUE (company_id, bill_no)
);
CREATE INDEX idx_checks_status ON rest_checks(company_id, branch_id, status);
CREATE INDEX idx_checks_table ON rest_checks(table_id, status);
CREATE INDEX idx_checks_date ON rest_checks(company_id, branch_id, business_date);
CREATE TRIGGER trg_check_scope BEFORE INSERT ON rest_checks
WHEN (NEW.table_id IS NOT NULL AND (SELECT branch_id FROM dining_tables WHERE id = NEW.table_id) <> NEW.branch_id)
  OR (NEW.shift_id IS NOT NULL AND (SELECT branch_id FROM rest_shifts WHERE id = NEW.shift_id) <> NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: table or shift belongs to another branch'); END;
CREATE TRIGGER trg_check_scope_immutable BEFORE UPDATE OF company_id, branch_id ON rest_checks
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;
CREATE TRIGGER trg_check_frozen BEFORE UPDATE ON rest_checks
WHEN OLD.status = 'void' OR (OLD.status = 'closed' AND (NEW.status = 'open' OR NEW.total_minor <> OLD.total_minor OR NEW.gross_minor <> OLD.gross_minor OR NEW.vat_minor <> OLD.vat_minor
     OR NEW.bill_no IS NOT OLD.bill_no OR NEW.table_id IS NOT OLD.table_id OR (OLD.z_posted = 1 AND NEW.status <> OLD.status)))
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: closed checks cannot be changed'); END;
CREATE TRIGGER trg_check_no_delete BEFORE DELETE ON rest_checks WHEN OLD.status <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: closed checks cannot be deleted'); END;

CREATE TABLE rest_check_lines (
  id INTEGER PRIMARY KEY, check_id TEXT NOT NULL REFERENCES rest_checks(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id), description TEXT NOT NULL, qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0), vat_bp INTEGER NOT NULL DEFAULT 1500 CHECK (vat_bp BETWEEN 0 AND 10000),
  revenue_account_id INTEGER NOT NULL REFERENCES accounts(id), station TEXT NOT NULL DEFAULT 'kitchen', note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered','sent','ready','served','void')),
  sent_at TEXT, ready_at TEXT, void_reason TEXT, voided_by TEXT, void_waste INTEGER NOT NULL DEFAULT 0 CHECK (void_waste IN (0,1)),
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  discount_kind TEXT NOT NULL DEFAULT 'discount' CHECK (discount_kind IN ('discount','comp','staff')), discount_approved_by TEXT,
  UNIQUE (check_id, line_no)
);
CREATE INDEX idx_check_lines_kds ON rest_check_lines(status, station);
CREATE TRIGGER trg_cline_ins BEFORE INSERT ON rest_check_lines WHEN (SELECT status FROM rest_checks WHERE id = NEW.check_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot add lines to a closed check'); END;
CREATE TRIGGER trg_cline_upd BEFORE UPDATE ON rest_check_lines WHEN (SELECT status FROM rest_checks WHERE id = OLD.check_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of a closed check'); END;
CREATE TRIGGER trg_cline_del BEFORE DELETE ON rest_check_lines WHEN (SELECT status FROM rest_checks WHERE id = OLD.check_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot delete lines of a closed check'); END;
CREATE TRIGGER trg_cline_scope BEFORE INSERT ON rest_check_lines
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> (SELECT company_id FROM rest_checks WHERE id = NEW.check_id)
  OR (SELECT company_id FROM accounts WHERE id = NEW.revenue_account_id) <> (SELECT company_id FROM rest_checks WHERE id = NEW.check_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: item or account belongs to another company'); END;

CREATE TABLE rest_payments (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  check_id TEXT NOT NULL REFERENCES rest_checks(id), shift_id TEXT NOT NULL REFERENCES rest_shifts(id),
  method TEXT NOT NULL CHECK (method IN ('cash','card','delivery','prepaid')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),                           -- applied to the bill
  tendered_minor INTEGER NOT NULL DEFAULT 0, tip_minor INTEGER NOT NULL DEFAULT 0 CHECK (tip_minor >= 0),
  reference TEXT NOT NULL DEFAULT '', prepaid_id TEXT REFERENCES rest_prepaid(id),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','void')),
  created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE INDEX idx_rpay_shift ON rest_payments(shift_id, status);
CREATE TRIGGER trg_rpay_scope BEFORE INSERT ON rest_payments
WHEN (SELECT branch_id FROM rest_checks WHERE id = NEW.check_id) <> NEW.branch_id OR (SELECT branch_id FROM rest_shifts WHERE id = NEW.shift_id) <> NEW.branch_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: check or shift belongs to another branch'); END;
CREATE TRIGGER trg_rpay_frozen BEFORE UPDATE ON rest_payments WHEN OLD.status = 'void' OR NEW.amount_minor <> OLD.amount_minor OR NEW.method <> OLD.method OR NEW.check_id <> OLD.check_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be changed — void the check instead'); END;
CREATE TRIGGER trg_rpay_no_delete BEFORE DELETE ON rest_payments BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be deleted'); END;

-- ingredient usage derived from recipes; consumed from stock when the shift's Z-report is run
CREATE TABLE rest_consumption (
  id INTEGER PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  check_id TEXT NOT NULL REFERENCES rest_checks(id), line_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id), qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), kind TEXT NOT NULL CHECK (kind IN ('sale','void')),
  posted_shift_id TEXT REFERENCES rest_shifts(id), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE INDEX idx_rcons_open ON rest_consumption(company_id, branch_id, posted_shift_id);
CREATE TABLE rest_usage_shortfalls (
  id INTEGER PRIMARY KEY, shift_id TEXT NOT NULL REFERENCES rest_shifts(id), item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), est_value_minor INTEGER NOT NULL DEFAULT 0
);

-- ───────────── tips, waste ─────────────
CREATE TABLE rest_tip_distributions (
  id INTEGER PRIMARY KEY, shift_id TEXT NOT NULL REFERENCES rest_shifts(id), employee_id INTEGER NOT NULL REFERENCES employees(id),
  points INTEGER NOT NULL CHECK (points > 0), amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')), paid_entry_id TEXT REFERENCES journal_entries(id), paid_at TEXT,
  UNIQUE (shift_id, employee_id)
);
CREATE TRIGGER trg_tipdist_scope BEFORE INSERT ON rest_tip_distributions
WHEN (SELECT company_id FROM employees WHERE id = NEW.employee_id) <> (SELECT company_id FROM rest_shifts WHERE id = NEW.shift_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: employee belongs to another company'); END;
CREATE TABLE rest_waste (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  item_id INTEGER NOT NULL REFERENCES items(id),
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), value_minor INTEGER NOT NULL CHECK (value_minor >= 0),
  reason TEXT NOT NULL CHECK (reason IN ('spoilage','prep_trim','breakage','expired','theft','other')), waste_date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  entry_id TEXT REFERENCES journal_entries(id), created_by TEXT NOT NULL,
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE TRIGGER trg_waste_scope BEFORE INSERT ON rest_waste
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: item belongs to another company'); END;

-- hlc stamping for the new master tables (outbox capture comes with the sync SPECS, phase 7)
CREATE TRIGGER trg_dining_sections_hlc AFTER UPDATE ON dining_sections WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE dining_sections SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_dining_tables_hlc AFTER UPDATE ON dining_tables WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE dining_tables SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_menu_categories_hlc AFTER UPDATE ON menu_categories WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE menu_categories SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_recipes_hlc AFTER UPDATE ON recipes WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE recipes SET hlc = hlc_now() WHERE id = NEW.id; END;


-- the seeding above is deterministic on every device, so it is not user activity: keep it out of the sync outbox
DELETE FROM sync_outbox WHERE state = 'capture' AND entity IN ('account','cost_center','branch','employee')
  AND idempotency_key NOT IN (SELECT idempotency_key FROM _outbox_before);
DROP TABLE _outbox_before;
