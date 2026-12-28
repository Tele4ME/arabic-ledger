-- plugins/exchange/001_exchange.sql — money exchange: published buy/sell rates, a till per currency at average cost, customer ID capture (roadmap step 0.23).
-- Rates: base currency per 1 unit of the foreign currency, scaled 1e8 (same as exchange_rates). BUY = what we pay the customer, SELL = what the customer pays us.
CREATE TEMP TABLE _outbox_before AS SELECT idempotency_key FROM sync_outbox;
INSERT INTO accounts(company_id, code, name_ar, name_en, type, parent_id, is_postable)
  SELECT c.id, v.code, v.name_ar, v.name_en, v.type, (SELECT id FROM accounts p WHERE p.company_id = c.id AND p.code = v.parent_code), 1
  FROM companies c
  JOIN (SELECT '1118' AS code, 'نقد بالعملات الأجنبية' AS name_ar, 'Foreign currency on hand' AS name_en, 'asset' AS type, '11' AS parent_code
        UNION ALL SELECT '4109','هامش أرباح الصرف','Exchange margin income','revenue','4'
        UNION ALL SELECT '5216','عجز وزيادة الصندوق','Cash over/short','expense','5') v
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);

CREATE TABLE exch_rates (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id),
  currency TEXT NOT NULL REFERENCES currencies(code),
  buy_rate_e8 INTEGER NOT NULL CHECK (buy_rate_e8 > 0), sell_rate_e8 INTEGER NOT NULL, mid_rate_e8 INTEGER NOT NULL,
  set_by TEXT NOT NULL, set_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (sell_rate_e8 >= buy_rate_e8), CHECK (mid_rate_e8 BETWEEN buy_rate_e8 AND sell_rate_e8)
);
CREATE INDEX idx_exch_rates ON exch_rates(company_id, currency, id);
CREATE TRIGGER trg_exch_rates_frozen BEFORE UPDATE ON exch_rates BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: published rates are history'); END;
CREATE TRIGGER trg_exch_rates_nodel BEFORE DELETE ON exch_rates BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: published rates are history'); END;

CREATE TABLE exch_tills (
  id INTEGER PRIMARY KEY, company_id TEXT NOT NULL DEFAULT (current_company()) REFERENCES companies(id), branch_id TEXT NOT NULL DEFAULT (current_branch()),
  currency TEXT NOT NULL REFERENCES currencies(code),
  balance_minor INTEGER NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),                 -- foreign units on hand (minor units of that currency)
  cost_base_minor INTEGER NOT NULL DEFAULT 0 CHECK (cost_base_minor >= 0),             -- what they cost, in base-currency minor units
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id), UNIQUE (company_id, branch_id, currency),
  CHECK (balance_minor > 0 OR cost_base_minor = 0)
);
CREATE TABLE exch_transactions (
  id TEXT PRIMARY KEY DEFAULT (ulid()),
  company_id TEXT NOT NULL DEFAULT (current_company()), branch_id TEXT NOT NULL DEFAULT (current_branch()), terminal_id TEXT DEFAULT (current_terminal()),
  number TEXT NOT NULL, business_date TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('buy','sell')),
  currency TEXT NOT NULL REFERENCES currencies(code), fx_minor INTEGER NOT NULL CHECK (fx_minor > 0), rate_e8 INTEGER NOT NULL CHECK (rate_e8 > 0),
  base_minor INTEGER NOT NULL CHECK (base_minor > 0), cost_minor INTEGER NOT NULL DEFAULT 0, profit_minor INTEGER NOT NULL DEFAULT 0,   -- sell: cost of the units given and the margin earned
  till_balance_before INTEGER NOT NULL, till_cost_before INTEGER NOT NULL, till_balance_after INTEGER NOT NULL, till_cost_after INTEGER NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '', id_type TEXT CHECK (id_type IN ('national_id','passport','residence')), id_number TEXT, nationality TEXT, phone TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','void')), void_reason TEXT NOT NULL DEFAULT '', entry_id TEXT,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), hlc TEXT NOT NULL DEFAULT (hlc_now()),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id), UNIQUE (company_id, number)
);
CREATE INDEX idx_exch_tx_day ON exch_transactions(company_id, branch_id, business_date);
CREATE INDEX idx_exch_tx_id ON exch_transactions(company_id, id_number, business_date);
CREATE TRIGGER trg_exch_tx_frozen BEFORE UPDATE ON exch_transactions
WHEN NOT ((OLD.entry_id IS NULL AND NEW.entry_id IS NOT NULL AND NEW.status = OLD.status AND NEW.fx_minor = OLD.fx_minor AND NEW.base_minor = OLD.base_minor AND NEW.rate_e8 = OLD.rate_e8)
        OR OLD.status = 'ok' AND NEW.status = 'void' AND NEW.void_reason <> '' AND NEW.fx_minor = OLD.fx_minor AND NEW.base_minor = OLD.base_minor AND NEW.rate_e8 = OLD.rate_e8)
BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: a transaction can only be voided, never changed'); END;
CREATE TRIGGER trg_exch_tx_nodel BEFORE DELETE ON exch_transactions BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: transactions are never deleted'); END;
CREATE TABLE exch_till_counts (
  id INTEGER PRIMARY KEY, till_id INTEGER NOT NULL REFERENCES exch_tills(id), count_date TEXT NOT NULL,
  system_minor INTEGER NOT NULL, counted_minor INTEGER NOT NULL CHECK (counted_minor >= 0), diff_minor INTEGER NOT NULL, diff_base_minor INTEGER NOT NULL, entry_id TEXT, counted_by TEXT NOT NULL
);
CREATE TRIGGER trg_exch_count_frozen BEFORE UPDATE ON exch_till_counts BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: till counts are history'); END;
CREATE TRIGGER trg_exch_count_nodel BEFORE DELETE ON exch_till_counts BEGIN SELECT RAISE(ABORT, 'LEDGER_POSTED_IMMUTABLE: till counts are history'); END;
DELETE FROM sync_outbox WHERE state = 'capture' AND entity = 'account' AND idempotency_key NOT IN (SELECT idempotency_key FROM _outbox_before);
DROP TABLE _outbox_before;
