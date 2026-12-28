-- @migrate:rebuild
-- 006_multi_entity_uuid.sql — multi-company / multi-branch, collision-free ULID keys, sync outbox.
-- Runner contract: files starting with "-- @migrate:rebuild" run with foreign_keys=OFF (outside the tx PRAGMA limitation),
-- then PRAGMA foreign_key_check must be empty. Requires app-registered SQL functions:
--   ulid() · hlc_now() · current_company() · current_branch() · current_terminal() · sync_applying()
--
-- ID POLICY
--   transactional rows (journal_entries, invoices, payments, payment_allocations, stock_moves, commercial_documents): id TEXT = ULID
--   child lines (journal_lines, invoice_lines, commercial_document_lines): local INTEGER id; global identity = (parent ULID, line_no)
--   master data (accounts, contacts, items, warehouses, cost_centers, fiscal_years): local INTEGER id + uid ULID (wire identity)

CREATE TABLE companies (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  code TEXT NOT NULL UNIQUE,
  legal_name_ar TEXT NOT NULL, legal_name_en TEXT,
  vat_number TEXT, cr_number TEXT,
  base_currency TEXT NOT NULL REFERENCES currencies(code),
  country TEXT NOT NULL DEFAULT 'SA',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now())
);
CREATE TABLE branches (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT, address TEXT,
  kind TEXT NOT NULL DEFAULT 'retail' CHECK (kind IN ('head_office','retail','restaurant','warehouse','office')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);
CREATE TABLE terminals (            -- one row per physical till / POS / back-office PC; code is part of every document number
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  code TEXT NOT NULL, name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'back_office' CHECK (kind IN ('back_office','cashier','restaurant','kitchen','pole')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE TABLE user_access (          -- which (company, branch) a user may open; branch_id NULL = every branch of that company
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL, company_id TEXT NOT NULL REFERENCES companies(id), branch_id TEXT REFERENCES branches(id)
);
CREATE UNIQUE INDEX idx_user_access ON user_access(user_id, company_id, COALESCE(branch_id, ''));

CREATE TEMP TABLE _m AS SELECT ulid() AS company_id, ulid() AS branch_id, ulid() AS terminal_id;
INSERT INTO companies(id, code, legal_name_ar, vat_number, base_currency)
  SELECT company_id, 'MAIN',
         COALESCE(NULLIF((SELECT value FROM settings WHERE key='company_name'), ''), 'الشركة الرئيسية'),
         NULLIF((SELECT value FROM settings WHERE key='company_vat'), ''),
         COALESCE((SELECT value FROM settings WHERE key='base_currency'), 'SAR') FROM _m;
INSERT INTO branches(id, company_id, code, name_ar, name_en, kind) SELECT branch_id, company_id, 'HQ', 'المركز الرئيسي', 'Head office', 'head_office' FROM _m;
INSERT INTO terminals(id, company_id, branch_id, code, name, kind) SELECT terminal_id, company_id, branch_id, 'T01', 'Back office 1', 'back_office' FROM _m;

-- per-company settings (account mapping, VAT, company name…). `settings` stays as DEVICE-level config (device_id, sync_mode, backup_dir…)
CREATE TABLE company_settings (
  company_id TEXT NOT NULL REFERENCES companies(id), key TEXT NOT NULL, value TEXT NOT NULL,
  hlc TEXT NOT NULL DEFAULT (hlc_now()), PRIMARY KEY (company_id, key)
);
INSERT INTO company_settings(company_id, key, value)
  SELECT (SELECT company_id FROM _m), key, value FROM settings WHERE key NOT IN ('backup_dir','backup_keep');
INSERT OR REPLACE INTO settings(key, value) SELECT 'terminal_id', terminal_id FROM _m;
INSERT OR REPLACE INTO settings(key, value) VALUES ('sync_mode', 'offline_only');

-- ───────────── drop everything that mentions a rebuilt table (rename-safe order) ─────────────
DROP VIEW v_invoice_balances;
DROP TRIGGER trg_lines_ins_draft_only; DROP TRIGGER trg_lines_upd_draft_only; DROP TRIGGER trg_lines_del_draft_only;
DROP TRIGGER trg_lines_ins_account_ok; DROP TRIGGER trg_lines_upd_account_ok;
DROP TRIGGER trg_entry_post_gate; DROP TRIGGER trg_entry_posted_no_update; DROP TRIGGER trg_entry_posted_no_delete;
DROP TRIGGER trg_moves_no_update; DROP TRIGGER trg_moves_no_delete;
DROP TRIGGER trg_inv_frozen; DROP TRIGGER trg_inv_no_delete;
DROP TRIGGER trg_invl_ins; DROP TRIGGER trg_invl_upd; DROP TRIGGER trg_invl_del;
DROP TRIGGER trg_pay_frozen; DROP TRIGGER trg_pay_no_delete;
DROP TRIGGER trg_alloc_no_update; DROP TRIGGER trg_alloc_no_delete; DROP TRIGGER trg_alloc_invoice_issued;
DROP TRIGGER trg_alloc_payment_cap; DROP TRIGGER trg_alloc_invoice_cap;
DROP TRIGGER trg_payslip_frozen; DROP TRIGGER trg_payslip_no_delete;

-- old-int → new-ULID maps
CREATE TEMP TABLE _je(old INTEGER PRIMARY KEY, new TEXT NOT NULL);
CREATE TEMP TABLE _inv(old INTEGER PRIMARY KEY, new TEXT NOT NULL);
CREATE TEMP TABLE _pay(old INTEGER PRIMARY KEY, new TEXT NOT NULL);
CREATE TEMP TABLE _doc(old INTEGER PRIMARY KEY, new TEXT NOT NULL);
INSERT INTO _je  SELECT id, ulid() FROM journal_entries ORDER BY id;
INSERT INTO _inv SELECT id, ulid() FROM invoices ORDER BY id;
INSERT INTO _pay SELECT id, ulid() FROM payments ORDER BY id;
INSERT INTO _doc SELECT id, ulid() FROM commercial_documents ORDER BY id;

-- ───────────── users (new roles) ─────────────
CREATE TABLE users_new (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','accountant','sales','purchasing','viewer','branch_manager','cashier','waiter','kitchen')),
  password_hash TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO users_new SELECT * FROM users;
INSERT INTO user_access(user_id, company_id, branch_id) SELECT id, (SELECT company_id FROM _m), NULL FROM users;

-- ───────────── master data: company-scoped codes + uid ─────────────
CREATE TABLE accounts_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  parent_id INTEGER REFERENCES accounts(id),
  is_postable INTEGER NOT NULL DEFAULT 1 CHECK (is_postable IN (0,1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO accounts_new(id,uid,company_id,code,name_ar,name_en,type,parent_id,is_postable,is_active,created_at)
  SELECT id, ulid(), (SELECT company_id FROM _m), code,name_ar,name_en,type,parent_id,is_postable,is_active,created_at FROM accounts ORDER BY id;

CREATE TABLE cost_centers_new (       -- departments / profit centers; optionally pinned to one branch
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT REFERENCES branches(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  kind TEXT NOT NULL DEFAULT 'department' CHECK (kind IN ('department','profit_center')),
  parent_id INTEGER REFERENCES cost_centers(id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO cost_centers_new(id,uid,company_id,code,name_ar,name_en,parent_id)
  SELECT id, ulid(), (SELECT company_id FROM _m), code,name_ar,name_en,parent_id FROM cost_centers ORDER BY id;

CREATE TABLE contacts_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  kind TEXT NOT NULL CHECK (kind IN ('customer','supplier','both')),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT, vat_number TEXT, phone TEXT, email TEXT, address TEXT,
  credit_limit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_minor >= 0),
  payment_terms_days INTEGER NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO contacts_new(id,uid,company_id,kind,code,name_ar,name_en,vat_number,phone,email,address,credit_limit_minor,payment_terms_days,is_active,created_at)
  SELECT id, ulid(), (SELECT company_id FROM _m), kind,code,name_ar,name_en,vat_number,phone,email,address,credit_limit_minor,payment_terms_days,is_active,created_at FROM contacts ORDER BY id;

CREATE TABLE warehouses_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  branch_id TEXT REFERENCES branches(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, code)
);
INSERT INTO warehouses_new(id,uid,company_id,branch_id,code,name_ar,name_en,is_active)
  SELECT id, ulid(), (SELECT company_id FROM _m), (SELECT branch_id FROM _m), code,name_ar,name_en,is_active FROM warehouses ORDER BY id;

CREATE TABLE items_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  sku TEXT NOT NULL, barcode TEXT, name_ar TEXT NOT NULL, name_en TEXT,
  unit TEXT NOT NULL DEFAULT 'pcs',
  is_stock INTEGER NOT NULL DEFAULT 1 CHECK (is_stock IN (0,1)),
  sale_price_minor INTEGER NOT NULL DEFAULT 0 CHECK (sale_price_minor >= 0),
  vat_bp INTEGER NOT NULL DEFAULT 1500 CHECK (vat_bp BETWEEN 0 AND 10000),
  revenue_account_id INTEGER REFERENCES accounts(id), expense_account_id INTEGER REFERENCES accounts(id),
  reorder_point_milli INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point_milli >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, sku), UNIQUE (company_id, barcode)
);
INSERT INTO items_new(id,uid,company_id,sku,barcode,name_ar,name_en,unit,is_stock,sale_price_minor,vat_bp,revenue_account_id,expense_account_id,reorder_point_milli,is_active,created_at)
  SELECT id, ulid(), (SELECT company_id FROM _m), sku,barcode,name_ar,name_en,unit,is_stock,sale_price_minor,vat_bp,revenue_account_id,expense_account_id,reorder_point_milli,is_active,created_at FROM items ORDER BY id;

CREATE TABLE fiscal_years_new (
  id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  CHECK (end_date > start_date), UNIQUE (company_id, name)
);
INSERT INTO fiscal_years_new(id,uid,company_id,name,start_date,end_date,status)
  SELECT id, ulid(), (SELECT company_id FROM _m), name,start_date,end_date,status FROM fiscal_years ORDER BY id;

-- numbering is per (company, terminal): two offline tills can never mint the same document number
CREATE TABLE sequences_new (
  company_id TEXT NOT NULL, terminal_id TEXT NOT NULL, name TEXT NOT NULL, next_value INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (company_id, terminal_id, name)
);
INSERT INTO sequences_new SELECT (SELECT company_id FROM _m), (SELECT terminal_id FROM _m), name, next_value FROM sequences;

-- ───────────── ledger ─────────────
CREATE TABLE journal_entries_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  entry_no TEXT NOT NULL, entry_date TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  source_type TEXT, source_id TEXT,
  reversal_of_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_at TEXT,
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, entry_no),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO journal_entries_new(id,company_id,branch_id,terminal_id,entry_no,entry_date,description,status,fiscal_year_id,source_type,source_id,reversal_of_id,created_by,created_at,posted_at)
  SELECT m.new, (SELECT company_id FROM _m), (SELECT branch_id FROM _m), (SELECT terminal_id FROM _m),
         e.entry_no,e.entry_date,e.description,e.status,e.fiscal_year_id,e.source_type,
         CASE WHEN e.source_id IS NULL THEN NULL
              WHEN e.source_type IN ('sales_invoice','purchase_invoice','sales_return','purchase_return','invoice','sales','purchase') THEN COALESCE((SELECT new FROM _inv WHERE old=e.source_id), CAST(e.source_id AS TEXT))
              WHEN e.source_type IN ('receipt','payment') THEN COALESCE((SELECT new FROM _pay WHERE old=e.source_id), CAST(e.source_id AS TEXT))
              WHEN e.source_type='reversal' THEN COALESCE((SELECT new FROM _je WHERE old=e.source_id), CAST(e.source_id AS TEXT))
              ELSE CAST(e.source_id AS TEXT) END,
         (SELECT new FROM _je WHERE old=e.reversal_of_id), e.created_by,e.created_at,e.posted_at
  FROM journal_entries e JOIN _je m ON m.old=e.id ORDER BY e.id;

CREATE TABLE journal_lines_new (
  id INTEGER PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  cost_center_id INTEGER REFERENCES cost_centers(id),
  debit_minor INTEGER NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  orig_currency TEXT REFERENCES currencies(code), orig_amount_minor INTEGER, fx_rate_e8 INTEGER,
  memo TEXT NOT NULL DEFAULT '',
  UNIQUE (entry_id, line_no),
  CHECK ((debit_minor > 0 AND credit_minor = 0) OR (debit_minor = 0 AND credit_minor > 0))
);
INSERT INTO journal_lines_new(id,entry_id,line_no,account_id,cost_center_id,debit_minor,credit_minor,orig_currency,orig_amount_minor,fx_rate_e8,memo)
  SELECT l.id, m.new, l.line_no,l.account_id,l.cost_center_id,l.debit_minor,l.credit_minor,l.orig_currency,l.orig_amount_minor,l.fx_rate_e8,l.memo
  FROM journal_lines l JOIN _je m ON m.old=l.entry_id ORDER BY l.id;

-- ───────────── commercial ─────────────
CREATE TABLE invoices_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  kind TEXT NOT NULL CHECK (kind IN ('sales','purchase','sales_return','purchase_return')),
  number TEXT NOT NULL,
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  issue_date TEXT NOT NULL, due_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','void')),
  currency TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_e8 INTEGER NOT NULL DEFAULT 100000000 CHECK (fx_rate_e8 > 0),
  subtotal_minor INTEGER NOT NULL DEFAULT 0, vat_minor INTEGER NOT NULL DEFAULT 0,
  total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  base_subtotal_minor INTEGER, base_vat_minor INTEGER, base_total_minor INTEGER,
  related_invoice_id TEXT REFERENCES invoices(id),
  journal_entry_id TEXT REFERENCES journal_entries(id),
  qr_base64 TEXT, notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  issued_at TEXT,
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO invoices_new(id,company_id,branch_id,terminal_id,kind,number,contact_id,issue_date,due_date,status,currency,fx_rate_e8,subtotal_minor,vat_minor,total_minor,base_subtotal_minor,base_vat_minor,base_total_minor,related_invoice_id,journal_entry_id,qr_base64,notes,created_by,created_at,issued_at)
  SELECT m.new,(SELECT company_id FROM _m),(SELECT branch_id FROM _m),(SELECT terminal_id FROM _m),
         i.kind,i.number,i.contact_id,i.issue_date,i.due_date,i.status,i.currency,i.fx_rate_e8,i.subtotal_minor,i.vat_minor,i.total_minor,i.base_subtotal_minor,i.base_vat_minor,i.base_total_minor,
         (SELECT new FROM _inv WHERE old=i.related_invoice_id),(SELECT new FROM _je WHERE old=i.journal_entry_id),i.qr_base64,i.notes,i.created_by,i.created_at,i.issued_at
  FROM invoices i JOIN _inv m ON m.old=i.id ORDER BY i.id;

CREATE TABLE invoice_lines_new (
  id INTEGER PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL, item_id INTEGER REFERENCES items(id), description TEXT NOT NULL,
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  vat_bp INTEGER NOT NULL DEFAULT 1500 CHECK (vat_bp BETWEEN 0 AND 10000),
  net_minor INTEGER NOT NULL, vat_minor INTEGER NOT NULL, total_minor INTEGER NOT NULL,
  account_id INTEGER REFERENCES accounts(id), warehouse_id INTEGER REFERENCES warehouses(id), unit_cost_minor INTEGER,
  UNIQUE (invoice_id, line_no)
);
INSERT INTO invoice_lines_new(id,invoice_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp,vat_bp,net_minor,vat_minor,total_minor,account_id,warehouse_id,unit_cost_minor)
  SELECT l.id,m.new,l.line_no,l.item_id,l.description,l.qty_milli,l.unit_price_minor,l.discount_bp,l.vat_bp,l.net_minor,l.vat_minor,l.total_minor,l.account_id,l.warehouse_id,l.unit_cost_minor
  FROM invoice_lines l JOIN _inv m ON m.old=l.invoice_id ORDER BY l.id;

CREATE TABLE payments_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  kind TEXT NOT NULL CHECK (kind IN ('receipt','payment')),
  number TEXT NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id),
  pay_date TEXT NOT NULL, method TEXT NOT NULL CHECK (method IN ('cash','bank','card','cheque')),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  currency TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_e8 INTEGER NOT NULL DEFAULT 100000000 CHECK (fx_rate_e8 > 0),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  base_amount_minor INTEGER NOT NULL CHECK (base_amount_minor > 0),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','void')),
  journal_entry_id TEXT REFERENCES journal_entries(id),
  notes TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO payments_new(id,company_id,branch_id,terminal_id,kind,number,contact_id,pay_date,method,account_id,currency,fx_rate_e8,amount_minor,base_amount_minor,status,journal_entry_id,notes,created_by,created_at)
  SELECT m.new,(SELECT company_id FROM _m),(SELECT branch_id FROM _m),(SELECT terminal_id FROM _m),
         p.kind,p.number,p.contact_id,p.pay_date,p.method,p.account_id,p.currency,p.fx_rate_e8,p.amount_minor,p.base_amount_minor,p.status,(SELECT new FROM _je WHERE old=p.journal_entry_id),p.notes,p.created_by,p.created_at
  FROM payments p JOIN _pay m ON m.old=p.id ORDER BY p.id;

CREATE TABLE payment_allocations_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  payment_id TEXT NOT NULL REFERENCES payments(id),
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  base_relieved_minor INTEGER NOT NULL CHECK (base_relieved_minor >= 0),
  hlc TEXT NOT NULL DEFAULT (hlc_now())
);
INSERT INTO payment_allocations_new(id,company_id,branch_id,payment_id,invoice_id,amount_minor,base_relieved_minor)
  SELECT ulid(),(SELECT company_id FROM _m),(SELECT branch_id FROM _m),(SELECT new FROM _pay WHERE old=a.payment_id),(SELECT new FROM _inv WHERE old=a.invoice_id),a.amount_minor,a.base_relieved_minor
  FROM payment_allocations a ORDER BY a.id;

CREATE TABLE stock_moves_new (        -- == "inventory_moves" (view below keeps that name available)
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  item_id INTEGER NOT NULL REFERENCES items(id), warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  move_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('purchase','sale','sale_return','purchase_return','transfer_in','transfer_out','adjustment','reversal')),
  qty_milli INTEGER NOT NULL CHECK (qty_milli <> 0), value_minor INTEGER NOT NULL,
  source_type TEXT, source_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO stock_moves_new(id,company_id,branch_id,terminal_id,item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id,created_at)
  SELECT ulid(),(SELECT company_id FROM _m),(SELECT branch_id FROM _m),(SELECT terminal_id FROM _m),
         s.item_id,s.warehouse_id,s.move_date,s.kind,s.qty_milli,s.value_minor,s.source_type,
         CASE WHEN s.source_id IS NULL THEN NULL
              WHEN s.source_type IN ('invoice','void:invoice') THEN COALESCE((SELECT new FROM _inv WHERE old=s.source_id), CAST(s.source_id AS TEXT))
              ELSE CAST(s.source_id AS TEXT) END, s.created_at
  FROM stock_moves s ORDER BY s.id;

CREATE TABLE commercial_documents_new (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  kind TEXT NOT NULL CHECK (kind IN ('sales_quotation','sales_order','purchase_order')),
  number TEXT NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id),
  doc_date TEXT NOT NULL, valid_until TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','converted','cancelled')),
  currency TEXT NOT NULL REFERENCES currencies(code), fx_rate_e8 INTEGER NOT NULL DEFAULT 100000000,
  notes TEXT NOT NULL DEFAULT '', converted_to_kind TEXT, converted_to_id TEXT,
  source_document_id TEXT REFERENCES commercial_documents(id),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  hlc TEXT NOT NULL DEFAULT (hlc_now()),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
INSERT INTO commercial_documents_new(id,company_id,branch_id,terminal_id,kind,number,contact_id,doc_date,valid_until,status,currency,fx_rate_e8,notes,converted_to_kind,converted_to_id,source_document_id,created_by,created_at)
  SELECT m.new,(SELECT company_id FROM _m),(SELECT branch_id FROM _m),(SELECT terminal_id FROM _m),
         d.kind,d.number,d.contact_id,d.doc_date,d.valid_until,d.status,d.currency,d.fx_rate_e8,d.notes,d.converted_to_kind,
         CASE WHEN d.converted_to_id IS NULL THEN NULL WHEN d.converted_to_kind LIKE '%order%' OR d.converted_to_kind LIKE '%quotation%' THEN COALESCE((SELECT new FROM _doc WHERE old=d.converted_to_id), CAST(d.converted_to_id AS TEXT))
              ELSE COALESCE((SELECT new FROM _inv WHERE old=d.converted_to_id), CAST(d.converted_to_id AS TEXT)) END,
         (SELECT new FROM _doc WHERE old=d.source_document_id), d.created_by,d.created_at
  FROM commercial_documents d JOIN _doc m ON m.old=d.id ORDER BY d.id;
CREATE TABLE commercial_document_lines_new (
  id INTEGER PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES commercial_documents(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL, item_id INTEGER REFERENCES items(id), description TEXT NOT NULL,
  qty_milli INTEGER NOT NULL CHECK (qty_milli > 0), unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  discount_bp INTEGER NOT NULL DEFAULT 0, vat_bp INTEGER NOT NULL DEFAULT 1500,
  account_id INTEGER REFERENCES accounts(id), warehouse_id INTEGER REFERENCES warehouses(id),
  UNIQUE (document_id, line_no)
);
INSERT INTO commercial_document_lines_new(id,document_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp,vat_bp,account_id,warehouse_id)
  SELECT l.id,m.new,l.line_no,l.item_id,l.description,l.qty_milli,l.unit_price_minor,l.discount_bp,l.vat_bp,l.account_id,l.warehouse_id
  FROM commercial_document_lines l JOIN _doc m ON m.old=l.document_id ORDER BY l.id;

-- ───────────── assets / payroll columns that point at journal entries ─────────────
CREATE TABLE fixed_assets_new (
  id INTEGER PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  code TEXT NOT NULL, name_ar TEXT NOT NULL, name_en TEXT, acquisition_date TEXT NOT NULL,
  cost_minor INTEGER NOT NULL CHECK (cost_minor > 0), salvage_minor INTEGER NOT NULL DEFAULT 0 CHECK (salvage_minor >= 0),
  life_months INTEGER NOT NULL CHECK (life_months > 0),
  method TEXT NOT NULL DEFAULT 'straight_line' CHECK (method IN ('straight_line','declining')),
  declining_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (declining_rate_bp BETWEEN 0 AND 10000),
  asset_account_id INTEGER NOT NULL REFERENCES accounts(id),
  accumulated_account_id INTEGER NOT NULL REFERENCES accounts(id),
  expense_account_id INTEGER NOT NULL REFERENCES accounts(id),
  accumulated_minor INTEGER NOT NULL DEFAULT 0 CHECK (accumulated_minor >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disposed')),
  disposed_date TEXT,
  acquisition_entry_id TEXT REFERENCES journal_entries(id), disposal_entry_id TEXT REFERENCES journal_entries(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, code),
  CHECK (salvage_minor < cost_minor), CHECK (accumulated_minor <= cost_minor - salvage_minor)
);
INSERT INTO fixed_assets_new(id,company_id,code,name_ar,name_en,acquisition_date,cost_minor,salvage_minor,life_months,method,declining_rate_bp,asset_account_id,accumulated_account_id,expense_account_id,accumulated_minor,status,disposed_date,acquisition_entry_id,disposal_entry_id,created_at)
  SELECT id,(SELECT company_id FROM _m),code,name_ar,name_en,acquisition_date,cost_minor,salvage_minor,life_months,method,declining_rate_bp,asset_account_id,accumulated_account_id,expense_account_id,accumulated_minor,status,disposed_date,
         (SELECT new FROM _je WHERE old=acquisition_entry_id),(SELECT new FROM _je WHERE old=disposal_entry_id),created_at FROM fixed_assets;
CREATE TABLE depreciation_entries_new (
  id INTEGER PRIMARY KEY, asset_id INTEGER NOT NULL REFERENCES fixed_assets(id), period TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id), UNIQUE (asset_id, period)
);
INSERT INTO depreciation_entries_new SELECT d.id,d.asset_id,d.period,d.amount_minor,(SELECT new FROM _je WHERE old=d.journal_entry_id) FROM depreciation_entries d;
CREATE TABLE payroll_runs_new (
  id INTEGER PRIMARY KEY,
  company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  period TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','paid')),
  journal_entry_id TEXT REFERENCES journal_entries(id), payment_entry_id TEXT REFERENCES journal_entries(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (company_id, period)
);
INSERT INTO payroll_runs_new(id,company_id,period,status,journal_entry_id,payment_entry_id,created_at)
  SELECT id,(SELECT company_id FROM _m),period,status,(SELECT new FROM _je WHERE old=journal_entry_id),(SELECT new FROM _je WHERE old=payment_entry_id),created_at FROM payroll_runs;

-- ───────────── swap ─────────────
DROP TABLE payment_allocations; DROP TABLE payments; DROP TABLE invoice_lines; DROP TABLE invoices;
DROP TABLE commercial_document_lines; DROP TABLE commercial_documents; DROP TABLE stock_moves;
DROP TABLE journal_lines; DROP TABLE journal_entries; DROP TABLE depreciation_entries; DROP TABLE fixed_assets; DROP TABLE payroll_runs;
DROP TABLE sequences; DROP TABLE fiscal_years; DROP TABLE items; DROP TABLE warehouses; DROP TABLE contacts; DROP TABLE cost_centers; DROP TABLE accounts; DROP TABLE users;
ALTER TABLE users_new RENAME TO users; ALTER TABLE accounts_new RENAME TO accounts; ALTER TABLE cost_centers_new RENAME TO cost_centers;
ALTER TABLE contacts_new RENAME TO contacts; ALTER TABLE warehouses_new RENAME TO warehouses; ALTER TABLE items_new RENAME TO items;
ALTER TABLE fiscal_years_new RENAME TO fiscal_years; ALTER TABLE sequences_new RENAME TO sequences;
ALTER TABLE journal_entries_new RENAME TO journal_entries; ALTER TABLE journal_lines_new RENAME TO journal_lines;
ALTER TABLE invoices_new RENAME TO invoices; ALTER TABLE invoice_lines_new RENAME TO invoice_lines;
ALTER TABLE payments_new RENAME TO payments; ALTER TABLE payment_allocations_new RENAME TO payment_allocations;
ALTER TABLE stock_moves_new RENAME TO stock_moves;
ALTER TABLE commercial_documents_new RENAME TO commercial_documents; ALTER TABLE commercial_document_lines_new RENAME TO commercial_document_lines;
ALTER TABLE fixed_assets_new RENAME TO fixed_assets; ALTER TABLE depreciation_entries_new RENAME TO depreciation_entries; ALTER TABLE payroll_runs_new RENAME TO payroll_runs;
CREATE VIEW inventory_moves AS SELECT * FROM stock_moves;

CREATE INDEX idx_accounts_parent ON accounts(parent_id);
CREATE INDEX idx_entries_date ON journal_entries(company_id, entry_date);
CREATE INDEX idx_entries_fy   ON journal_entries(fiscal_year_id, status);
CREATE INDEX idx_entries_branch ON journal_entries(company_id, branch_id, entry_date);
CREATE INDEX idx_lines_account ON journal_lines(account_id);
CREATE INDEX idx_moves_item ON stock_moves(item_id, move_date);
CREATE INDEX idx_moves_source ON stock_moves(source_type, source_id);
CREATE INDEX idx_moves_branch ON stock_moves(company_id, branch_id, move_date);
CREATE INDEX idx_invoices_contact ON invoices(contact_id, status);
CREATE INDEX idx_invoices_date ON invoices(company_id, branch_id, issue_date);
CREATE INDEX idx_alloc_invoice ON payment_allocations(invoice_id);
CREATE INDEX idx_payments_date ON payments(company_id, branch_id, pay_date);

-- ───────────── invariants re-created (001/004/005 semantics + cross-company guards) ─────────────
CREATE TRIGGER trg_lines_ins_draft_only BEFORE INSERT ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = NEW.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot add lines to a posted entry'); END;
CREATE TRIGGER trg_lines_upd_draft_only BEFORE UPDATE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of a posted entry'); END;
CREATE TRIGGER trg_lines_del_draft_only BEFORE DELETE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot delete lines of a posted entry'); END;
CREATE TRIGGER trg_lines_ins_account_ok BEFORE INSERT ON journal_lines
WHEN (SELECT is_postable = 0 OR is_active = 0 FROM accounts WHERE id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_ACCOUNT_NOT_POSTABLE: account is a group or inactive'); END;
CREATE TRIGGER trg_lines_upd_account_ok BEFORE UPDATE OF account_id ON journal_lines
WHEN (SELECT is_postable = 0 OR is_active = 0 FROM accounts WHERE id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_ACCOUNT_NOT_POSTABLE: account is a group or inactive'); END;
CREATE TRIGGER trg_lines_scope BEFORE INSERT ON journal_lines
WHEN (SELECT company_id FROM accounts WHERE id = NEW.account_id) <> (SELECT company_id FROM journal_entries WHERE id = NEW.entry_id)
  OR (NEW.cost_center_id IS NOT NULL AND (SELECT company_id FROM cost_centers WHERE id = NEW.cost_center_id) <> (SELECT company_id FROM journal_entries WHERE id = NEW.entry_id))
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: account or cost center belongs to another company'); END;

CREATE TRIGGER trg_entry_post_gate BEFORE UPDATE OF status ON journal_entries
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_TOO_FEW_LINES: entry needs at least two lines')
   WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.id) < 2;
  SELECT RAISE(ABORT, 'LEDGER_UNBALANCED: total debits must equal total credits')
   WHERE (SELECT COALESCE(SUM(debit_minor), 0) - COALESCE(SUM(credit_minor), 0) FROM journal_lines WHERE entry_id = NEW.id) <> 0;
  SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: fiscal year belongs to another company')
   WHERE (SELECT company_id FROM fiscal_years WHERE id = NEW.fiscal_year_id) <> NEW.company_id;
  SELECT RAISE(ABORT, 'LEDGER_PERIOD_CLOSED: fiscal year is closed')
   WHERE (SELECT status FROM fiscal_years WHERE id = NEW.fiscal_year_id) <> 'open';
  SELECT RAISE(ABORT, 'LEDGER_DATE_OUT_OF_YEAR: entry date is outside its fiscal year')
   WHERE NEW.entry_date NOT BETWEEN (SELECT start_date FROM fiscal_years WHERE id = NEW.fiscal_year_id)
                                AND (SELECT end_date   FROM fiscal_years WHERE id = NEW.fiscal_year_id);
END;
CREATE TRIGGER trg_entry_posted_no_update BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: posted entries cannot be changed — reverse them instead'); END;
CREATE TRIGGER trg_entry_posted_no_delete BEFORE DELETE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: posted entries cannot be deleted'); END;
CREATE TRIGGER trg_entry_scope_immutable BEFORE UPDATE OF company_id, branch_id ON journal_entries
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;

CREATE TRIGGER trg_moves_no_update BEFORE UPDATE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;
CREATE TRIGGER trg_moves_no_delete BEFORE DELETE ON stock_moves BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: stock moves are append-only'); END;
CREATE TRIGGER trg_moves_scope BEFORE INSERT ON stock_moves
WHEN (SELECT company_id FROM items WHERE id = NEW.item_id) <> NEW.company_id OR (SELECT company_id FROM warehouses WHERE id = NEW.warehouse_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: item or warehouse belongs to another company'); END;

CREATE TRIGGER trg_inv_frozen BEFORE UPDATE ON invoices
WHEN OLD.status <> 'draft' AND (OLD.status = 'void' OR NEW.total_minor <> OLD.total_minor OR NEW.subtotal_minor <> OLD.subtotal_minor
  OR NEW.vat_minor <> OLD.vat_minor OR NEW.contact_id <> OLD.contact_id OR NEW.issue_date <> OLD.issue_date
  OR NEW.kind <> OLD.kind OR NEW.number <> OLD.number OR NEW.currency <> OLD.currency OR NEW.fx_rate_e8 <> OLD.fx_rate_e8)
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: issued invoices cannot be changed — void or credit them'); END;
CREATE TRIGGER trg_inv_no_delete BEFORE DELETE ON invoices WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: issued invoices cannot be deleted'); END;
CREATE TRIGGER trg_inv_scope BEFORE INSERT ON invoices
WHEN (SELECT company_id FROM contacts WHERE id = NEW.contact_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: contact belongs to another company'); END;
CREATE TRIGGER trg_inv_scope_immutable BEFORE UPDATE OF company_id, branch_id ON invoices
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: company/branch of a document can never change'); END;
CREATE TRIGGER trg_invl_ins BEFORE INSERT ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = NEW.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot add lines to an issued invoice'); END;
CREATE TRIGGER trg_invl_upd BEFORE UPDATE ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = OLD.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot change lines of an issued invoice'); END;
CREATE TRIGGER trg_invl_del BEFORE DELETE ON invoice_lines WHEN (SELECT status FROM invoices WHERE id = OLD.invoice_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: cannot delete lines of an issued invoice'); END;

CREATE TRIGGER trg_pay_frozen BEFORE UPDATE ON payments
WHEN OLD.status = 'void' OR NEW.amount_minor <> OLD.amount_minor OR NEW.base_amount_minor <> OLD.base_amount_minor
  OR NEW.contact_id <> OLD.contact_id OR NEW.pay_date <> OLD.pay_date OR NEW.kind <> OLD.kind OR NEW.currency <> OLD.currency
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be changed — void them'); END;
CREATE TRIGGER trg_pay_no_delete BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payments cannot be deleted'); END;
CREATE TRIGGER trg_pay_scope BEFORE INSERT ON payments
WHEN (SELECT company_id FROM contacts WHERE id = NEW.contact_id) <> NEW.company_id OR (SELECT company_id FROM accounts WHERE id = NEW.account_id) <> NEW.company_id
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: contact or account belongs to another company'); END;

CREATE TRIGGER trg_alloc_no_update BEFORE UPDATE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: allocations are append-only'); END;
CREATE TRIGGER trg_alloc_no_delete BEFORE DELETE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: allocations are append-only'); END;
CREATE TRIGGER trg_alloc_scope BEFORE INSERT ON payment_allocations
WHEN (SELECT company_id FROM payments WHERE id = NEW.payment_id) <> (SELECT company_id FROM invoices WHERE id = NEW.invoice_id)
BEGIN SELECT RAISE(ABORT, 'LEDGER_SCOPE_VIOLATION: payment and invoice belong to different companies'); END;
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
  COALESCE((SELECT SUM(a.amount_minor) FROM payment_allocations a JOIN payments p ON p.id = a.payment_id AND p.status = 'posted' WHERE a.invoice_id = i.id), 0) AS paid_minor,
  COALESCE((SELECT SUM(c.total_minor) FROM invoices c WHERE c.related_invoice_id = i.id AND c.status = 'issued'), 0) AS credited_minor
FROM invoices i;
CREATE TRIGGER trg_payslip_frozen BEFORE UPDATE ON payslips
WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payslips of a posted run cannot be changed'); END;
CREATE TRIGGER trg_payslip_no_delete BEFORE DELETE ON payslips
WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: payslips of a posted run cannot be deleted'); END;

-- ───────────── kitchen tickets (Restaurant POS → Kitchen display) ─────────────
CREATE TABLE kitchen_tickets (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()),
  branch_id  TEXT NOT NULL DEFAULT (current_branch()),
  terminal_id TEXT DEFAULT (current_terminal()),
  table_label TEXT, order_ref TEXT, station TEXT NOT NULL DEFAULT 'kitchen',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','preparing','ready','served','cancelled')),
  lines_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE INDEX idx_kitchen_open ON kitchen_tickets(company_id, branch_id, status);

-- ───────────── sync: outbox / inbox / peers ─────────────
CREATE TABLE sync_outbox (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  idempotency_key TEXT NOT NULL UNIQUE,         -- <company>:<entity>:<entity_id>:<event>  — receivers dedupe on it
  company_id TEXT NOT NULL, branch_id TEXT,
  entity TEXT NOT NULL, entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert','void')),
  hlc TEXT NOT NULL,
  payload TEXT,                                  -- JSON, filled by SyncService.materialize() (NULL = captured, not yet serialised)
  state TEXT NOT NULL DEFAULT 'capture' CHECK (state IN ('capture','pending','acked','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), acked_at TEXT
);
CREATE INDEX idx_outbox_state ON sync_outbox(state, hlc);
CREATE TABLE sync_inbox (
  idempotency_key TEXT PRIMARY KEY, origin_device TEXT NOT NULL, hlc TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('applied','duplicate','deferred','quarantined')),
  entity TEXT, payload TEXT, error TEXT, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_inbox_open ON sync_inbox(result);
CREATE TABLE sync_peers (
  device_id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('lan','file','cloud')),
  address TEXT, last_pushed_hlc TEXT NOT NULL DEFAULT '', last_pulled_hlc TEXT NOT NULL DEFAULT '', last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- hlc_last, device_id, …

-- ───────────── outbox capture triggers (payload serialised later, in TS) ─────────────
CREATE TRIGGER trg_sync_je AFTER UPDATE OF status ON journal_entries WHEN sync_applying() = 0 AND NEW.status = 'posted' AND OLD.status = 'draft'
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':journal_entry:' || NEW.id || ':posted', NEW.company_id, NEW.branch_id, 'journal_entry', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_inv_issue AFTER UPDATE OF status ON invoices WHEN sync_applying() = 0 AND NEW.status = 'issued' AND OLD.status = 'draft'
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':invoice:' || NEW.id || ':issued', NEW.company_id, NEW.branch_id, 'invoice', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_inv_void AFTER UPDATE OF status ON invoices WHEN sync_applying() = 0 AND NEW.status = 'void' AND OLD.status <> 'void'
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':invoice:' || NEW.id || ':void', NEW.company_id, NEW.branch_id, 'invoice', NEW.id, 'void', hlc_now()); END;
CREATE TRIGGER trg_sync_pay AFTER INSERT ON payments WHEN sync_applying() = 0 
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':payment:' || NEW.id || ':posted', NEW.company_id, NEW.branch_id, 'payment', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_pay_void AFTER UPDATE OF status ON payments WHEN sync_applying() = 0 AND NEW.status = 'void' AND OLD.status <> 'void'
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':payment:' || NEW.id || ':void', NEW.company_id, NEW.branch_id, 'payment', NEW.id, 'void', hlc_now()); END;
CREATE TRIGGER trg_sync_alloc AFTER INSERT ON payment_allocations WHEN sync_applying() = 0 
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':payment_allocation:' || NEW.id || ':posted', NEW.company_id, NEW.branch_id, 'payment_allocation', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_move AFTER INSERT ON stock_moves WHEN sync_applying() = 0 
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':stock_move:' || NEW.id || ':posted', NEW.company_id, NEW.branch_id, 'stock_move', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_doc AFTER INSERT ON commercial_documents WHEN sync_applying() = 0 
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':commercial_document:' || NEW.id || ':created', NEW.company_id, NEW.branch_id, 'commercial_document', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_accounts_hlc AFTER UPDATE ON accounts WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE accounts SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_accounts_ins AFTER INSERT ON accounts WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':account:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'account', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_accounts_upd AFTER UPDATE ON accounts WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':account:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'account', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_contacts_hlc AFTER UPDATE ON contacts WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE contacts SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_contacts_ins AFTER INSERT ON contacts WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':contact:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'contact', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_contacts_upd AFTER UPDATE ON contacts WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':contact:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'contact', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_items_hlc AFTER UPDATE ON items WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE items SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_items_ins AFTER INSERT ON items WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':item:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'item', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_items_upd AFTER UPDATE ON items WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':item:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'item', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_warehouses_hlc AFTER UPDATE ON warehouses WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE warehouses SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_warehouses_ins AFTER INSERT ON warehouses WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':warehouse:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'warehouse', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_warehouses_upd AFTER UPDATE ON warehouses WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':warehouse:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'warehouse', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_cost_centers_hlc AFTER UPDATE ON cost_centers WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE cost_centers SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_cost_centers_ins AFTER INSERT ON cost_centers WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':cost_center:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'cost_center', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_cost_centers_upd AFTER UPDATE ON cost_centers WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':cost_center:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'cost_center', NEW.uid, 'upsert', hlc_now()); END;

CREATE TRIGGER trg_fiscal_years_hlc AFTER UPDATE ON fiscal_years WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE fiscal_years SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_fiscal_years_ins AFTER INSERT ON fiscal_years WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':fiscal_year:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'fiscal_year', NEW.uid, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_fiscal_years_upd AFTER UPDATE ON fiscal_years WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':fiscal_year:' || NEW.uid || ':' || hlc_now(), NEW.company_id, NULL, 'fiscal_year', NEW.uid, 'upsert', hlc_now()); END;

-- org structure changes sync too
CREATE TRIGGER trg_companies_hlc AFTER UPDATE ON companies WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE companies SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_companies_ins AFTER INSERT ON companies WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.id || ':company:' || NEW.id || ':' || hlc_now(), NEW.id, NULL, 'company', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_companies_upd AFTER UPDATE ON companies WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.id || ':company:' || NEW.id || ':' || hlc_now(), NEW.id, NULL, 'company', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_branches_hlc AFTER UPDATE ON branches WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE branches SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_branches_ins AFTER INSERT ON branches WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':branch:' || NEW.id || ':' || hlc_now(), NEW.company_id, NEW.id, 'branch', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_branches_upd AFTER UPDATE ON branches WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':branch:' || NEW.id || ':' || hlc_now(), NEW.company_id, NEW.id, 'branch', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_terminals_hlc AFTER UPDATE ON terminals WHEN sync_applying() = 0 AND NEW.hlc = OLD.hlc BEGIN UPDATE terminals SET hlc = hlc_now() WHERE id = NEW.id; END;
CREATE TRIGGER trg_sync_terminals_ins AFTER INSERT ON terminals WHEN sync_applying() = 0
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':terminal:' || NEW.id || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'terminal', NEW.id, 'upsert', hlc_now()); END;
CREATE TRIGGER trg_sync_terminals_upd AFTER UPDATE ON terminals WHEN sync_applying() = 0 AND NEW.hlc <> OLD.hlc
BEGIN INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc)
  VALUES (NEW.company_id || ':terminal:' || NEW.id || ':' || hlc_now(), NEW.company_id, NEW.branch_id, 'terminal', NEW.id, 'upsert', hlc_now()); END;

DROP TABLE _m; DROP TABLE _je; DROP TABLE _inv; DROP TABLE _pay; DROP TABLE _doc;
