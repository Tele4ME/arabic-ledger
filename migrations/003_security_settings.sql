-- 003_security_settings.sql — users, account mapping, extra accounts.

CREATE TABLE users (
  id              INTEGER PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name    TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('admin','accountant','sales','purchasing','viewer')),
  password_hash   TEXT NOT NULL,
  is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES
 ('1106','سلف الموظفين','Employee loans','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1202','مجمع الإهلاك','Accumulated depreciation','asset',(SELECT id FROM accounts WHERE code='12'),1),
 ('2103','رواتب مستحقة','Salaries payable','liability',(SELECT id FROM accounts WHERE code='21'),1),
 ('2104','التأمينات الاجتماعية المستحقة','Social insurance payable','liability',(SELECT id FROM accounts WHERE code='21'),1),
 ('2105','مخصص مكافأة نهاية الخدمة','End-of-service provision','liability',(SELECT id FROM accounts WHERE code='21'),1),
 ('4201','أرباح فروق العملة','FX gains','revenue',(SELECT id FROM accounts WHERE code='4'),1),
 ('4202','أرباح بيع أصول ثابتة','Gain on asset disposal','revenue',(SELECT id FROM accounts WHERE code='4'),1),
 ('5203','مصروف الإهلاك','Depreciation expense','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5204','التأمينات الاجتماعية - حصة صاحب العمل','Employer social insurance','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5205','خسائر فروق العملة','FX losses','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5206','خسائر بيع أصول ثابتة','Loss on asset disposal','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5207','تسويات المخزون','Inventory adjustments','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5209','مصروف مكافأة نهاية الخدمة','End-of-service expense','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5210','مصروفات ومشتريات عامة','General purchases & expenses','expense',(SELECT id FROM accounts WHERE code='5'),1);

-- Account mapping stores account CODES so a company can remap without code changes.
INSERT INTO settings(key, value) VALUES
 ('company_name',''), ('company_vat',''), ('company_address',''),
 ('einvoice_mode','none'), ('vat_default_bp','1500'), ('cash_account_codes','1101,1102'),
 ('acc_cash','1101'), ('acc_bank','1102'), ('acc_ar','1103'), ('acc_inventory','1104'),
 ('acc_vat_in','1105'), ('acc_loans','1106'), ('acc_fixed_assets','1201'), ('acc_accum_depr','1202'),
 ('acc_ap','2101'), ('acc_vat_out','2102'), ('acc_salaries_payable','2103'),
 ('acc_insurance_payable','2104'), ('acc_eosb_provision','2105'), ('acc_retained','3201'),
 ('acc_sales','4101'), ('acc_fx_gain','4201'), ('acc_asset_gain','4202'),
 ('acc_cogs','5101'), ('acc_salaries','5201'), ('acc_depreciation','5203'),
 ('acc_insurance_expense','5204'), ('acc_fx_loss','5205'), ('acc_asset_loss','5206'),
 ('acc_inventory_adjust','5207'), ('acc_eosb_expense','5209'), ('acc_default_expense','5210'),
 ('backup_dir',''), ('backup_keep','7');
