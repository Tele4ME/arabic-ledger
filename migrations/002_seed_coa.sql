-- 002_seed_coa.sql — currencies + a starter Arabic chart of accounts (editable template).

INSERT INTO currencies(code, name_ar, name_en, minor_units) VALUES
 ('SAR','ريال سعودي','Saudi Riyal',2),
 ('AED','درهم إماراتي','UAE Dirham',2),
 ('EGP','جنيه مصري','Egyptian Pound',2),
 ('KWD','دينار كويتي','Kuwaiti Dinar',3),
 ('USD','دولار أمريكي','US Dollar',2);

-- one INSERT per level so parent lookups see the rows inserted before them
INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES
 ('1','الأصول','Assets','asset',NULL,0),
 ('2','الخصوم','Liabilities','liability',NULL,0),
 ('3','حقوق الملكية','Equity','equity',NULL,0),
 ('4','الإيرادات','Revenue','revenue',NULL,0),
 ('5','المصروفات','Expenses','expense',NULL,0);

INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES
 ('11','الأصول المتداولة','Current assets','asset',(SELECT id FROM accounts WHERE code='1'),0),
 ('12','الأصول الثابتة','Fixed assets','asset',(SELECT id FROM accounts WHERE code='1'),0),
 ('21','الخصوم المتداولة','Current liabilities','liability',(SELECT id FROM accounts WHERE code='2'),0);

INSERT INTO accounts(code,name_ar,name_en,type,parent_id,is_postable) VALUES
 ('1101','الصندوق','Cash on hand','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1102','البنوك','Bank accounts','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1103','العملاء','Accounts receivable','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1104','المخزون','Inventory','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1105','ضريبة القيمة المضافة - مدخلات','VAT input','asset',(SELECT id FROM accounts WHERE code='11'),1),
 ('1201','الأثاث والمعدات','Furniture & equipment','asset',(SELECT id FROM accounts WHERE code='12'),1),
 ('2101','الموردون','Accounts payable','liability',(SELECT id FROM accounts WHERE code='21'),1),
 ('2102','ضريبة القيمة المضافة - مخرجات','VAT output','liability',(SELECT id FROM accounts WHERE code='21'),1),
 ('3101','رأس المال','Share capital','equity',(SELECT id FROM accounts WHERE code='3'),1),
 ('3201','الأرباح المحتجزة','Retained earnings','equity',(SELECT id FROM accounts WHERE code='3'),1),
 ('4101','إيرادات المبيعات','Sales revenue','revenue',(SELECT id FROM accounts WHERE code='4'),1),
 ('5101','تكلفة البضاعة المباعة','Cost of goods sold','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5201','الرواتب والأجور','Salaries & wages','expense',(SELECT id FROM accounts WHERE code='5'),1),
 ('5202','الإيجار','Rent','expense',(SELECT id FROM accounts WHERE code='5'),1);
