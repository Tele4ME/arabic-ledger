-- @migrate:rebuild
-- 008_employees_branch_defaults.sql — core pieces that used to ride along with the restaurant migration (roadmap step 0.4).
--   employees : rebuilt with company_id/uid/branch_id (B left it global: code UNIQUE across companies, no scope). Payroll needs this with or without a plugin.
--   branches  : carry a default warehouse + cost centre (every business type with more than one location needs them).
-- Seeds nothing but the MAIN cost centre and the HQ branch links.

CREATE TEMP TABLE _outbox_before AS SELECT idempotency_key FROM sync_outbox;

-- ───────────── employees: company scope (rebuild; payroll tables reference employees(id) by name and keep working) ─────────────
CREATE TABLE employees_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT REFERENCES branches(id),                                            -- home branch; NULL = head office / any
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  hire_date TEXT NOT NULL, termination_date TEXT,
  country TEXT NOT NULL DEFAULT 'SA',
  is_national INTEGER NOT NULL DEFAULT 0 CHECK (is_national IN (0,1)),
  basic_minor INTEGER NOT NULL CHECK (basic_minor >= 0),
  housing_minor INTEGER NOT NULL DEFAULT 0 CHECK (housing_minor >= 0),
  transport_minor INTEGER NOT NULL DEFAULT 0 CHECK (transport_minor >= 0),
  other_minor INTEGER NOT NULL DEFAULT 0 CHECK (other_minor >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  cost_center_id INTEGER REFERENCES cost_centers(id),                                -- kitchen / dining room / bar → labour by department
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO employees_new(id,uid,company_id,code,name_ar,name_en,hire_date,termination_date,country,is_national,basic_minor,housing_minor,transport_minor,other_minor,is_active)
  SELECT id, ulid(), (SELECT id FROM companies ORDER BY code LIMIT 1), code,name_ar,name_en,hire_date,termination_date,country,is_national,basic_minor,housing_minor,transport_minor,other_minor,is_active
  FROM employees ORDER BY id;
DROP TABLE employees;
ALTER TABLE employees_new RENAME TO employees;
CREATE TRIGGER trg_employees_hlc AFTER UPDATE ON employees WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE employees SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_employees_scope_immutable BEFORE UPDATE OF company_id ON employees
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company of an employee can never change'); END;

-- ───────────── branches carry the old location's warehouse + cost center ─────────────
ALTER TABLE branches ADD COLUMN warehouse_id INTEGER REFERENCES warehouses(id);
ALTER TABLE branches ADD COLUMN cost_center_id INTEGER REFERENCES cost_centers(id);

INSERT INTO cost_centers(company_id, branch_id, code, name_ar, name_en)
  SELECT c.id, NULL, 'MAIN', 'الفرع الرئيسي', 'Main location' FROM companies c
  WHERE NOT EXISTS (SELECT 1 FROM cost_centers x WHERE x.company_id = c.id AND x.code = 'MAIN');
UPDATE branches SET
  warehouse_id   = (SELECT w.id FROM warehouses w WHERE w.company_id = branches.company_id AND w.code = 'MAIN'),
  cost_center_id = (SELECT k.id FROM cost_centers k WHERE k.company_id = branches.company_id AND k.code = 'MAIN')
  WHERE code = 'HQ';

-- seeding is deterministic on every device, so it is not user activity: keep it out of the sync outbox
DELETE FROM sync_outbox WHERE state = 'capture' AND entity IN ('cost_center','branch','employee')
  AND idempotency_key NOT IN (SELECT idempotency_key FROM _outbox_before);
DROP TABLE _outbox_before;
