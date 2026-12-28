-- plugins/clinic/001_clinic.sql — clinic administration and billing (roadmap step 0.21).
-- ADMINISTRATIVE ONLY: no diagnoses, prescriptions, lab results or clinical notes are stored. A visit records who, when, which services, and the bill.
-- Master data: INTEGER id + uid + company_id. Transactional rows (appointments, visits): ULID + company/branch scope. Quantities milli, money minor units.

CREATE TEMP TABLE _outbox_before AS SELECT idempotency_key FROM sync_outbox;
INSERT INTO accounts(company_id, code, name_ar, name_en, type, parent_id, is_postable)
  SELECT c.id, v.code, v.name_ar, v.name_en, v.type, (SELECT id FROM accounts p WHERE p.company_id = c.id AND p.code = v.parent_code), 1
  FROM companies c
  JOIN (SELECT '4104' AS code, 'إيرادات الكشف والاستشارات' AS name_ar, 'Consultation revenue' AS name_en, 'revenue' AS type, '4' AS parent_code
        UNION ALL SELECT '4105','إيرادات الإجراءات والعلاجات','Procedures & treatment revenue','revenue','4'
        UNION ALL SELECT '4106','مبيعات الأدوية والمستلزمات','Pharmacy & supplies sales','revenue','4') v
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);

CREATE TABLE clinic_doctors (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  name_ar TEXT NOT NULL, name_en TEXT, specialty TEXT NOT NULL DEFAULT '', employee_id INTEGER REFERENCES employees(id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now())
);
CREATE TABLE clinic_patients (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  file_no TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT, birth_date TEXT, gender TEXT CHECK (gender IN ('male','female')),
  phone TEXT, national_id TEXT, contact_id INTEGER REFERENCES contacts(id),            -- the customer account the patient is billed through
  insurer_contact_id INTEGER REFERENCES contacts(id),                                  -- default payer when an insurance company pays
  notes TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, file_no)
);
CREATE INDEX idx_patient_name ON clinic_patients(company_id, name_ar);
CREATE INDEX idx_patient_phone ON clinic_patients(company_id, phone);
CREATE TABLE clinic_services (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id),                                -- the billable item (name, price, VAT, revenue account live there)
  category TEXT NOT NULL CHECK (category IN ('consultation','procedure','pharmacy')),
  duration_min INTEGER NOT NULL DEFAULT 15 CHECK (duration_min BETWEEN 5 AND 480),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);

CREATE TABLE clinic_appointments (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()), branch_id TEXT NOT NULL DEFAULT (current_branch()), terminal_id TEXT DEFAULT (current_terminal()),
  patient_id INTEGER NOT NULL REFERENCES clinic_patients(id), doctor_id INTEGER NOT NULL REFERENCES clinic_doctors(id),
  start_at TEXT NOT NULL, end_at TEXT NOT NULL CHECK (end_at > start_at),            -- local wall-clock "YYYY-MM-DDTHH:MM"
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','arrived','completed','cancelled','no_show')),
  created_by TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE INDEX idx_appt_doctor ON clinic_appointments(doctor_id, start_at);
CREATE INDEX idx_appt_day ON clinic_appointments(company_id, branch_id, start_at);
CREATE TRIGGER trg_appt_scope BEFORE INSERT ON clinic_appointments
WHEN (SELECT company_id FROM clinic_patients WHERE id = NEW.patient_id) <> NEW.company_id OR (SELECT company_id FROM clinic_doctors WHERE id = NEW.doctor_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: patient or doctor belongs to another company'); END;
CREATE TRIGGER trg_appt_transition BEFORE UPDATE OF status ON clinic_appointments
WHEN NEW.status <> OLD.status AND NOT (
  (OLD.status = 'booked' AND NEW.status IN ('arrived','cancelled','no_show')) OR (OLD.status = 'arrived' AND NEW.status IN ('completed','cancelled')))
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: invalid appointment status transition'); END;

CREATE TABLE clinic_visits (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()), branch_id TEXT NOT NULL DEFAULT (current_branch()), terminal_id TEXT DEFAULT (current_terminal()),
  number TEXT NOT NULL, patient_id INTEGER NOT NULL REFERENCES clinic_patients(id), doctor_id INTEGER NOT NULL REFERENCES clinic_doctors(id),
  appointment_id TEXT REFERENCES clinic_appointments(id), visit_date TEXT NOT NULL,
  payer_contact_id INTEGER NOT NULL REFERENCES contacts(id),                           -- who is billed: the patient's account or an insurer
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','invoiced','cancelled')),
  invoice_id TEXT, notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
  UNIQUE (company_id, number)
);
CREATE INDEX idx_visit_patient ON clinic_visits(patient_id, visit_date);
CREATE TRIGGER trg_visit_scope BEFORE INSERT ON clinic_visits
WHEN (SELECT company_id FROM clinic_patients WHERE id = NEW.patient_id) <> NEW.company_id OR (SELECT company_id FROM clinic_doctors WHERE id = NEW.doctor_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: patient or doctor belongs to another company'); END;
CREATE TRIGGER trg_visit_frozen BEFORE UPDATE ON clinic_visits WHEN OLD.status IN ('invoiced','cancelled')
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: an invoiced or cancelled visit cannot be changed'); END;
CREATE TRIGGER trg_visit_transition BEFORE UPDATE OF status ON clinic_visits
WHEN NEW.status <> OLD.status AND NOT ((OLD.status = 'open' AND NEW.status IN ('completed','cancelled')) OR (OLD.status = 'completed' AND NEW.status IN ('invoiced','open')))
BEGIN SELECT RAISE(ABORT, 'LEDGER_BAD_STATE: invalid visit status transition'); END;
CREATE TRIGGER trg_visit_no_delete BEFORE DELETE ON clinic_visits BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: visits are never deleted'); END;

CREATE TABLE clinic_visit_lines (
  id INTEGER PRIMARY KEY, visit_id TEXT NOT NULL REFERENCES clinic_visits(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id), description TEXT NOT NULL,
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0), discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  UNIQUE (visit_id, line_no)
);
CREATE TRIGGER trg_vline_open BEFORE INSERT ON clinic_visit_lines WHEN (SELECT status FROM clinic_visits WHERE id = NEW.visit_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: lines can only be added to an open visit'); END;
CREATE TRIGGER trg_vline_upd BEFORE UPDATE ON clinic_visit_lines WHEN (SELECT status FROM clinic_visits WHERE id = OLD.visit_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: lines can only be changed on an open visit'); END;
CREATE TRIGGER trg_vline_del BEFORE DELETE ON clinic_visit_lines WHEN (SELECT status FROM clinic_visits WHERE id = OLD.visit_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: lines can only be removed from an open visit'); END;

CREATE TRIGGER trg_clinic_doctors_hlc AFTER UPDATE ON clinic_doctors WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE clinic_doctors SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_clinic_patients_hlc AFTER UPDATE ON clinic_patients WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE clinic_patients SET hlc = hlc_now() WHERE id = NEW.id; END;

DELETE FROM sync_outbox WHERE state = 'capture' AND entity = 'account' AND idempotency_key NOT IN (SELECT idempotency_key FROM _outbox_before);
DROP TABLE _outbox_before;
